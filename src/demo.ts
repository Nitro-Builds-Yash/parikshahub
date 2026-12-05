import { reset, baseline, uploadAllSheets, publishKeys, waitScored, waitFor, one, api, staff, U } from "../scenarios/lib.js";
import { redis } from "./shared/redis.js";
import { log } from "./shared/logger.js";

// Builds a small, fixed demo world: same seed => same applicants, same logins.
// Final key for shift 1 changes questions 10, 20, 30 and drops 40, so the
// "why did my marks change" explanation has something to show.
export async function bootstrapDemo(n = Number(process.env.DEMO_N ?? 150)) {
  await redis().set("demo:status", "building", "EX", 3600);
  log.info({ n }, "demo: building fresh demo world");
  await reset();
  await baseline(n, 42, { cards: true });
  await uploadAllSheets(42);
  const prov = await publishKeys("PROVISIONAL");
  await waitScored(prov);
  const fin = await publishKeys("FINAL", (shift, items) => {
    if (shift !== 1) return;
    for (const q of [10, 20, 30]) items[q - 1].accept = [({ A: "B", B: "C", C: "D", D: "A" } as any)[items[q - 1].accept[0]]];
    items[39].dropped = true;
  });
  await waitScored(fin);
  await api("POST", `${U.scoring}/admin/publications`, { publishAt: new Date(Date.now() + 2000).toISOString(), reason: "Final result (demo)" }, await staff("controller"));
  await waitFor("demo results imported", async () => (await one(`select count(*)::int n from results.revisions`)).n === 1, 300_000);
  const a = await one(`select id, dob::text from registration.applicants order by id limit 1`);
  await redis().set("demo:status", JSON.stringify({ ready: true, candidate: a }));
  log.info({ candidate: a }, "demo: ready");
}
