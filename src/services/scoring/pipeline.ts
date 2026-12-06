import { sql } from "drizzle-orm";
import { db, textArray, intArray, type Tx } from "../../shared/db.js";
import { emit } from "../../shared/outbox.js";
import { getObject, putObject } from "../../shared/s3.js";
import { enqueue, queue, PRIORITY } from "../../shared/queue.js";
import { sha256 } from "../../shared/crypto.js";
import { log } from "../../shared/logger.js";
import { HttpError } from "../../shared/http.js";
import { SCHEMA } from "./schema.js";
import { readSheet, scoreAnswers, normalise, type KeyItem, type Answer } from "./score.js";

// ---------- ingestion ----------
export async function openBatch(hubId: string, batchId: string, manifest: { serial: string; sha256: string }[]) {
  await db.execute(sql`insert into scoring.batches (hub_id, batch_id, manifest, total)
    values (${hubId}, ${batchId}, ${JSON.stringify(manifest)}::jsonb, ${manifest.length}) on conflict do nothing`);
  return batchStatus(hubId, batchId);
}

// What still needs uploading. A sheet counts as received if it arrived in
// this batch OR in any other batch with the same bytes (duplicate batch).
export async function batchStatus(hubId: string, batchId: string) {
  const b = (await db.execute(sql`select manifest, total from scoring.batches where hub_id = ${hubId} and batch_id = ${batchId}`)).rows[0] as any;
  if (!b) throw new HttpError(404, "unknown batch");
  const serials = (b.manifest as any[]).map((m) => m.serial);
  const have = new Set(((await db.execute(sql`select serial, sha256 from scoring.sheets where serial = any(${textArray(serials)})`)).rows as any[])
    .filter((r) => (b.manifest as any[]).find((m) => m.serial === r.serial)?.sha256 === r.sha256).map((r) => r.serial));
  const missing = serials.filter((s: string) => !have.has(s));
  return { hubId, batchId, total: b.total, received: b.total - missing.length, missing };
}

export async function receiveSheet(hubId: string, batchId: string, serial: string, body: Buffer) {
  const b = (await db.execute(sql`select manifest from scoring.batches where hub_id = ${hubId} and batch_id = ${batchId}`)).rows[0] as any;
  if (!b) throw new HttpError(404, "unknown batch");
  const item = (b.manifest as any[]).find((m) => m.serial === serial);
  if (!item) throw new HttpError(400, "sheet not in batch manifest");
  const digest = sha256(body);
  if (digest !== item.sha256) throw new HttpError(422, "checksum mismatch: upload broken, please resend this sheet");

  const key = `sheets/${digest}`; // content-addressed: the same image is stored once
  await putObject(key, body, "application/octet-stream");
  const isNew = await db.transaction(async (tx) => {
    const ins = await tx.execute(sql`insert into scoring.sheets (serial, sha256, object_key, first_hub) values (${serial}, ${digest}, ${key}, ${hubId})
      on conflict (serial) do nothing returning serial`);
    await tx.execute(sql`insert into scoring.batch_items values (${hubId}, ${batchId}, ${serial}) on conflict do nothing`);
    if (!ins.rows.length) {
      const ex = (await tx.execute(sql`select sha256, status from scoring.sheets where serial = ${serial} for update`)).rows[0] as any;
      if (ex.sha256 !== digest && ex.status === "CORRUPT") {
        // A rescan of a sheet whose image was corrupt. The old image stays in
        // object storage and is recorded; the sheet is read again.
        await tx.execute(sql`insert into scoring.sheet_conflicts values (${serial}, ${ex.sha256}, ${"rescan-replaced"}) on conflict do nothing`);
        await tx.execute(sql`update scoring.sheets set sha256 = ${digest}, object_key = ${key}, status = 'RECEIVED', problem = null where serial = ${serial}`);
        return true;
      }
      if (ex.sha256 !== digest) {
        const c = await tx.execute(sql`insert into scoring.sheet_conflicts values (${serial}, ${digest}, ${hubId}) on conflict do nothing returning serial`);
        if (c.rows.length) await emit(tx, SCHEMA, "alert.raised", { kind: "sheet_conflict", message: `sheet ${serial} uploaded again with different image`, ref: serial });
      }
    }
    return ins.rows.length > 0;
  });
  if (isNew) await enqueue("scoring", "read", { serial }, { jobId: `read:${serial}:${digest.slice(0, 12)}`, priority: PRIORITY.NORMAL });
  return { serial, duplicate: !isNew };
}

// ---------- reading + scoring ----------
async function latestKey(shift: number) {
  return (await db.execute(sql`select * from scoring.keys where shift = ${shift} order by version desc limit 1`)).rows[0] as any;
}

