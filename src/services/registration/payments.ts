import { sql } from "drizzle-orm";
import { db, type Tx } from "../../shared/db.js";
import { emit } from "../../shared/outbox.js";
import { config } from "../../shared/config.js";
import { httpJson } from "../../shared/http.js";
import { enqueue } from "../../shared/queue.js";
import { log } from "../../shared/logger.js";
import { SCHEMA } from "./schema.js";

export const EXAM_FEE_PAISE = 500_00;

type GatewayStatus = "SUCCESS" | "FAILED" | "PENDING" | "NOT_FOUND";

// The single place where a gateway outcome changes our state. Called from the
// callback handler AND the reconciler, any number of times, in any order.
//
// Decision (callback vs status query disagree): SUCCESS from either source is
// final, because it means money moved. FAILED is only believed from the status
// query, never from a callback alone.
export async function applyGatewayResult(orderId: string, txnId: string | null, status: GatewayStatus, source: "callback" | "query" | "charge") {
  const refundIds: string[] = [];
  const out = await db.transaction(async (tx) => {
    const { rows } = await tx.execute(sql`select * from registration.payment_orders where id = ${orderId} for update`);
    const order = rows[0] as any;
    if (!order) throw Object.assign(new Error("unknown order"), { status: 404 });

    if (txnId) {
      await tx.execute(sql`insert into registration.gateway_txns (txn_id, order_id, status, amount_paise, source)
        values (${txnId}, ${orderId}, ${status}, ${order.amount_paise}, ${source})
        on conflict (txn_id) do update set status = case when excluded.status = 'SUCCESS' then 'SUCCESS' else registration.gateway_txns.status end`);
    }

    if (status === "SUCCESS" && txnId) {
      if (order.status !== "PAID") {
        await tx.execute(sql`update registration.payment_orders set status = 'PAID', gateway_txn_id = ${txnId}, updated_at = now() where id = ${orderId}`);
        await onPaid(tx, order, txnId);
        return { order: { ...order, status: "PAID" }, changed: true };
      }
      if (order.gateway_txn_id !== txnId) {
        // A different successful transaction for an already-paid order: a real
        // double charge on the gateway side. Refund it, exactly once.
        const r = await tx.execute(sql`insert into registration.refunds (txn_id, order_id, amount_paise, reason)
          values (${txnId}, ${orderId}, ${order.amount_paise}, 'duplicate charge') on conflict (txn_id) do nothing returning id`);
        if (r.rows.length) {
          log.warn({ orderId, txnId }, "duplicate capture detected, refund recorded");
          refundIds.push((r.rows[0] as any).id);
        }
      }
      return { order, changed: false };
    }

    if (status === "FAILED" && source === "query" && order.status === "PENDING") {
      await tx.execute(sql`update registration.payment_orders set status = 'FAILED', updated_at = now() where id = ${orderId}`);
      return { order: { ...order, status: "FAILED" }, changed: true };
    }
    return { order, changed: false };
  });
  // Enqueue only after commit (never a job for a row that rolled back). If we
  // crash right here, the refund sweeper finds the PENDING refund anyway.
  for (const id of refundIds) await enqueue("registration-refunds", "refund", { refundId: id }, { jobId: `refund:${id}` }).catch(() => {});
  return out;
}

async function onPaid(tx: Tx, order: any, txnId: string) {
  await emit(tx, SCHEMA, "payment.confirmed", {
    applicantId: order.applicant_id,
    orderId: order.id,
    purpose: order.purpose,
    txnId,
    amountPaise: order.amount_paise,
  });
  if (order.purpose === "EXAM_FEE") {
    const u = await tx.execute(sql`update registration.applicants set fee_status = 'PAID' where id = ${order.applicant_id} and fee_status = 'UNPAID' returning *`);
    if (u.rows.length) await emitApplicantReady(tx, u.rows[0]);
  }
}

export async function emitApplicantReady(tx: Tx, a: any) {
  await emit(tx, SCHEMA, "applicant.ready", {
    applicantId: a.id,
    name: a.name,
    dob: typeof a.dob === "string" ? a.dob.slice(0, 10) : new Date(a.dob).toISOString().slice(0, 10),
    districtPrefs: a.district_prefs,
    needsGroundFloor: a.needs_ground_floor,
    needsScribe: a.needs_scribe,
    appliedAt: new Date(a.applied_at).toISOString(),
    photoKey: a.photo_key,
    photoVersion: a.photo_version,
    phone: a.phone,
    email: a.email,
  });
}

