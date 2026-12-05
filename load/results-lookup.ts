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
await pool.end();
redis.disconnect();