// Scenario 16: a corrupt image is marked CORRUPT and an alert is raised in the
// same transaction. The job succeeds, so nothing queued behind it waits.
export async function readOne(serial: string) {
  const sh = (await db.execute(sql`select * from scoring.sheets where serial = ${serial}`)).rows[0] as any;
  if (!sh || sh.status !== "RECEIVED") return { skipped: sh?.status };
  const img = await getObject(sh.object_key);
  const r = readSheet(img);
  if (r.kind === "corrupt") {
    await db.transaction(async (tx) => {
      await tx.execute(sql`update scoring.sheets set status = 'CORRUPT', problem = ${r.reason} where serial = ${serial} and status = 'RECEIVED'`);
      await emit(tx, SCHEMA, "alert.raised", { kind: "corrupt_sheet", message: `sheet ${serial}: ${r.reason}; rescan needed`, ref: serial });
    });
    return { corrupt: r.reason };
  }
  if (r.serial !== serial) {
    await db.execute(sql`update scoring.sheets set status = 'CORRUPT', problem = 'serial in image does not match upload' where serial = ${serial}`);
    return { corrupt: "serial mismatch" };
  }
  // Scenario 15: a sheet for a candidate marked absent is flagged, not scored.
  const absent = (await db.execute(sql`select 1 from scoring.attendance where candidate_id = ${r.candidateId} and shift = ${r.shift} and not present`)).rows.length > 0;
  const status = absent ? "FLAGGED" : r.kind === "review" ? "NEEDS_REVIEW" : "READ";
  try {
    await db.transaction(async (tx) => {
      await tx.execute(sql`insert into scoring.reads (serial, answers, source, unreadable) values (${serial}, ${JSON.stringify(r.answers)}::jsonb, 'OMR',
        ${r.kind === "review" ? JSON.stringify(r.unreadable) : null}::jsonb) on conflict do nothing`);
      await tx.execute(sql`update scoring.sheets set status = ${status}, candidate_id = ${r.candidateId}, shift = ${r.shift},
        problem = ${absent ? "sheet uploaded for a candidate marked absent" : r.kind === "review" ? `questions ${r.unreadable.join(",")} unreadable by machine` : null} where serial = ${serial}`);
    });
  } catch (e: any) {
    if (e?.cause?.code !== "23505" && e?.code !== "23505") throw e;
    // Two different sheets claim the same candidate: a person must decide.
    await db.execute(sql`update scoring.sheets set status = 'NEEDS_REVIEW', shift = ${r.shift}, problem = ${`second sheet for candidate ${r.candidateId}`} where serial = ${serial}`);
    return { review: "duplicate candidate" };
  }
  if (status === "READ") await scoreSerials([serial], r.shift);
  return { status };
}

// Score sheets against the latest key of their shift. Idempotent per (sheet, key).
export async function scoreSerials(serials: string[], shift: number, keyId?: number) {
  const key = keyId ? (await db.execute(sql`select * from scoring.keys where id = ${keyId}`)).rows[0] as any : await latestKey(shift);
  if (!key) return { scored: 0, reason: "no key yet" };
  const { rows } = await db.execute(sql`select r.serial, r.answers from scoring.reads r join scoring.sheets s on s.serial = r.serial
    where r.serial = any(${textArray(serials)}) and s.status = 'READ' and s.shift = ${key.shift}
    and not exists (select 1 from scoring.marks m where m.serial = r.serial and m.key_id = ${key.id})`);
  for (const r of rows as any[]) {
    const m = scoreAnswers(r.answers as Answer[], key.items as KeyItem[]);
    await db.execute(sql`insert into scoring.marks (serial, key_id, raw_q, correct, wrong, blank, dropped, detail)
      values (${r.serial}, ${key.id}, ${m.rawQ}, ${m.correct}, ${m.wrong}, ${m.blank}, ${m.dropped}, ${m.detail}) on conflict do nothing`);
  }
  return { scored: rows.length, keyId: key.id };
}

// A person reads a sheet the machine could not.
export async function manualRead(serial: string, answers: Answer[], reviewer: string) {
  const sh = (await db.execute(sql`select * from scoring.sheets where serial = ${serial}`)).rows[0] as any;
  if (!sh || sh.status !== "NEEDS_REVIEW") throw new HttpError(409, "sheet is not awaiting review");
  await db.transaction(async (tx) => {
    await tx.execute(sql`insert into scoring.reads (serial, answers, source, reviewer) values (${serial}, ${JSON.stringify(answers)}::jsonb, 'MANUAL', ${reviewer})
      on conflict (serial) do update set answers = excluded.answers, source = 'MANUAL', reviewer = excluded.reviewer, read_at = now()`);
    await tx.execute(sql`update scoring.sheets set status = 'READ', problem = null where serial = ${serial}`);
  });
  return scoreSerials([serial], sh.shift);
}

