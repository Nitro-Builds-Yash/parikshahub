import { scenarios } from "./scenarios.js";
import { checkInvariants } from "./invariants.js";
import { reset, settle, pool, redis } from "./lib.js";

// Usage: npm run scenario -- s01 s04 --seed 42 --n 3000      (or "all")
const args = process.argv.slice(2);
const flag = (k: string, d: string) => { const i = args.indexOf(`--${k}`); return i >= 0 ? args[i + 1] : d; };
const seed = Number(flag("seed", "42"));
const n = Number(flag("n", process.env.SCENARIO_N ?? "1500"));
const wanted = args.filter((a, i) => !a.startsWith("--") && !args[i - 1]?.startsWith("--"));
const list = wanted.includes("all") || !wanted.length ? scenarios : scenarios.filter((s) => wanted.includes(s.id));

let failed = 0;
const summary: string[] = [];
for (const s of list) {
  const t0 = Date.now();
  console.log(`\n=== ${s.id}: ${s.title}  (seed ${seed}, n ${n})`);
  try {
    await reset();
    const detail = await s.run({ seed, n, log: (...a) => console.log("   ", ...a) });
    await settle();
    const inv = await checkInvariants();
    for (const c of inv) console.log(`   ${c.ok ? "ok  " : "FAIL"} ${c.id}: ${c.detail}`);
    const bad = inv.filter((c) => !c.ok);
    if (bad.length) throw new Error(`invariants violated: ${bad.map((b) => b.id).join(", ")}`);
    summary.push(`PASS ${s.id} (${((Date.now() - t0) / 1000).toFixed(0)}s) ${detail}`);
  } catch (e: any) {
    failed++;
    summary.push(`FAIL ${s.id}: ${e.message}`);
  }
}
console.log("\n" + summary.join("\n"));
await pool.end();
redis.disconnect();
process.exit(failed ? 1 : 0);
