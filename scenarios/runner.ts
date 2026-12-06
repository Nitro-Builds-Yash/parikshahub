import { runScenarios } from "./run.js";
import { pool, redis } from "./lib.js";

// Usage: npm run scenario -- s01 s04 --seed 42 --n 3000      (or "all")
const args = process.argv.slice(2);
const flag = (k: string, d: string) => { const i = args.indexOf(`--${k}`); return i >= 0 ? args[i + 1] : d; };
const seed = Number(flag("seed", "42"));
const n = Number(flag("n", process.env.SCENARIO_N ?? "1500"));
const wanted = args.filter((a, i) => !a.startsWith("--") && !args[i - 1]?.startsWith("--"));

const { failed } = await runScenarios(wanted, seed, n, (line) => console.log(line));
await pool.end();
redis.disconnect();
process.exit(failed ? 1 : 0);
