import express from "express";
import { z } from "zod";
import { sql } from "drizzle-orm";
import { createApp, listen, HttpError } from "../../shared/http.js";
import { db, runMigrations } from "../../shared/db.js";
import { auth, principal } from "../../shared/auth.js";
import { startClock, now } from "../../shared/clock.js";
import { ensureBucket } from "../../shared/s3.js";
import { enqueue } from "../../shared/queue.js";
import { SCHEMA } from "./schema.js";
import { openBatch, batchStatus, receiveSheet, manualRead, publishKey, readiness, recordAttendance } from "./pipeline.js";
import { explainChange } from "./score.js";

await runMigrations(SCHEMA);
await ensureBucket();
await startClock();
const app = createApp();

// --- scan ingestion (scanning hubs) ---
// Protocol: 1) POST manifest  2) PUT each sheet  3) GET status to resume.
// Upload breaks halfway? GET the batch, upload only `missing`.
app.post("/hubs/:hub/batches", auth("hub"), async (req, res) => {
  const b = z.object({ batchId: z.string().min(1), sheets: z.array(z.object({ serial: z.string(), sha256: z.string().length(64) })).min(1).max(5000) }).parse(req.body);
  res.json(await openBatch(String(req.params.hub), b.batchId, b.sheets));
});
app.get("/hubs/:hub/batches/:batch", auth("hub", "controller"), async (req, res) => {
  res.json(await batchStatus(String(req.params.hub), String(req.params.batch)));
});
app.put("/hubs/:hub/batches/:batch/sheets/:serial", auth("hub"), express.raw({ type: "*/*", limit: "5mb" }), async (req, res) => {
  if (!Buffer.isBuffer(req.body) || !req.body.length) throw new HttpError(400, "send the image bytes with content-type application/octet-stream");
  const r = await receiveSheet(String(req.params.hub), String(req.params.batch), String(req.params.serial), req.body);
  res.status(r.duplicate ? 200 : 201).json(r);
});

app.get("/admin/stats", auth("controller", "expert"), async (_req, res) => {
  const sheets = (await db.execute(sql`select status, count(*)::int n from scoring.sheets group by 1`)).rows;
  const keys = (await db.execute(sql`select k.shift, k.version, k.stage, (select count(*)::int from scoring.marks m where m.key_id = k.id) scored from scoring.keys k order by shift, version`)).rows;
  const objections = (await db.execute(sql`select status, count(*)::int n from scoring.objections group by 1`)).rows;
  const pubs = (await db.execute(sql`select id, norm_id, publish_at, reason, rows from scoring.publications order by id`)).rows;
  const batches = (await db.execute(sql`select count(*)::int n from scoring.batches`)).rows[0];
  res.json({ sheets, keys, objections, publications: pubs, batches });
});

// --- attendance from centres (scenario 15) ---
app.post("/centres/:centreId/attendance", auth("hub", "controller"), async (req, res) => {
  const b = z.object({ shift: z.number().int().min(1).max(3), seq: z.number().int().positive(), records: z.array(z.object({ candidateId: z.string(), present: z.boolean() })).max(5000) }).parse(req.body);
  res.json(await recordAttendance(String(req.params.centreId), b.shift, b.seq, b.records));
});

app.get("/candidates/:id/objections", auth("candidate", "controller", "expert"), async (req, res) => {
  const id = String(req.params.id);
  const p = principal(req);
  if (p.role === "candidate" && p.sub !== id) throw new HttpError(403, "forbidden");
  res.json((await db.execute(sql`select shift, question, status, filed_at from scoring.objections where applicant_id = ${id} order by filed_at`)).rows);
});

app.get("/admin/objections", auth("controller", "expert"), async (_req, res) => {
  res.json((await db.execute(sql`select shift, question, status, count(*)::int n from scoring.objections group by 1, 2, 3 order by 1, 2, 3`)).rows);
});

// --- review queue (scenario 8) ---
app.get("/admin/review-queue", auth("controller"), async (_req, res) => {
  const { rows } = await db.execute(sql`select s.serial, s.status, s.problem, s.shift, r.answers, r.unreadable from scoring.sheets s
    left join scoring.reads r on r.serial = s.serial where s.status in ('NEEDS_REVIEW','CORRUPT') order by s.received_at limit 200`);
  res.json(rows);
});
app.post("/admin/review/:serial", auth("controller"), async (req, res) => {
  const { answers } = z.object({ answers: z.array(z.enum(["A", "B", "C", "D", "*"]).nullable()).length(150) }).parse(req.body);
  res.json(await manualRead(String(req.params.serial), answers, principal(req).sub));
});

// --- answer keys (subject experts) ---
const KeyBody = z.object({
  shift: z.number().int().min(1).max(3),
  stage: z.enum(["PROVISIONAL", "FINAL"]),
  reason: z.string().min(3),
  items: z.array(z.object({ q: z.number().int(), accept: z.array(z.enum(["A", "B", "C", "D"])), dropped: z.boolean().optional() })).length(150),
});
app.post("/admin/keys", auth("expert", "controller"), async (req, res) => {
  const b = KeyBody.parse(req.body);
  res.status(201).json(await publishKey(b.shift, b.stage, b.items, b.reason));
});
app.get("/admin/keys", auth("expert", "controller"), async (_req, res) => {
  res.json((await db.execute(sql`select id, shift, version, stage, reason, created_at from scoring.keys order by shift, version`)).rows);
});

// --- publication ---
app.get("/admin/readiness", auth("controller"), async (_req, res) => res.json(await readiness()));
app.post("/admin/publications", auth("controller"), async (req, res) => {
  const b = z.object({
    publishAt: z.string().datetime({ offset: true }),
    reason: z.string().min(3),
    // Fault injection for scenario 14 only (publishes a wrongly normalised result).
    normalisation: z.object({ faultInvertShifts: z.array(z.number().int()).optional() }).default({}),
  }).parse(req.body);
  const r = await readiness();
  if (!r.ready) throw new HttpError(409, `not ready to publish: ${r.blockers.join("; ")}`);
  const job = await enqueue("scoring", "publish", b, { jobId: `publish:${Date.now()}` });
  res.status(202).json({ jobId: job.id });
});
app.get("/admin/publications", auth("controller"), async (_req, res) => {
  res.json((await db.execute(sql`select * from scoring.publications order by id`)).rows);
});

// Lineage (invariant 5): where a candidate's marks came from, for staff/helpdesk.
app.get("/admin/candidates/:id/lineage", auth("controller"), async (req, res) => {
  const { rows } = await db.execute(sql`select s.serial, s.sha256, s.object_key, k.shift, k.version as key_version, k.stage, m.raw_q / 4.0 as raw, m.detail
    from scoring.sheets s join scoring.marks m on m.serial = s.serial join scoring.keys k on k.id = m.key_id where s.candidate_id = ${String(req.params.id)} order by k.version`);
  const out = (rows as any[]).map((r, i, a) => ({ ...r, changedFromPrevious: i ? explainChange(a[i - 1].detail, r.detail) : [] }));
  // Invariant 6: nobody, staff included, sees marks before the announced minute.
  // Before then the trace shows sheet, image and key versions only.
  const live = Number(((await db.execute(sql`select count(*)::int n from scoring.publications where publish_at <= ${now()}`)).rows[0] as any).n) > 0;
  res.json(live ? out : out.map(({ raw, detail, changedFromPrevious, ...trace }) => ({ ...trace, marks: "hidden until the announced minute" })));
});

listen(app, "scoring");
