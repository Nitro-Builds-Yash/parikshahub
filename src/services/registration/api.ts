import { z } from "zod";
import { sql } from "drizzle-orm";
import { createApp, listen, HttpError } from "../../shared/http.js";
import { db, runMigrations, textArray } from "../../shared/db.js";
import { auth, signToken, sameCandidate, type Role } from "../../shared/auth.js";
import { emit } from "../../shared/outbox.js";
import { config } from "../../shared/config.js";
import { hmacOk } from "../../shared/crypto.js";
import { startClock, now } from "../../shared/clock.js";
import { ensureBucket, putObject } from "../../shared/s3.js";
import { rng, syntheticApplicant } from "../../shared/seed.js";
import { SCHEMA } from "./schema.js";
import { applyGatewayResult, emitApplicantReady, payExamFee, payOrder, objectionPurpose, OBJECTION_FEE_PAISE } from "./payments.js";
import { DEFAULT_PHOTO } from "../../shared/photo.js";

await runMigrations(SCHEMA);
await ensureBucket();
await putObject("photos/default.png", DEFAULT_PHOTO, "image/png");
await startClock();
const app = createApp();

const NewApplicant = z.object({
  name: z.string().min(1),
  dob: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  email: z.string().email(),
  phone: z.string().min(6),
  districtPrefs: z.array(z.string()).length(3),
  needsGroundFloor: z.boolean().default(false),
  needsScribe: z.boolean().default(false),
  feeWaiver: z.boolean().default(false),
});

async function createApplicant(tx: any, input: z.infer<typeof NewApplicant>) {
  const { rows } = await tx.execute(sql`select nextval('registration.applicant_no_seq') as n`);
  const id = `APP${String(rows[0].n).padStart(7, "0")}`;
  const ins = await tx.execute(sql`insert into registration.applicants
    (id, name, dob, email, phone, district_prefs, needs_ground_floor, needs_scribe, fee_waiver, fee_status, photo_key, applied_at)
    values (${id}, ${input.name}, ${input.dob}, ${input.email}, ${input.phone}, ${textArray(input.districtPrefs)}, ${input.needsGroundFloor},
      ${input.needsScribe}, ${input.feeWaiver}, ${input.feeWaiver ? "WAIVED" : "UNPAID"}, 'photos/default.png', ${now().toISOString()})
    returning *`);
  // A waived applicant is ready immediately; others become ready when paid.
  if (input.feeWaiver) await emitApplicantReady(tx, ins.rows[0]);
  return id;
}

app.post("/applicants", async (req, res) => {
  const input = NewApplicant.parse(req.body);
  const id = await db.transaction((tx) => createApplicant(tx, input));
  res.status(201).json({ applicantId: id, token: signToken({ sub: id, role: "candidate" }) });
});

// Candidate login: application number + date of birth (demo-grade auth).
app.post("/auth/candidate", async (req, res) => {
  const { applicantId, dob } = z.object({ applicantId: z.string(), dob: z.string() }).parse(req.body);
  const { rows } = await db.execute(sql`select id from registration.applicants where id = ${applicantId} and dob = ${dob}`);
  if (!rows.length) throw new HttpError(401, "invalid credentials");
  res.json({ token: signToken({ sub: applicantId, role: "candidate" }) });
});

// Staff demo logins. Passwords are demo values documented in the README.
const STAFF: Record<string, { password: string; role: Role }> = {
  controller: { password: "controller-demo", role: "controller" },
  finance: { password: "finance-demo", role: "finance" },
  expert: { password: "expert-demo", role: "expert" },
  hub: { password: "hub-demo", role: "hub" },
  department: { password: "department-demo", role: "department" },
};
app.post("/auth/staff", (req, res) => {
  const { username, password } = z.object({ username: z.string(), password: z.string() }).parse(req.body);
  const u = STAFF[username];
  if (!u || u.password !== password) throw new HttpError(401, "invalid credentials");
  res.json({ token: signToken({ sub: username, role: u.role }) });
});

app.get("/applicants/:id", auth("candidate", "controller", "finance"), async (req, res) => {
  const id = String(req.params.id);
  if (!sameCandidate(req, id)) throw new HttpError(403, "forbidden");
  const { rows } = await db.execute(sql`select id, name, dob, district_prefs, needs_ground_floor, needs_scribe, fee_status, photo_version, applied_at
    from registration.applicants where id = ${id}`);
  if (!rows.length) throw new HttpError(404, "not found");
  res.json(rows[0]);
});

app.post("/applicants/:id/fee/pay", auth("candidate"), async (req, res) => {
  const id = String(req.params.id);
  if (!sameCandidate(req, id)) throw new HttpError(403, "forbidden");
  const { rows } = await db.execute(sql`select fee_status from registration.applicants where id = ${id}`);
  if (!rows.length) throw new HttpError(404, "not found");
  if ((rows[0] as any).fee_status === "WAIVED") return res.json({ status: "WAIVED" });
  const r = await payExamFee(id);
  res.status(r.status === "PAID" ? 200 : 202).json(r);
});

