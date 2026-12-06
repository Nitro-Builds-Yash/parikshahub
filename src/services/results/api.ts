import { sql } from "drizzle-orm";
import { createApp, listen, HttpError } from "../../shared/http.js";
import { db, runMigrations } from "../../shared/db.js";
import { auth, sameCandidate } from "../../shared/auth.js";
import { startClock, now } from "../../shared/clock.js";
import { redis } from "../../shared/redis.js";
import { SCHEMA } from "./schema.js";
import { departmentFor, postsFor } from "./announce.js";
import { config } from "../../shared/config.js";
import { hmac } from "../../shared/crypto.js";
import { parseCardToken, cardToken } from "../../shared/tokens.js";
import { shiftLabel } from "../../shared/schedule.js";
import { getObject } from "../../shared/s3.js";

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
// A lookup needs a row and a selection per visible revision; they are fetched
// from Redis in one MGET (one round trip) and passed in as `pre`.
type Pre = Map<string, string | null>;
async function prefetch(revs: number[], candidateId: string): Promise<Pre> {
  const keys = revs.flatMap((r) => [`res:${r}:${candidateId}`, `sel:${r}:${candidateId}`]);
  const vals = keys.length ? await redis().mget(...keys) : [];
  return new Map(keys.map((k, i) => [k, vals[i]]));
}
async function rowFor(revision: number, candidateId: string, pre?: Pre) {
  const k = `res:${revision}:${candidateId}`;
  const c = pre?.has(k) ? pre.get(k) : await redis().get(k);
  if (c) return c === "-" ? null : JSON.parse(c);
  const r = (await db.execute(sql`select data from results.result_rows where revision = ${revision} and candidate_id = ${candidateId}`)).rows[0] as any;
  await redis().set(k, r ? JSON.stringify(r.data) : "-", "EX", 3600);
  return r?.data ?? null;
}

// Selection in a revision: the first `posts` candidates in merit order, dealt to
// departments round-robin (D18). Same rule as the announcement, so the candidate,
// the department notice and the QR check always agree.
async function selectionFor(rev: { revision: number; rows: number }, candidateId: string, rank: number, pre?: Pre) {
  const k = `sel:${rev.revision}:${candidateId}`;
  const c = pre?.has(k) ? pre.get(k) : await redis().get(k);
  if (c) return c === "-" ? null : c;
  // Merit position = how many rows come before this one. Only the first `posts`
  // positions can be selected, so the count stops there: at most `posts` index
  // entries (result_rows_merit), never a scan of the whole revision.
  const posts = postsFor(rev.rows);
  const pos = Number(((await db.execute(sql`select count(*)::int n from (select 1 from results.result_rows where revision = ${rev.revision}
    and (rank, candidate_id) < (${rank}, ${candidateId}) limit ${posts}) ahead`)).rows[0] as any).n);
  const dept = pos < posts ? departmentFor(pos + 1) : null;
  await redis().set(k, dept ?? "-", "EX", 3600);
  return dept;
}
const selectionToken = (candidateId: string, revision: number, dept: string) =>
  `${candidateId}.${revision}.${dept}.${hmac(config.qrSecret, `sel.${candidateId}.${revision}.${dept}`).slice(0, 16)}`;

const diff = (a: string, b: string) => [...b].flatMap((ch, i) => (a[i] !== ch ? [{ q: i + 1, before: a[i], after: ch }] : []));

app.get("/results/:candidateId", auth("candidate", "controller"), async (req, res) => {
  const id = String(req.params.candidateId);
  if (!sameCandidate(req, id)) throw new HttpError(403, "forbidden");
  const vis = await visible();
  if (!vis.length) {
    const next = (await revisions())[0];
    return res.status(404).json({ status: "NOT_PUBLISHED", message: "Results have not been published yet.", announcedFor: next?.publish_at ?? null });
  }
  const pre = await prefetch(vis.map((r) => r.revision), id);
  const history = [];
  let prev: any = null;
  for (const r of vis) {
    const row = await rowFor(r.revision, id, pre);
    if (!row) continue;
    history.push({
      revision: r.revision, publishedAt: r.publish_at, reason: r.reason, rank: row.rank, normalised: row.normalised,
      changedFromPreviousRevision: prev ? { rank: [prev.rank, row.rank], normalised: [prev.normalised, row.normalised] } : null,
    });
    prev = row;
  }
  if (!prev) throw new HttpError(404, "no result for this candidate");
  const cur = prev;
  // Selection across revisions (invariant 8: a withdrawn selection shows as such).
  const selHistory: { revision: number; department: string | null }[] = [];
  for (const h of history) selHistory.push({ revision: h.revision, department: await selectionFor(vis.find((v) => v.revision === h.revision)!, id, h.rank, pre) });
  const nowSel = selHistory.at(-1)!.department;
  const everSel = selHistory.filter((x) => x.department);
  const selection = nowSel
    ? { status: "SELECTED", department: nowSel, revision: history.at(-1)!.revision, token: selectionToken(id, history.at(-1)!.revision, nowSel), history: selHistory }
    : everSel.length
      ? { status: "WITHDRAWN", department: everSel.at(-1)!.department, revision: history.at(-1)!.revision, reason: history.at(-1)!.reason, token: null, history: selHistory }
      : { status: "NOT_SELECTED", department: null, revision: history.at(-1)!.revision, token: null, history: selHistory };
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
    selection,
    // The candidate's own per-question outcomes (C correct, W wrong, B blank, D dropped, M multiple marks).
    answers: { detail: cur.detail, provisionalDetail: cur.prevDetail ?? null },
  });
});

