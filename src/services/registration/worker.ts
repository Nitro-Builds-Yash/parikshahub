import { enableChaos, holdWhileDown } from "../../shared/chaos.js";
import { sql } from "drizzle-orm";
import { db, runMigrations } from "../../shared/db.js";
import { worker, queue, enqueue } from "../../shared/queue.js";
import { startRelay, emit } from "../../shared/outbox.js";
import { startClock } from "../../shared/clock.js";
import { httpJson } from "../../shared/http.js";
import { config } from "../../shared/config.js";
import { log } from "../../shared/logger.js";
import { SCHEMA } from "./schema.js";
import { reconcileOrder, applyGatewayResult, refundUpheldObjection } from "./payments.js";
import { subscribe } from "../../shared/consumer.js";

enableChaos();
await holdWhileDown();
await runMigrations(SCHEMA);
await startClock();
startRelay(SCHEMA);

subscribe({
  schema: SCHEMA,
  group: "registration",
  handlers: {
    "objection.decided": async (tx, e) => {
      if (!e.data.upheld) return;
      const refundId = await refundUpheldObjection(tx, e.data.orderId);
      if (refundId) return () => enqueue("registration-refunds", "refund", { refundId }, { jobId: `refund:${refundId}` });
    },
  },
});

// Reconciler: every 10 s, ask the gateway about orders stuck in PENDING.
await queue("registration-reconcile").upsertJobScheduler("sweep", { every: 10_000 }, { name: "sweep" });
worker("registration-reconcile", async (job) => {
  if (job.name === "sweep") {
    const { rows } = await db.execute(sql`select id from registration.payment_orders where status = 'PENDING' and updated_at < now() - interval '5 seconds' limit 500`);
    for (const r of rows as any[]) await enqueue("registration-reconcile", "order", { orderId: r.id }, { jobId: `reconcile:${r.id}:${Math.floor(Date.now() / 10000)}` });
    return { queued: rows.length };
  }
  if (job.name === "settlements") {
    const { redis } = await import("../../shared/redis.js");
    const cursor = Number((await redis().get(SETTLE_CURSOR)) ?? 0);
    const res = await httpJson(`${config.gateway.url}/settlements?from=${cursor}`);
    for (const c of res.body.captures as { orderId: string; txnId: string }[]) {
      const known = await db.execute(sql`select 1 from registration.payment_orders where id = ${c.orderId}`);
      if (known.rows.length) await applyGatewayResult(c.orderId, c.txnId, "SUCCESS", "query");
    }
    await redis().set(SETTLE_CURSOR, String(res.body.next));
    return { applied: res.body.captures.length };
  }
  return { status: await reconcileOrder(job.data.orderId) };
});

// Settlement reconciliation: walk the gateway's capture list and apply every
// capture. This catches a capture whose callback never came (e.g. a duplicate
// capture on an already-paid order), and turns it into a refund.
const SETTLE_CURSOR = "registration:settlement_cursor";
await queue("registration-reconcile").upsertJobScheduler("settlements", { every: 15_000 }, { name: "settlements" });

// Refund sweeper: DB is the source of truth, the queue is only a fast path.
await queue("registration-refunds").upsertJobScheduler("sweep", { every: 10_000 }, { name: "sweep" });

// Refunds: idempotent at the gateway by refund id, and DONE only once here.
worker("registration-refunds", async (job) => {
  if (job.name === "sweep") {
    const { rows } = await db.execute(sql`select id from registration.refunds where status = 'PENDING' and created_at < now() - interval '5 seconds' limit 500`);
    for (const r of rows as any[]) await enqueue("registration-refunds", "refund", { refundId: r.id }, { jobId: `refund:${r.id}` });
    return { queued: rows.length };
  }
  const { rows } = await db.execute(sql`select r.*, o.applicant_id from registration.refunds r join registration.payment_orders o on o.id = r.order_id where r.id = ${job.data.refundId}`);
  const r = rows[0] as any;
  if (!r || r.status === "DONE") return { skipped: true };
  const res = await httpJson(`${config.gateway.url}/refunds`, { body: { refundId: r.id, txnId: r.txn_id, amountPaise: r.amount_paise } });
  if (res.status !== 200) throw new Error(`gateway refund failed: ${res.status}`);
  await db.transaction(async (tx) => {
    const u = await tx.execute(sql`update registration.refunds set status = 'DONE' where id = ${r.id} and status = 'PENDING' returning id`);
    if (u.rows.length) await emit(tx, SCHEMA, "refund.issued", { applicantId: r.applicant_id, orderId: r.order_id, txnId: r.txn_id, refundId: r.id, reason: r.reason });
  });
  return { refunded: r.id };
});

log.info("registration worker started");
