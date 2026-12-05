import { sql } from "drizzle-orm";
import { db, textArray, intArray } from "../../shared/db.js";
import { emit } from "../../shared/outbox.js";
import { enqueue, PRIORITY } from "../../shared/queue.js";
import { log } from "../../shared/logger.js";
import { allocate, reallocateAfterCancellation, hashInput, hashOutput, type Cand, type Seat } from "./allocate.js";
import { SCHEMA } from "./schema.js";

async function loadInput(includeCancelled = false) {
  const c = await db.execute(sql`select id, district_prefs, needs_ground_floor or needs_scribe as needs_gf, applied_at from allocation.candidates`);
  const cands: Cand[] = (c.rows as any[]).map((r) => ({ id: r.id, prefs: r.district_prefs, needsGf: r.needs_gf, appliedAt: new Date(r.applied_at).getTime() }));
  const s = await db.execute(sql`select s.id, s.centre_id, ce.district, s.shift, s.seat_no, s.ground_floor
    from allocation.seats s join allocation.centres ce on ce.id = s.centre_id
    where ${includeCancelled ? sql`true` : sql`ce.status = 'ACTIVE'`}`);
  const seats: Seat[] = (s.rows as any[]).map((r) => ({ id: r.id, centreId: r.centre_id, district: r.district, shift: r.shift, seatNo: r.seat_no, gf: r.ground_floor }));
  return { cands, seats };
}

async function saveAssignments(runId: number, a: Map<string, number>) {
  const entries = [...a];
  for (let i = 0; i < entries.length; i += 5000) {
    const chunk = entries.slice(i, i + 5000);
    await db.execute(sql`insert into allocation.assignments (run_id, candidate_id, seat_id)
      select ${runId}, c, s from unnest(${textArray(chunk.map((e) => e[0]))}, ${intArray(chunk.map((e) => e[1]))}) as t(c, s)
      on conflict do nothing`);
  }
}

export async function activeRun() {
  return (await db.execute(sql`select * from allocation.runs where status = 'ACTIVE'`)).rows[0] as any;
}

// Executes a queued run. Safe to re-execute after a crash: assignments are
// inserted with ON CONFLICT DO NOTHING and the hash is recomputed from memory.
export async function executeRun(runId: number) {
  const run = (await db.execute(sql`select * from allocation.runs where id = ${runId}`)).rows[0] as any;
  if (!run || run.status !== "QUEUED") return { skipped: run?.status };
  const t0 = Date.now();

  // VERIFY re-runs whatever produced the active run, on the same data: a full
  // allocation from scratch, or (after a centre cancelled) the derivation from
  // its parent run. A fresh full run would legitimately differ from a derived one.
  if (run.mode === "VERIFY") {
    const act = await activeRun();
    if (act?.kind === "CANCELLATION") {
      const prevRows = (await db.execute(sql`select candidate_id, seat_id from allocation.assignments where run_id = ${act.parent_run_id}`)).rows as any[];
      const prev = new Map(prevRows.map((r) => [r.candidate_id as string, r.seat_id as number]));
      const { cands, seats } = await loadInput(true);
      const cancelled = new Set(((await db.execute(sql`select id from allocation.centres where status = 'CANCELLED'`)).rows as any[]).map((r) => r.id));
      const r = reallocateAfterCancellation(prev, cands, seats, cancelled);
      const inputHash = hashInput(cands, seats), outputHash = hashOutput(r.assignments);
      const ok = act.input_hash === inputHash && act.output_hash === outputHash;
      await db.execute(sql`update allocation.runs set status = ${ok ? "VERIFIED" : "MISMATCH"}, input_hash = ${inputHash}, output_hash = ${outputHash},
        allocated = ${r.assignments.size}, unallocated = ${JSON.stringify(r.unallocated)}::jsonb,
        note = ${`re-derived run ${act.id} from run ${act.parent_run_id} and compared`} where id = ${runId}`);
      return { status: ok ? "VERIFIED" : "MISMATCH", ms: Date.now() - t0 };
    }
  }

  if (run.kind === "FULL") {
    const { cands, seats } = await loadInput();
    const r = allocate(cands, seats);
    const inputHash = hashInput(cands, seats);
    const outputHash = hashOutput(r.assignments);
    if (run.mode === "VERIFY") {
      // Re-run on the same data and compare with the active run: proves determinism.
      const act = await activeRun();
      const ok = act && act.input_hash === inputHash && act.output_hash === outputHash;
      await db.execute(sql`update allocation.runs set status = ${ok ? "VERIFIED" : "MISMATCH"}, input_hash = ${inputHash}, output_hash = ${outputHash},
        allocated = ${r.assignments.size}, unallocated = ${JSON.stringify(r.unallocated)}::jsonb,
        note = ${act ? `compared with run ${act.id}` : "no active run"} where id = ${runId}`);
      return { status: ok ? "VERIFIED" : "MISMATCH", ms: Date.now() - t0 };
    }
    await saveAssignments(runId, r.assignments);
    await activate(runId, inputHash, outputHash, r.assignments.size, r.unallocated, "FULL");
    log.info({ runId, allocated: r.assignments.size, unallocated: r.unallocated.length, ms: Date.now() - t0 }, "allocation run activated");
    return { allocated: r.assignments.size, ms: Date.now() - t0 };
  }

  // CANCELLATION: derive from the parent run, moving only affected candidates.
  const parent = (await db.execute(sql`select * from allocation.runs where id = ${run.parent_run_id}`)).rows[0] as any;
  const prevRows = (await db.execute(sql`select candidate_id, seat_id from allocation.assignments where run_id = ${parent.id}`)).rows as any[];
  const prev = new Map(prevRows.map((r) => [r.candidate_id as string, r.seat_id as number]));
  const { cands, seats } = await loadInput(true);
  const cancelled = new Set(((await db.execute(sql`select id from allocation.centres where status = 'CANCELLED'`)).rows as any[]).map((r) => r.id));
  const r = reallocateAfterCancellation(prev, cands, seats, cancelled);
  await saveAssignments(runId, r.assignments);
  await activate(runId, hashInput(cands, seats), hashOutput(r.assignments), r.assignments.size, r.unallocated, "CANCELLATION");
  // Only the moved candidates get new cards (urgent: the exam is days away).
  for (const id of r.moved) await enqueue("admit-cards", "single", { candidateId: id }, { priority: PRIORITY.URGENT, jobId: `card:${id}:run${runId}` });
  return { moved: r.moved.length, unallocated: r.unallocated.length, ms: Date.now() - t0 };
}

