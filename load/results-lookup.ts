import autocannon from "autocannon";
import { reset, baseline, uploadAllSheets, publishKeys, waitScored, waitFor, one, q, api, staff, setClock, candidateToken, U, pool, redis } from "../scenarios/lib.js";

// Scaled-down result-day load test. Builds a published result for N candidates
// (or reuses one with --reuse), then hammers GET /results/:id with a mix of
// candidates at rising concurrency and reports where latency starts to climb.
const args = process.argv.slice(2);
const n = Number(args[args.indexOf("--n") + 1] || 3000);
const duration = Number(args[args.indexOf("--duration") + 1] || 15);
if (!args.includes("--reuse")) {
  await reset();
  await baseline(n, 42);
  await uploadAllSheets(42);
  const fin = await publishKeys("FINAL");
  await waitScored(fin);
  const publishAt = new Date(Date.now() + 5000).toISOString();
  await api("POST", `${U.scoring}/admin/publications`, { publishAt, reason: "Final result" }, await staff("controller"));
  await waitFor("revision imported", async () => (await one(`select count(*)::int n from results.revisions`)).n >= 1, 120_000);
  await setClock(publishAt);
}
const ids = (await q(`select candidate_id from results.result_rows order by random() limit 200`)).map((r: any) => r.candidate_id);
const toks = await Promise.all(ids.map(candidateToken));
const requests = ids.map((id: string, i: number) => ({ method: "GET" as const, path: `/results/${id}`, headers: { authorization: `Bearer ${toks[i]}` } }));

console.log(`load test: ${ids.length} distinct candidates, ${duration}s per step, target ${U.results}`);
console.log("connections  req/s   p50ms  p99ms  errors  non2xx");
for (const c of [10, 50, 100, 200, 400]) {
  const r = await autocannon({ url: U.results, connections: c, duration, requests });
  console.log(`${String(c).padStart(11)} ${String(Math.round(r.requests.average)).padStart(6)} ${String(r.latency.p50).padStart(7)} ${String(r.latency.p99).padStart(6)} ${String(r.errors).padStart(7)} ${String(r.non2xx).padStart(7)}`);
}

// Cold start, as in the first minutes of result day: every candidate looks up
// once with empty caches, so each request goes to Postgres for its row and its
// selection (the merit-order index keeps that to a few index entries).
for (const k of await redis.keys("res:*")) await redis.del(k);
for (const k of await redis.keys("sel:*")) await redis.del(k);
const all = (await q(`select candidate_id from results.result_rows where revision = (select max(revision) from results.revisions)`)).map((r: any) => r.candidate_id as string);
const allToks = await Promise.all(all.map(candidateToken));
let next = 0; // shared by every connection, so each candidate is asked for once
const cold = await autocannon({ url: U.results, connections: 100, amount: all.length,
  requests: [{ method: "GET" as const, setupRequest: (req: any) => { const i = next++ % all.length; return { ...req, path: `/results/${all[i]}`, headers: { authorization: `Bearer ${allToks[i]}` } }; } }] });
console.log(`cold pass: ${all.length} distinct candidates once each, 100 connections: ${Math.round(all.length / cold.duration)} req/s over ${cold.duration.toFixed(1)} s, p50 ${cold.latency.p50} ms, p99 ${cold.latency.p99} ms, errors ${cold.errors}, non2xx ${cold.non2xx}`);
await pool.end();
redis.disconnect();
