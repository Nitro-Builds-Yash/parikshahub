import { sql } from "drizzle-orm";
import { createHash } from "node:crypto";
import { db } from "../../shared/db.js";
import { redis } from "../../shared/redis.js";
import { streamKey, upcast, type Envelope } from "../../shared/events.js";
import { importSnapshot } from "./importer.js";

// Scenario 18: the results read model (merit list) is rebuilt from the
// system's own history: the results.snapshot_ready events on the broker
// (backed by the scoring outbox, which is never deleted) and the immutable
// snapshot files they point to. Same input, same import => same merit list.
export async function meritHash() {
  const { rows } = await db.execute(sql`select revision, candidate_id, rank, data from results.result_rows order by revision, candidate_id`);
  const h = createHash("sha256");
  for (const r of rows as any[]) h.update(`${r.revision}|${r.candidate_id}|${r.rank}|${JSON.stringify(r.data)}\n`);
  return { rows: rows.length, hash: h.digest("hex") };
}

export async function rebuildFromHistory() {
  const entries = (await redis().xrange(streamKey("results.snapshot_ready"), "-", "+")) as [string, string[]][];
  const events = entries.map(([, f]) => upcast(JSON.parse(f[1]) as Envelope)).sort((a: any, b: any) => a.data.publicationId - b.data.publicationId);
  await db.transaction(async (tx) => {
    await tx.execute(sql`truncate results.result_rows, results.revisions restart identity`);
    for (const e of events) await importSnapshot(tx, e.data as any);
  });
  return { replayed: events.length, ...(await meritHash()) };
}

if (process.argv[1]?.endsWith("rebuild.ts")) {
  const before = await meritHash().catch(() => null);
  const after = await rebuildFromHistory();
  console.log(JSON.stringify({ before, after, identical: before?.hash === after.hash }, null, 2));
  process.exit(0);
}