// ---------- attendance (scenario 15) ----------
// Centres send attendance whenever they get connectivity: hours late, in any
// order, possibly twice. Per (candidate, shift) the highest seq wins, so a
// stale record can never overwrite a newer one. A sheet whose candidate is
// (now) absent is FLAGGED and leaves scoring; if a later record says present,
// the sheet is read and scored again.
export async function recordAttendance(centreId: string, shift: number, seq: number, records: { candidateId: string; present: boolean }[]) {
  const applied = await db.execute(sql`
    insert into scoring.attendance (candidate_id, shift, centre_id, present, seq)
    select x."candidateId", ${shift}, ${centreId}, x.present, ${seq} from jsonb_to_recordset(${JSON.stringify(records)}::jsonb) as x("candidateId" text, present boolean)
    on conflict (candidate_id, shift) do update set present = excluded.present, seq = excluded.seq, centre_id = excluded.centre_id, received_at = now()
      where scoring.attendance.seq < excluded.seq
    returning candidate_id, present`);
  const rows = applied.rows as any[];
  const absent = rows.filter((r) => !r.present).map((r) => r.candidate_id);
  const present = rows.filter((r) => r.present).map((r) => r.candidate_id);
  const flagged = absent.length ? (await db.execute(sql`update scoring.sheets set status = 'FLAGGED', problem = 'sheet uploaded for a candidate marked absent'
    where candidate_id = any(${textArray(absent)}) and shift = ${shift} and status in ('READ','NEEDS_REVIEW') returning serial`)).rows.length : 0;
  const unflagged = present.length ? (await db.execute(sql`update scoring.sheets set status = 'RECEIVED', problem = null
    where candidate_id = any(${textArray(present)}) and shift = ${shift} and status = 'FLAGGED' returning serial, sha256`)).rows as any[] : [];
  if (unflagged.length) await db.execute(sql`delete from scoring.reads where serial = any(${textArray(unflagged.map((u) => u.serial))})`);
  for (const u of unflagged) await enqueue("scoring", "read", { serial: u.serial }, { jobId: `read:${u.serial}:${u.sha256.slice(0, 12)}:a${seq}` });
  return { applied: rows.length, ignoredAsStale: records.length - rows.length, flagged, unflagged: unflagged.length };
}

// ---------- objections ----------
// Which questions did the final key change relative to the provisional key?
async function changedQuestions(tx: Tx, finalKey: any): Promise<Set<number>> {
  const prov = (await tx.execute(sql`select items from scoring.keys where shift = ${finalKey.shift} and stage = 'PROVISIONAL' and version < ${finalKey.version} order by version desc limit 1`)).rows[0] as any;
  if (!prov) return new Set();
  const before = new Map((prov.items as KeyItem[]).map((k) => [k.q, k]));
  const out = new Set<number>();
  for (const k of finalKey.items as KeyItem[]) {
    const b = before.get(k.q);
    if (!b || !!b.dropped !== !!k.dropped || [...b.accept].sort().join() !== [...k.accept].sort().join()) out.add(k.q);
  }
  return out;
}

// Decide every open objection for a shift against its first FINAL key. Each is
// decided once (FILED -> UPHELD | REJECTED) and announced with an event;
// registration refunds upheld ones exactly once.
export async function decideObjections(tx: Tx, shift: number) {
  const fin = (await tx.execute(sql`select * from scoring.keys where shift = ${shift} and stage = 'FINAL' order by version limit 1`)).rows[0] as any;
  if (!fin) return 0;
  const changed = await changedQuestions(tx, fin);
  const open = (await tx.execute(sql`update scoring.objections set status = case when question = any(${intArray([...changed])}) then 'UPHELD' else 'REJECTED' end,
    decided_key_id = ${fin.id} where shift = ${shift} and status = 'FILED' returning *`)).rows as any[];
  for (const o of open)
    await emit(tx, SCHEMA, "objection.decided", { applicantId: o.applicant_id, orderId: o.order_id, shift, question: o.question, upheld: o.status === "UPHELD", keyVersion: fin.version });
  return open.length;
}