// Public check of an admit card's QR code, served from this service's own read
// model (built from admit_card events), so it keeps working when the allocation
// service is down. Same answer shape as allocation's /verify.
app.get("/cards/verify/:token", async (req, res) => {
  const t = parseCardToken(String(req.params.token));
  if (!t) return res.status(400).json({ valid: false, reason: "malformed or forged code" });
  const c = (await db.execute(sql`select * from results.card_checks where candidate_id = ${t.candidateId} and version = ${t.version}`)).rows[0] as any;
  if (!c) return res.status(404).json({ valid: false, reason: "unknown card" });
  res.json({ valid: c.status === "VALID", status: c.status, reason: c.reason, candidateId: t.candidateId, name: c.masked_name, centreId: c.centre_id, shift: c.shift, seatNo: c.seat_no, version: c.version });
});

// "Where is my admit card", answered from the same read model, so a candidate
// still gets their current card (and its PDF, straight from object storage)
// while the allocation service is down. The web app falls back to these.
app.get("/cards/status/:candidateId", auth("candidate", "controller"), async (req, res) => {
  const id = String(req.params.candidateId);
  if (!sameCandidate(req, id)) throw new HttpError(403, "forbidden");
  const c = (await db.execute(sql`select * from results.card_checks where candidate_id = ${id} order by version desc limit 1`)).rows[0] as any;
  if (!c) return res.json({ status: "UNKNOWN", source: "results read model", message: "No admit card has been issued for you yet." });
  if (c.status !== "VALID") return res.json({ status: "INVALID", version: c.version, reason: c.reason, source: "results read model" });
  res.json({ status: "READY", version: c.version, seat: { centre_id: c.centre_id, centre_name: c.centre_id, district: "", shift: c.shift, seat_no: c.seat_no, when: shiftLabel(c.shift) },
    verifyToken: cardToken(id, c.version), source: "results read model" });
});
app.get("/cards/pdf/:candidateId", auth("candidate", "controller"), async (req, res) => {
  const id = String(req.params.candidateId);
  if (!sameCandidate(req, id)) throw new HttpError(403, "forbidden");
  const c = (await db.execute(sql`select version from results.card_checks where candidate_id = ${id} and status = 'VALID' order by version desc limit 1`)).rows[0] as any;
  if (!c) throw new HttpError(404, "no valid admit card");
  res.type("application/pdf").send(await getObject(`admit-cards/${id}/v${c.version}.pdf`));
});

// Public check of a selection letter's QR code. Valid only while the selection
// still stands in the latest published revision; a withdrawn or moved selection
// shows as not valid, with the revision that changed it.
app.get("/selection/verify/:token", async (req, res) => {
  const token = String(req.params.token);
  const [candidateId, r, dept] = token.split(".");
  const revision = Number(r);
  if (!candidateId || !revision || !dept || selectionToken(candidateId, revision, dept) !== token) return res.json({ valid: false, reason: "not issued by the board" });
  const vis = await visible();
  const latest = vis.at(-1);
  if (!latest || revision > latest.revision) return res.json({ valid: false, reason: "not issued by the board" });
  const row = await rowFor(latest.revision, candidateId);
  const now_ = row ? await selectionFor(latest, candidateId, row.rank) : null;
  const valid = now_ === dept;
  res.json({
    valid, candidateId, department: dept, issuedInRevision: revision, checkedAgainstRevision: latest.revision,
    reason: valid ? null : now_ ? `moved to ${now_} in revision ${latest.revision} (${latest.reason})` : `withdrawn in revision ${latest.revision} (${latest.reason})`,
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
