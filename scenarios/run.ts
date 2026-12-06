import { scenarios } from "./scenarios.js";
import { checkInvariants } from "./invariants.js";
import { reset, settle } from "./lib.js";

// Runs scenarios end to end against the running system: reset, inject faults,
// settle, then check every invariant. Used by the CLI (runner.ts) and by the
// on-demand endpoint on the live deployment.
export async function runScenarios(ids: string[], seed: number, n: number, out: (line: string) => void) {
  const list = ids.includes("all") || !ids.length ? scenarios : scenarios.filter((s) => ids.includes(s.id));
  let failed = 0;
  const summary: string[] = [];
  for (const s of list) {
    const t0 = Date.now();
    out(`\n=== ${s.id}: ${s.title}  (seed ${seed}, n ${n})`);
    try {
      await reset();
      const detail = await s.run({ seed, n, log: (...a: unknown[]) => out("    " + a.map((x) => (x && typeof x === "object" ? JSON.stringify(x) : String(x))).join(" ")) });
      await settle();
      const inv = await checkInvariants();
      for (const c of inv) out(`   ${c.ok ? "ok  " : "FAIL"} ${c.id}: ${c.detail}`);
      const bad = inv.filter((c) => !c.ok);
      if (bad.length) throw new Error(`invariants violated: ${bad.map((b) => b.id).join(", ")}`);
      summary.push(`PASS ${s.id} (${((Date.now() - t0) / 1000).toFixed(0)}s) ${detail}`);
    } catch (e: any) {
      failed++;
      summary.push(`FAIL ${s.id}: ${e.message}`);
    }
  }
  out("\n" + summary.join("\n"));
  return { failed, summary };
}

export const catalogue = () => scenarios.map((s) => ({ id: s.id, title: s.title }));
