import { z } from "zod";
import { sql } from "drizzle-orm";
import { createApp, listen, HttpError } from "../../shared/http.js";
import { db, runMigrations } from "../../shared/db.js";
import { auth, sameCandidate } from "../../shared/auth.js";
import { startClock } from "../../shared/clock.js";
import { ensureBucket, getObject } from "../../shared/s3.js";
import { redis } from "../../shared/redis.js";
import { enqueue, PRIORITY } from "../../shared/queue.js";
import { rng, DISTRICTS } from "../../shared/seed.js";
import { SCHEMA } from "./schema.js";
import { parseCardToken, cardToken } from "./cards.js";
import { shiftLabel } from "../../shared/schedule.js";
import { activeRun } from "./runs.js";

await runMigrations(SCHEMA);
await ensureBucket();
await startClock();
const app = createApp();

// --- centres ---
app.post("/admin/centres/seed", auth("controller"), async (req, res) => {
  const b = z.object({
    seed: z.number().int(),
    districts: z.number().int().min(1).max(30).default(30),
    centresPerDistrict: z.number().int().min(1).default(15),
    minSeats: z.number().int().min(1).default(200),
    maxSeats: z.number().int().min(1).default(1200),
    shifts: z.number().int().min(1).max(3).default(3),
  }).parse(req.body);
  const r = rng(b.seed);
  let centres = 0, seatCount = 0;
  for (const d of DISTRICTS.slice(0, b.districts)) {
    for (let i = 1; i <= b.centresPerDistrict; i++) {
      const id = `${d}-C${String(i).padStart(2, "0")}`;
      const cap = b.minSeats + Math.floor(r() * (b.maxSeats - b.minSeats + 1));
      const gf = Math.max(1, Math.floor(cap * 0.2));
      await db.transaction(async (tx) => {
        const ins = await tx.execute(sql`insert into allocation.centres (id, district, name, capacity, ground_floor)
          values (${id}, ${d}, ${`Centre ${i}, ${d}`}, ${cap}, ${gf}) on conflict do nothing returning id`);
        if (!ins.rows.length) return;
        await tx.execute(sql`insert into allocation.seats (centre_id, shift, seat_no, ground_floor)
          select ${id}, sh, n, n <= ${gf} from generate_series(1, ${b.shifts}) sh, generate_series(1, ${cap}) n`);
        centres++;
        seatCount += cap * b.shifts;
      });
    }
  }
  res.json({ centres, seats: seatCount });
});

app.get("/admin/centres", auth("controller", "hub"), async (_req, res) => {
  const { rows } = await db.execute(sql`select * from allocation.centres order by id`);
  res.json(rows);
});

// Scenario 3: a centre cancels. Derive a new run that moves only its candidates.
app.post("/admin/centres/:id/cancel", auth("controller"), async (req, res) => {
  const id = String(req.params.id);
  const act = await activeRun();
  if (!act) throw new HttpError(409, "no active allocation");
  const run = await db.transaction(async (tx) => {
    const u = await tx.execute(sql`update allocation.centres set status = 'CANCELLED' where id = ${id} and status = 'ACTIVE' returning id`);
    if (!u.rows.length) throw new HttpError(409, "centre not active");
    const r = await tx.execute(sql`insert into allocation.runs (kind, mode, parent_run_id, note) values ('CANCELLATION', 'ACTIVATE', ${act.id}, ${`centre ${id} cancelled`}) returning id`);
    return (r.rows[0] as any).id as number;
  });
  await enqueue("allocation", "run", { runId: run }, { jobId: `run:${run}` });
  res.status(202).json({ runId: run });
});

// --- allocation runs ---
app.post("/admin/allocation/runs", auth("controller"), async (req, res) => {
  const { mode } = z.object({ mode: z.enum(["ACTIVATE", "VERIFY"]).default("ACTIVATE") }).parse(req.body ?? {});
  const r = await db.execute(sql`insert into allocation.runs (kind, mode) values ('FULL', ${mode}) returning id`);
  const runId = (r.rows[0] as any).id;
  await enqueue("allocation", "run", { runId }, { jobId: `run:${runId}` });
  res.status(202).json({ runId });
});

app.get("/admin/allocation/runs/:id", auth("controller"), async (req, res) => {
  const { rows } = await db.execute(sql`select id, kind, mode, status, parent_run_id, input_hash, output_hash, allocated,
    jsonb_array_length(coalesce(unallocated,'[]'::jsonb)) as unallocated, note, created_at, activated_at from allocation.runs where id = ${Number(req.params.id)}`);
  if (!rows.length) throw new HttpError(404, "not found");
  res.json(rows[0]);
});

// Hubs (simulator) need to know who sits where to print and scan sheets.
app.get("/admin/assignments", auth("controller", "hub"), async (req, res) => {
  const centre = req.query.centreId ? String(req.query.centreId) : null;
  const limit = Math.min(Number(req.query.limit ?? 100000), 1_000_000);
  const { rows } = await db.execute(sql`select a.candidate_id, s.centre_id, s.shift, s.seat_no, ce.district
    from allocation.runs r join allocation.assignments a on a.run_id = r.id join allocation.seats s on s.id = a.seat_id
    join allocation.centres ce on ce.id = s.centre_id
    where r.status = 'ACTIVE' and (${centre}::text is null or s.centre_id = ${centre}) order by a.candidate_id limit ${limit}`);
  res.json(rows);
});