// Answer-key objection: ₹100 per question. Payment is the same idempotent flow
// as the exam fee; scoring records the objection when payment.confirmed arrives.
app.post("/applicants/:id/objections", auth("candidate"), async (req, res) => {
  const id = String(req.params.id);
  if (!sameCandidate(req, id)) throw new HttpError(403, "forbidden");
  const b = z.object({ shift: z.number().int().min(1).max(3), question: z.number().int().min(1).max(150) }).parse(req.body);
  const r = await payOrder(id, objectionPurpose(b.shift, b.question), OBJECTION_FEE_PAISE);
  res.status(r.status === "PAID" ? 200 : 202).json({ ...r, feePaise: OBJECTION_FEE_PAISE });
});

app.get("/applicants/:id/payments", auth("candidate", "controller", "finance"), async (req, res) => {
  const id = String(req.params.id);
  if (!sameCandidate(req, id)) throw new HttpError(403, "forbidden");
  const { rows } = await db.execute(sql`select o.purpose, o.amount_paise, o.status, o.created_at, r.status as refund_status, r.reason as refund_reason
    from registration.payment_orders o left join registration.refunds r on r.order_id = o.id and r.txn_id = o.gateway_txn_id where o.applicant_id = ${id} order by o.created_at`);
  res.json(rows);
});

// Photo update: new version in object storage + event. Allocation reacts by
// regenerating only this candidate's admit card, at urgent priority.
app.put("/applicants/:id/photo", auth("candidate"), async (req, res) => {
  const id = String(req.params.id);
  if (!sameCandidate(req, id)) throw new HttpError(403, "forbidden");
  const { imageBase64 } = z.object({ imageBase64: z.string().min(10) }).parse(req.body);
  const img = Buffer.from(imageBase64, "base64");
  const isPng = img.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  const isJpeg = img[0] === 0xff && img[1] === 0xd8;
  if (!isPng && !isJpeg) throw new HttpError(400, "photo must be a PNG or JPEG image");
  if (img.length > 2_000_000) throw new HttpError(400, "photo too large (max 2 MB)");
  const out = await db.transaction(async (tx) => {
    const u = await tx.execute(sql`update registration.applicants set photo_version = photo_version + 1 where id = ${id} returning photo_version, fee_status`);
    if (!u.rows.length) throw new HttpError(404, "not found");
    const v = (u.rows[0] as any).photo_version as number;
    const key = `photos/${id}/v${v}.png`;
    await putObject(key, img, isPng ? "image/png" : "image/jpeg");
    await tx.execute(sql`update registration.applicants set photo_key = ${key} where id = ${id}`);
    await emit(tx, SCHEMA, "applicant.photo_updated", { applicantId: id, photoKey: key, photoVersion: v });
    return { photoVersion: v };
  });
  res.json(out);
});

// Gateway callback. Signed with HMAC; may arrive twice, late, or never.
app.post("/webhooks/gateway", async (req, res) => {
  if (!hmacOk(config.gateway.secret, JSON.stringify(req.body), req.header("x-signature"))) throw new HttpError(401, "bad signature");
  const { orderId, txnId, status } = z.object({ orderId: z.string().uuid(), txnId: z.string(), status: z.enum(["SUCCESS", "FAILED"]) }).parse(req.body);
  await applyGatewayResult(orderId, txnId, status, "callback");
  res.json({ ok: true });
});

// Bulk demo/scenario data. Applicants are fee-waived so they become ready at once.
app.post("/admin/seed", auth("controller"), async (req, res) => {
  const { count, seed } = z.object({ count: z.number().int().positive().max(1_000_000), seed: z.number().int() }).parse(req.body);
  const r = rng(seed);
  let created = 0;
  while (created < count) {
    const n = Math.min(1000, count - created);
    await db.transaction(async (tx) => {
      for (let i = 0; i < n; i++) {
        const a = syntheticApplicant(r, created + i);
        await createApplicant(tx, { ...a, feeWaiver: true });
      }
    });
    created += n;
  }
  // A few logins for the demo (staff-only endpoint).
  const sample = (await db.execute(sql`select id, dob::text as dob from registration.applicants order by applied_at desc limit 3`)).rows;
  res.json({ created, sampleLogins: sample });
});

app.get("/admin/stats", auth("controller", "finance"), async (_req, res) => {
  const a = (await db.execute(sql`select count(*)::int total, count(*) filter (where fee_status = 'PAID')::int paid, count(*) filter (where fee_status = 'WAIVED')::int waived,
    count(*) filter (where fee_status = 'UNPAID')::int unpaid from registration.applicants`)).rows[0];
  const o = (await db.execute(sql`select count(*) filter (where status = 'PENDING')::int pending, count(*) filter (where purpose like 'OBJECTION:%' and status = 'PAID')::int objections_paid,
    coalesce(sum(amount_paise) filter (where status = 'PAID'), 0)::bigint collected_paise from registration.payment_orders`)).rows[0];
  const r = (await db.execute(sql`select count(*)::int total, count(*) filter (where status = 'DONE')::int done, coalesce(sum(amount_paise) filter (where status = 'DONE'), 0)::bigint refunded_paise from registration.refunds`)).rows[0];
  res.json({ applicants: a, orders: o, refunds: r });
});

app.get("/admin/applicants", auth("controller", "finance"), async (req, res) => {
  const limit = Math.min(Number(req.query.limit ?? 100), 1000);
  const { rows } = await db.execute(sql`select id, name, fee_status from registration.applicants order by id limit ${limit}`);
  res.json(rows);
});

listen(app, "registration");
