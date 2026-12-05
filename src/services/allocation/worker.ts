import { enableChaos, holdWhileDown } from "../../shared/chaos.js";
import { sql } from "drizzle-orm";
import { db, runMigrations, textArray } from "../../shared/db.js";
import { worker, queue, enqueue, PRIORITY } from "../../shared/queue.js";
import { startRelay } from "../../shared/outbox.js";
import { subscribe } from "../../shared/consumer.js";
import { startClock } from "../../shared/clock.js";
import { ensureBucket } from "../../shared/s3.js";
import { log } from "../../shared/logger.js";
import { SCHEMA } from "./schema.js";
import { executeRun, planCardRun } from "./runs.js";
import { generateCard } from "./cards.js";

enableChaos();
await holdWhileDown();
await runMigrations(SCHEMA);
await ensureBucket();
await startClock();
startRelay(SCHEMA);

subscribe({
  schema: SCHEMA,
  group: "allocation",
  handlers: {
    "applicant.ready": async (tx, e) => {
      const d = e.data;
      await tx.execute(sql`insert into allocation.candidates (id, name, dob, district_prefs, needs_ground_floor, needs_scribe, applied_at, photo_key, photo_version)
        values (${d.applicantId}, ${d.name}, ${d.dob}, ${textArray(d.districtPrefs)}, ${d.needsGroundFloor}, ${d.needsScribe}, ${d.appliedAt}, ${d.photoKey}, ${d.photoVersion})
        on conflict (id) do nothing`);
    },
    // Out-of-order safe: only a newer photo version wins.
    "applicant.photo_updated": async (tx, e) => {
      const d = e.data;
      const u = await tx.execute(sql`update allocation.candidates set photo_key = ${d.photoKey}, photo_version = ${d.photoVersion}, card_dirty = true
        where id = ${d.applicantId} and photo_version < ${d.photoVersion} returning id`);
      if (!u.rows.length) return;
      // Scenario 5: this one card jumps ahead of any bulk run.
      return () => enqueue("admit-cards", "single", { candidateId: d.applicantId }, { priority: PRIORITY.URGENT, jobId: `card:${d.applicantId}:p${d.photoVersion}` });
    },
  },
});

worker("allocation", async (job) => executeRun(job.data.runId), { concurrency: 1 });

const concurrency = Number(process.env.CARD_CONCURRENCY ?? 4);
await queue("admit-cards").upsertJobScheduler("dirty-sweep", { every: 10_000 }, { name: "sweep", opts: { priority: PRIORITY.URGENT } });
worker(
  "admit-cards",
  async (job) => {
    if (job.name === "plan") return planCardRun(job.data.allocRunId);
    if (job.name === "single") return generateCard(job.data.candidateId);
    if (job.name === "sweep") {
      // Safety net for lost fast-path jobs: any candidate whose card is stale.
      const { rows } = await db.execute(sql`select id, photo_version from allocation.candidates where card_dirty limit 1000`);
      for (const r of rows as any[]) await enqueue("admit-cards", "single", { candidateId: r.id }, { priority: PRIORITY.URGENT, jobId: `card:${r.id}:p${r.photo_version}` });
      return { queued: rows.length };
    }
    // batch: each card is idempotent, so a batch re-run after a crash only
    // fills in what is missing.
    let made = 0;
    for (const id of job.data.candidateIds as string[]) {
      const r = await generateCard(id);
      if ("version" in r) made++;
      await job.updateProgress(made);
    }
    return { made };
  },
  { concurrency },
);

log.info("allocation worker started");