// Start or continue paying. Safe to call any number of times concurrently:
// only the caller that moves the order CREATED/FAILED -> PENDING talks to the
// gateway's charge API. Everyone else (and every retry of a PENDING order)
// asks the gateway for status instead of charging again.
export const payExamFee = (applicantId: string) => payOrder(applicantId, "EXAM_FEE", EXAM_FEE_PAISE);

// ₹100 per question objected to. One order per (applicant, shift, question),
// so objecting to the same question twice cannot charge twice.
export const OBJECTION_FEE_PAISE = 100_00;
export const objectionPurpose = (shift: number, q: number) => `OBJECTION:${shift}:${q}`;

export async function payOrder(applicantId: string, purpose: string, amountPaise: number) {
  await db.execute(sql`insert into registration.payment_orders (applicant_id, purpose, amount_paise)
    values (${applicantId}, ${purpose}, ${amountPaise}) on conflict (applicant_id, purpose) do nothing`);
  const { rows } = await db.execute(sql`select * from registration.payment_orders where applicant_id = ${applicantId} and purpose = ${purpose}`);
  const order = rows[0] as any;
  if (order.status === "PAID") return { orderId: order.id, status: "PAID" };

  if (order.status === "PENDING") {
    const r = await reconcileOrder(order.id);
    return { orderId: order.id, status: r };
  }

  const claim = await db.execute(sql`update registration.payment_orders set status = 'PENDING', updated_at = now()
    where id = ${order.id} and status in ('CREATED','FAILED') returning id`);
  if (!claim.rows.length) return { orderId: order.id, status: "PENDING" };

  try {
    const res = await httpJson(`${config.gateway.url}/charge`, {
      body: { orderId: order.id, amountPaise: order.amount_paise, callbackUrl: `${config.urls.registration}/webhooks/gateway` },
      timeoutMs: config.gateway.timeoutMs,
    });
    if (res.status === 200 && res.body.status === "SUCCESS") {
      await applyGatewayResult(order.id, res.body.txnId, "SUCCESS", "charge");
      return { orderId: order.id, status: "PAID" };
    }
    if (res.status === 200 && res.body.status === "FAILED") {
      await applyGatewayResult(order.id, res.body.txnId ?? null, "FAILED", "query");
      return { orderId: order.id, status: "FAILED" };
    }
  } catch (e: any) {
    log.warn({ orderId: order.id, err: e.message }, "gateway charge call did not complete; will reconcile");
  }
  // Timeout or unclear answer: money may or may not have moved. Never retry
  // the charge; reconcile by status query instead.
  await enqueue("registration-reconcile", "order", { orderId: order.id }, { delay: 3000, jobId: `reconcile:${order.id}:${Date.now()}` });
  return { orderId: order.id, status: "PENDING" };
}

export async function reconcileOrder(orderId: string): Promise<string> {
  const res = await httpJson(`${config.gateway.url}/orders/${orderId}`, { timeoutMs: config.gateway.timeoutMs });
  if (res.status === 404) {
    // Gateway never saw the charge. Mark FAILED so the applicant can retry.
    const r = await applyGatewayResult(orderId, null, "FAILED", "query");
    return r.order.status;
  }
  // Gateway answer: { status: PENDING | SUCCESS | FAILED, txns: [{ txnId, status }] }
  let finalStatus = "PENDING";
  for (const t of res.body.txns as { txnId: string; status: GatewayStatus }[]) {
    finalStatus = (await applyGatewayResult(orderId, t.txnId, t.status, "query")).order.status;
  }
  if (!res.body.txns.length && res.body.status === "FAILED") {
    finalStatus = (await applyGatewayResult(orderId, null, "FAILED", "query")).order.status;
  }
  return finalStatus;
}

// An upheld objection is refunded exactly once: the refund is keyed by the
// order's captured transaction id (unique), like any other refund.
export async function refundUpheldObjection(tx: Tx, orderId: string) {
  const o = (await tx.execute(sql`select * from registration.payment_orders where id = ${orderId} for update`)).rows[0] as any;
  if (!o || o.status !== "PAID" || !o.gateway_txn_id) throw new Error(`objection order ${orderId} not paid`);
  const r = await tx.execute(sql`insert into registration.refunds (txn_id, order_id, amount_paise, reason)
    values (${o.gateway_txn_id}, ${orderId}, ${o.amount_paise}, 'objection upheld') on conflict (txn_id) do nothing returning id`);
  return (r.rows[0] as any)?.id as string | undefined;
}