// ---------- answer keys + re-scoring ----------
export async function publishKey(shift: number, stage: "PROVISIONAL" | "FINAL", items: KeyItem[], reason: string) {
  const qs = new Set(items.map((i) => i.q));
  if (qs.size !== 150 || [...qs].some((q) => q < 1 || q > 150)) throw new HttpError(400, "a key must have exactly one item for each of the 150 questions");
  const key = await db.transaction(async (tx) => {
    const v = (await tx.execute(sql`select coalesce(max(version), 0) + 1 as v from scoring.keys where shift = ${shift}`)).rows[0] as any;
    const k = (await tx.execute(sql`insert into scoring.keys (shift, version, stage, items, reason) values (${shift}, ${v.v}, ${stage}, ${JSON.stringify(items)}::jsonb, ${reason}) returning id, version`)).rows[0] as any;
    await emit(tx, SCHEMA, "answer_key.published", { shift, keyId: k.id, version: k.version, stage });
    if (stage === "FINAL") await decideObjections(tx, shift);
    return k;
  });
  // Fast path; the scoring worker also plans it from the answer_key.published
  // event, so a crash right here loses nothing (same job id, planned once).
  await enqueue("scoring", "rescore-plan", { keyId: key.id }, { jobId: `rescore-plan:${key.id}` }).catch(() => {});
  return key;
}

// Fan out re-scoring for one key into batches of 500 sheets.
export async function planRescore(keyId: number) {
  const k = (await db.execute(sql`select * from scoring.keys where id = ${keyId}`)).rows[0] as any;
  const serials = ((await db.execute(sql`select serial from scoring.sheets where shift = ${k.shift} and status = 'READ' order by serial`)).rows as any[]).map((r) => r.serial);
  const jobs = [];
  for (let i = 0, b = 0; i < serials.length; i += 500, b++)
    jobs.push({ name: "score", data: { serials: serials.slice(i, i + 500), shift: k.shift, keyId }, opts: { jobId: `score_${keyId}_${b}`, priority: PRIORITY.BULK } });
  for (let i = 0; i < jobs.length; i += 1000) await queue("scoring").addBulk(jobs.slice(i, i + 1000));
  return { batches: jobs.length, sheets: serials.length };
}

// ---------- readiness, normalisation, publication ----------
// Invariant 6: publish only when every sheet is scored against the FINAL key.
export async function readiness() {
  const blockers: string[] = [];
  // FLAGGED sheets (candidate marked absent) are withheld for inquiry and do
  // not block everyone else's result (decision D19).
  const pending = (await db.execute(sql`select status, count(*)::int n from scoring.sheets where status not in ('READ','FLAGGED') group by status`)).rows as any[];
  for (const p of pending) blockers.push(`${p.n} sheet(s) ${p.status}`);
  const withheld = ((await db.execute(sql`select count(*)::int n from scoring.sheets where status = 'FLAGGED'`)).rows[0] as any).n as number;
  const shifts = ((await db.execute(sql`select distinct shift from scoring.sheets where shift is not null order by shift`)).rows as any[]).map((r) => r.shift as number);
  if (!shifts.length) blockers.push("no sheets");
  const keyIds: Record<string, number> = {};
  for (const sh of shifts) {
    const k = await latestKey(sh);
    if (!k) { blockers.push(`shift ${sh}: no answer key`); continue; }
    if (k.stage !== "FINAL") blockers.push(`shift ${sh}: latest key v${k.version} is not FINAL`);
    keyIds[sh] = k.id;
    const un = (await db.execute(sql`select count(*)::int n from scoring.sheets s where s.shift = ${sh} and s.status = 'READ'
      and not exists (select 1 from scoring.marks m where m.serial = s.serial and m.key_id = ${k.id})`)).rows[0] as any;
    if (un.n) blockers.push(`shift ${sh}: ${un.n} sheet(s) not yet scored against key v${k.version}`);
  }
  const noDob = (await db.execute(sql`select count(*)::int n from scoring.sheets s left join scoring.candidates c on c.id = s.candidate_id where s.status = 'READ' and c.id is null`)).rows[0] as any;
  if (noDob.n) blockers.push(`${noDob.n} sheet(s) for unknown candidates`);
  return { ready: blockers.length === 0, blockers, keyIds, withheld };
}

