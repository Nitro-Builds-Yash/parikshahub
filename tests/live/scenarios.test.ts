import { describe, it, expect, afterAll } from "vitest";
import { scenarios } from "../../scenarios/scenarios.js";
import { checkInvariants } from "../../scenarios/invariants.js";
import { reset, settle, pool, redis } from "../../scenarios/lib.js";

// Every scenario as an automated test against the running system:
//   docker compose run --rm tests npm run test:live
const n = Number(process.env.SCENARIO_N ?? 1500);
describe("scenarios against the live system", () => {
  for (const s of scenarios) {
    it(`${s.id}: ${s.title}`, async () => {
      await reset();
      await s.run({ seed: 42, n, log: () => {} });
      await settle();
      const bad = (await checkInvariants()).filter((c) => !c.ok);
      expect(bad, JSON.stringify(bad)).toEqual([]);
    }, 900_000);
  }
  afterAll(async () => { await pool.end(); redis.disconnect(); });
});