async function activate(runId: number, inputHash: string, outputHash: string, allocated: number, unallocated: string[], kind: string) {
  await db.transaction(async (tx) => {
    await tx.execute(sql`update allocation.runs set status = 'SUPERSEDED' where status = 'ACTIVE'`);
    await tx.execute(sql`update allocation.runs set status = 'ACTIVE', activated_at = now(), input_hash = ${inputHash}, output_hash = ${outputHash},
      allocated = ${allocated}, unallocated = ${JSON.stringify(unallocated)}::jsonb where id = ${runId}`);
    await emit(tx, SCHEMA, "allocation.activated", { runId, kind, outputHash, allocated });
    // Invariant 8: a candidate with no seat in the new run (their centre was
    // cancelled and nothing was left) keeps no valid card. Withdraw it, everywhere.
    const gone = await tx.execute(sql`update allocation.admit_cards ac set status = 'INVALID', invalid_reason = ${`withdrawn: no seat in allocation run ${runId}`}
      where ac.status in ('READY', 'GENERATING')
        and not exists (select 1 from allocation.assignments a where a.run_id = ${runId} and a.candidate_id = ac.candidate_id)
      returning ac.candidate_id, ac.version`);
    for (const g of gone.rows as any[])
      await emit(tx, SCHEMA, "admit_card.withdrawn", { candidateId: g.candidate_id, version: g.version, reason: `withdrawn: no seat in allocation run ${runId}` });
  });
  if (kind === "FULL") await enqueue("admit-cards", "plan", { allocRunId: runId }, { jobId: `plan:${runId}`, priority: PRIORITY.NORMAL });
}

// Plan a bulk card run: one BULK-priority job per 50 candidates (small batches keep urgent jobs waiting at most a few seconds). Job ids are
// deterministic, so planning twice does not double the work.
export async function planCardRun(allocRunId: number) {
  const ids = ((await db.execute(sql`select candidate_id from allocation.assignments where run_id = ${allocRunId} order by candidate_id`)).rows as any[]).map((r) => r.candidate_id as string);
  await db.execute(sql`insert into allocation.card_runs (alloc_run_id, total) values (${allocRunId}, ${ids.length}) on conflict do nothing`);
  const jobs = [];
  for (let i = 0, b = 0; i < ids.length; i += 50, b++) jobs.push({ name: "batch", data: { candidateIds: ids.slice(i, i + 50) }, opts: { jobId: `cards_${allocRunId}_${b}`, priority: PRIORITY.BULK } });
  const { queue } = await import("../../shared/queue.js");
  for (let i = 0; i < jobs.length; i += 1000) await queue("admit-cards").addBulk(jobs.slice(i, i + 1000));
  return { batches: jobs.length, candidates: ids.length };
}