app.get("/admin/stats", auth("controller"), async (_req, res) => {
  const c = (await db.execute(sql`select (select count(*)::int from allocation.candidates) candidates, (select count(*)::int from allocation.centres) centres,
    (select count(*)::int from allocation.centres where status = 'CANCELLED') cancelled_centres, (select count(*)::int from allocation.seats) seats`)).rows[0];
  const run = (await db.execute(sql`select id, kind, allocated, jsonb_array_length(coalesce(unallocated,'[]')) unallocated, output_hash, activated_at from allocation.runs where status = 'ACTIVE'`)).rows[0] ?? null;
  const verified = (await db.execute(sql`select status, count(*)::int n from allocation.runs where mode = 'VERIFY' group by 1`)).rows;
  const cards = (await db.execute(sql`select status, count(*)::int n from allocation.admit_cards group by 1`)).rows;
  res.json({ ...c, activeRun: run, verifyRuns: verified, cards });
});

// --- admit cards ---
// Single-flight: under a burst, one request recomputes the progress figure and
// everyone else awaits that same promise (no cache stampede on the count).
let inflight: Promise<any> | null = null;
let local: { at: number; v: any } = { at: 0, v: null };
async function cardProgress() {
  if (Date.now() - local.at < 2000) return local.v;
  inflight ??= computeProgress().finally(() => (inflight = null));
  return inflight;
}
async function computeProgress() {
  const cached = await redis().get("alloc:card_progress");
  if (cached) { local = { at: Date.now(), v: JSON.parse(cached) }; return local.v; }
  const { rows } = await db.execute(sql`select cr.total, (select count(distinct candidate_id) from allocation.admit_cards where status = 'READY' and run_id = cr.alloc_run_id) as ready
    from allocation.card_runs cr join allocation.runs r on r.id = cr.alloc_run_id and r.status = 'ACTIVE'`);
  const p = rows[0] ? { total: Number((rows[0] as any).total), ready: Number((rows[0] as any).ready) } : null;
  await redis().set("alloc:card_progress", JSON.stringify(p), "EX", 5);
  local = { at: Date.now(), v: p };
  return p;
}

// Scenario 6: thousands ask "where is my card" during generation. One indexed
// read + a 5-second cached progress figure; no heavy work on this path.
app.get("/candidates/:id/admit-card", auth("candidate", "controller"), async (req, res) => {
  const id = String(req.params.id);
  if (!sameCandidate(req, id)) throw new HttpError(403, "forbidden");
  const row = (await db.execute(sql`select ac.version, ac.status, ac.ready_at, exists (select 1 from allocation.runs r join allocation.assignments a on a.run_id = r.id
      where r.status = 'ACTIVE' and a.candidate_id = ${id}) as seated
    from (select 1) one left join lateral (select * from allocation.admit_cards where candidate_id = ${id} order by version desc limit 1) ac on true`)).rows[0] as any;
  if (!row.seated) return res.json({ status: "NOT_ALLOCATED" });
  const card = row.version ? row : null;
  if (card?.status === "READY") {
    const seat = (await db.execute(sql`select s.centre_id, ce.name as centre_name, ce.district, s.shift, s.seat_no, s.ground_floor from allocation.runs r
      join allocation.assignments a on a.run_id = r.id and a.candidate_id = ${id} join allocation.seats s on s.id = a.seat_id join allocation.centres ce on ce.id = s.centre_id where r.status = 'ACTIVE'`)).rows[0];
    return res.json({ status: "READY", version: card.version, readyAt: card.ready_at, seat: seat && { ...seat, when: shiftLabel((seat as any).shift) }, download: `/candidates/${id}/admit-card/pdf`, verifyToken: cardToken(id, card.version) });
  }
  res.json({ status: card ? "GENERATING" : "QUEUED", progress: await cardProgress(), message: "Your admit card is being generated. Please check back shortly." });
});

app.get("/candidates/:id/admit-card/pdf", auth("candidate", "controller"), async (req, res) => {
  const id = String(req.params.id);
  if (!sameCandidate(req, id)) throw new HttpError(403, "forbidden");
  const card = (await db.execute(sql`select object_key from allocation.admit_cards where candidate_id = ${id} and status = 'READY' order by version desc limit 1`)).rows[0] as any;
  if (!card) throw new HttpError(404, "admit card not ready");
  res.type("application/pdf").send(await getObject(card.object_key));
});

// Public QR check. Shows only what a gate officer needs; no photo, no DOB (invariant 10).
app.get("/verify/:token", async (req, res) => {
  const t = parseCardToken(String(req.params.token));
  if (!t) return res.status(400).json({ valid: false, reason: "malformed or forged code" });
  const card = (await db.execute(sql`select ac.status, ac.invalid_reason, ac.version, s.centre_id, s.shift, s.seat_no, c.name
    from allocation.admit_cards ac join allocation.seats s on s.id = ac.seat_id join allocation.candidates c on c.id = ac.candidate_id
    where ac.candidate_id = ${t.candidateId} and ac.version = ${t.version}`)).rows[0] as any;
  if (!card) return res.status(404).json({ valid: false, reason: "unknown card" });
  const masked = String(card.name).split(" ").map((w: string) => w[0] + "*".repeat(Math.max(0, w.length - 1))).join(" ");
  res.json({ valid: card.status === "READY", status: card.status, reason: card.invalid_reason, candidateId: t.candidateId, name: masked, centreId: card.centre_id, shift: card.shift, seatNo: card.seat_no, version: card.version });
});

app.post("/admin/cards/:id/regenerate", auth("controller"), async (req, res) => {
  const id = String(req.params.id);
  await enqueue("admit-cards", "single", { candidateId: id }, { priority: PRIORITY.URGENT, jobId: `card:${id}:${Date.now()}` });
  res.status(202).json({ queued: true });
});

listen(app, "allocation");
