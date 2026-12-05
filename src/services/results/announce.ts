import { sql } from "drizzle-orm";
import { db } from "../../shared/db.js";
import { now } from "../../shared/clock.js";
import { emit } from "../../shared/outbox.js";
import { putObject } from "../../shared/s3.js";
import { sha256 } from "../../shared/crypto.js";
import { log } from "../../shared/logger.js";
import { SCHEMA } from "./schema.js";

// Posts and departments. The board fills ~3,200 posts across ~40 departments;
// demo data is far smaller, so by default the number of posts scales with the
// candidate count. Decision D18 (solution.md): candidates are matched to
// departments in merit order, round-robin, standing in for real post preferences.
const DEPARTMENTS = Number(process.env.DEPARTMENTS ?? 40);
export const postsFor = (rows: number) => Number(process.env.POSTS ?? Math.max(20, Math.ceil(rows * 0.0036)));
export const departmentFor = (rank: number) => `DEPT-${String(((rank - 1) % DEPARTMENTS) + 1).padStart(2, "0")}`;

async function selection(revision: number) {
  const r = (await db.execute(sql`select rows from results.revisions where revision = ${revision}`)).rows[0] as any;
  const posts = postsFor(r.rows);
  const { rows } = await db.execute(sql`select candidate_id, rank from results.result_rows where revision = ${revision} order by rank, candidate_id limit ${posts}`);
  const byDept = new Map<string, string[]>();
  (rows as any[]).forEach((x, i) => {
    const d = departmentFor(i + 1);
    byDept.set(d, [...(byDept.get(d) ?? []), x.candidate_id]);
  });
  return byDept;
}

// Runs every second. At the publication minute (by the shared clock) it
// announces each due revision exactly once: who must be told (all candidates
// for the first revision; only candidates whose rank or marks changed for a
// correction) and every department whose selection list changed.
export async function announceDue() {
  const due = (await db.execute(sql`select * from results.revisions where announced_at is null and publish_at <= ${now().toISOString()} order by revision limit 1`)).rows[0] as any;
  if (!due) return null;
  const prev = (await db.execute(sql`select revision from results.revisions where revision < ${due.revision} and announced_at is not null order by revision desc limit 1`)).rows[0] as any;

  const { rows: changed } = prev
    ? await db.execute(sql`select n.candidate_id, n.rank, (n.data->>'normalised')::numeric as normalised, p.rank as prev_rank, (p.data->>'normalised')::numeric as prev_normalised
        from results.result_rows n left join results.result_rows p on p.revision = ${prev.revision} and p.candidate_id = n.candidate_id
        where n.revision = ${due.revision} and (p.candidate_id is null or p.rank <> n.rank or p.data->>'normalised' <> n.data->>'normalised')`)
    : await db.execute(sql`select candidate_id, rank, (data->>'normalised')::numeric as normalised from results.result_rows where revision = ${due.revision}`);

  const cur = await selection(due.revision);
  const old = prev ? await selection(prev.revision) : new Map<string, string[]>();
  const departments: Record<string, { selected: string[]; added: string[]; removed: string[] }> = {};
  for (const d of new Set([...cur.keys(), ...old.keys()])) {
    const a = cur.get(d) ?? [], b = old.get(d) ?? [];
    const added = a.filter((x) => !b.includes(x)), removed = b.filter((x) => !a.includes(x));
    if (!prev || added.length || removed.length) departments[d] = { selected: a, added, removed };
  }

  const body = Buffer.from(JSON.stringify({ revision: due.revision, reason: due.reason, candidates: changed, departments }));
  const digest = sha256(body);
  const key = `notify/revision-${due.revision}-${digest.slice(0, 12)}.json`;
  await putObject(key, body, "application/json");
  await db.transaction(async (tx) => {
    const u = await tx.execute(sql`update results.revisions set announced_at = now() where revision = ${due.revision} and announced_at is null returning revision`);
    if (!u.rows.length) return;
    await emit(tx, SCHEMA, "results.revision_published", {
      revision: due.revision, reason: due.reason, publishAt: new Date(due.publish_at).toISOString(),
      notifyKey: key, sha256: digest, candidates: changed.length, departments: Object.keys(departments).length,
    });
  });
  log.info({ revision: due.revision, candidates: changed.length, departments: Object.keys(departments).length }, "revision announced");
  return due.revision;
}
