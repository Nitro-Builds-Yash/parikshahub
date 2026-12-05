import { sql } from "drizzle-orm";
import { createApp, listen, HttpError } from "../../shared/http.js";
import { db, runMigrations } from "../../shared/db.js";
import { auth, sameCandidate } from "../../shared/auth.js";
import { startClock, now } from "../../shared/clock.js";
import { redis } from "../../shared/redis.js";
import { SCHEMA } from "./schema.js";

await runMigrations(SCHEMA);
await startClock();
const app = createApp();

// Revisions change rarely; cache the list in memory for 1 s. Visibility is
// decided per request against the shared clock, so every replica switches at
// the same instant and nobody sees a result before publishAt (invariant 6).
let revCache: { at: number; rows: any[] } = { at: 0, rows: [] };
async function revisions() {
  if (Date.now() - revCache.at > 1000) {
    revCache = { at: Date.now(), rows: (await db.execute(sql`select revision, publish_at, reason, norm_version, rows from results.revisions order by revision`)).rows as any[] };
  }
  return revCache.rows;
}
const visible = async () => (await revisions()).filter((r) => new Date(r.publish_at) <= now());

// Rows of a revision never change, so they are cached for an hour.
async function rowFor(revision: number, candidateId: string) {
  const k = `res:${revision}:${candidateId}`;
  const c = await redis().get(k);
  if (c) return c === "-" ? null : JSON.parse(c);
  const r = (await db.execute(sql`select data from results.result_rows where revision = ${revision} and candidate_id = ${candidateId}`)).rows[0] as any;
  await redis().set(k, r ? JSON.stringify(r.data) : "-", "EX", 3600);
  return r?.data ?? null;
}

const diff = (a: string, b: string) => [...b].flatMap((ch, i) => (a[i] !== ch ? [{ q: i + 1, before: a[i], after: ch }] : []));

app.get("/results/:candidateId", auth("candidate", "controller"), async (req, res) => {
  const id = String(req.params.candidateId);
  if (!sameCandidate(req, id)) throw new HttpError(403, "forbidden");
  const vis = await visible();
  if (!vis.length) {
    const next = (await revisions())[0];
    return res.status(404).json({ status: "NOT_PUBLISHED", message: "Results have not been published yet.", announcedFor: next?.publish_at ?? null });
  }
  const history = [];
  let prev: any = null;
  for (const r of vis) {
    const row = await rowFor(r.revision, id);
    if (!row) continue;
    history.push({
      revision: r.revision, publishedAt: r.publish_at, reason: r.reason, rank: row.rank, normalised: row.normalised,
      changedFromPreviousRevision: prev ? { rank: [prev.rank, row.rank], normalised: [prev.normalised, row.normalised] } : null,
    });
    prev = row;
  }
  if (!prev) throw new HttpError(404, "no result for this candidate");
  const cur = prev;
  res.json({
    candidateId: id,
    revision: history.at(-1)!.revision,
    rank: cur.rank,
    outOf: vis.at(-1)!.rows,
    normalised: cur.normalised,
    raw: cur.raw,
    breakdown: { correct: cur.correct, wrong: cur.wrong, blank: cur.blank, dropped: cur.dropped },
    lineage: { sheetSerial: cur.sheetSerial, sheetSha256: cur.sheetSha256, keyVersion: cur.keyVersion, normVersion: cur.normVersion },
    // Helpdesk question: "why did my marks change between provisional and final?"
    provisionalToFinal: cur.prevDetail
      ? { provisionalKeyVersion: cur.prevKeyVersion, provisionalRaw: cur.prevRaw, finalKeyVersion: cur.keyVersion, finalRaw: cur.raw, changedQuestions: diff(cur.prevDetail, cur.detail) }
      : null,
    revisions: history,
    // The candidate's own per-question outcomes (C correct, W wrong, B blank, D dropped, M multiple marks).
    answers: { detail: cur.detail, provisionalDetail: cur.prevDetail ?? null },
  });
});

app.get("/admin/stats", auth("controller"), async (_req, res) => {
  const { rows } = await db.execute(sql`select revision, publish_at, reason, rows, announced_at from results.revisions order by revision`);
  res.json({ now: now().toISOString(), revisions: rows });
});

// Merit list for staff / departments, from the latest visible revision.
app.get("/merit", auth("controller", "department"), async (req, res) => {
  const vis = await visible();
  if (!vis.length) throw new HttpError(404, "not published");
  const rev = vis.at(-1).revision;
  const limit = Math.min(Number(req.query.limit ?? 100), 5000);
  const { rows } = await db.execute(sql`select candidate_id, rank, (data->>'normalised')::numeric as normalised from results.result_rows where revision = ${rev} order by rank, candidate_id limit ${limit}`);
  res.json({ revision: rev, rows });
});

listen(app, "results");