export type NormParams = { faultInvertShifts?: number[] };
export async function computeNormalisation(keyIds: Record<string, number>, params: NormParams = {}) {
  const ids = Object.values(keyIds);
  const { rows } = await db.execute(sql`select s.candidate_id, s.serial, s.shift, m.key_id, m.raw_q, m.wrong, c.dob::text as dob
    from scoring.sheets s join scoring.marks m on m.serial = s.serial and m.key_id = any(${intArray(ids)})
    join scoring.candidates c on c.id = s.candidate_id where s.status = 'READ'`);
  const src = rows as any[];
  const n = normalise(src.map((r) => ({ candidateId: r.candidate_id, shift: r.shift, rawQ: r.raw_q, wrong: r.wrong, dob: r.dob })), params);
  const bySerial = new Map(src.map((r) => [r.candidate_id, r]));
  return db.transaction(async (tx) => {
    const run = (await tx.execute(sql`insert into scoring.norm_runs (key_ids, params, stats, candidates) values (${JSON.stringify(keyIds)}::jsonb, ${JSON.stringify(params)}::jsonb,
      ${JSON.stringify({ overall: n.overall, byShift: n.byShift })}::jsonb, ${n.rows.length}) returning id`)).rows[0] as any;
    for (let i = 0; i < n.rows.length; i += 2000) {
      const chunk = n.rows.slice(i, i + 2000);
      await tx.execute(sql`insert into scoring.norm_marks (norm_id, candidate_id, serial, key_id, shift, raw, normalised, wrong, dob, rank)
        select ${run.id}, * from jsonb_to_recordset(${JSON.stringify(chunk.map((r) => ({ c: r.candidateId, s: bySerial.get(r.candidateId).serial, k: bySerial.get(r.candidateId).key_id, sh: r.shift, raw: r.raw, n: r.normalised, w: r.wrong, d: r.dob, rk: r.rank })))}::jsonb)
        as x(c text, s text, k int, sh int, raw numeric, n numeric, w int, d date, rk int)`);
    }
    return run.id as number;
  });
}

// Build the published snapshot (JSON lines in object storage) and announce it.
// The results service imports it into its own read model; scoring can then be
// stopped without affecting lookups (scenario 12).
export async function publish(publishAt: string, reason: string, params: NormParams = {}) {
  const r = await readiness();
  if (!r.ready) throw new HttpError(409, `not ready to publish: ${r.blockers.join("; ")}`);
  let norm = (await db.execute(sql`select id from scoring.norm_runs where key_ids = ${JSON.stringify(r.keyIds)}::jsonb and params = ${JSON.stringify(params)}::jsonb order by id desc limit 1`)).rows[0] as any;
  const normId: number = norm?.id ?? (await computeNormalisation(r.keyIds, params));
  const { rows } = await db.execute(sql`
    select nm.*, k.version as key_version, m.correct, m.wrong as m_wrong, m.blank, m.dropped, m.detail, s.sha256,
      pk.version as prev_key_version, pm.detail as prev_detail, pm.raw_q as prev_raw_q
    from scoring.norm_marks nm
    join scoring.keys k on k.id = nm.key_id
    join scoring.marks m on m.serial = nm.serial and m.key_id = nm.key_id
    join scoring.sheets s on s.serial = nm.serial
    left join lateral (select * from scoring.keys k2 where k2.shift = nm.shift and k2.version < k.version order by k2.version desc limit 1) pk on true
    left join scoring.marks pm on pm.serial = nm.serial and pm.key_id = pk.id
    where nm.norm_id = ${normId} order by nm.rank, nm.candidate_id`);
  const lines = (rows as any[]).map((x) =>
    JSON.stringify({
      candidateId: x.candidate_id, rank: x.rank, normalised: Number(x.normalised), raw: Number(x.raw), shift: x.shift,
      correct: x.correct, wrong: x.m_wrong, blank: x.blank, dropped: x.dropped, detail: x.detail,
      keyVersion: x.key_version, normVersion: normId, sheetSerial: x.serial, sheetSha256: x.sha256,
      prevKeyVersion: x.prev_key_version, prevDetail: x.prev_detail, prevRaw: x.prev_raw_q == null ? null : x.prev_raw_q / 4,
    }),
  );
  const body = Buffer.from(lines.join("\n"));
  const digest = sha256(body);
  const key = `results/norm-${normId}-${digest.slice(0, 12)}.jsonl`;
  await putObject(key, body, "application/x-ndjson");
  const pub = await db.transaction(async (tx) => {
    const p = (await tx.execute(sql`insert into scoring.publications (norm_id, publish_at, reason, object_key, sha256, rows)
      values (${normId}, ${publishAt}, ${reason}, ${key}, ${digest}, ${lines.length}) returning id`)).rows[0] as any;
    await emit(tx, SCHEMA, "results.snapshot_ready", { publicationId: p.id, normVersion: normId, publishAt, reason, objectKey: key, sha256: digest, rows: lines.length });
    return p;
  });
  log.info({ publicationId: pub.id, normId, rows: lines.length }, "results snapshot published");
  return { publicationId: pub.id, normVersion: normId, rows: lines.length, objectKey: key };
}
