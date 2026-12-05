import { enableChaos, holdWhileDown } from "../../shared/chaos.js";
import { sql } from "drizzle-orm";
import { runMigrations } from "../../shared/db.js";
import { worker } from "../../shared/queue.js";
import { startRelay } from "../../shared/outbox.js";
import { subscribe } from "../../shared/consumer.js";
import { startClock } from "../../shared/clock.js";
import { ensureBucket } from "../../shared/s3.js";
import { log } from "../../shared/logger.js";
import { SCHEMA } from "./schema.js";
import { readOne, scoreSerials, planRescore, publish, decideObjections } from "./pipeline.js";

enableChaos();
await holdWhileDown();
await runMigrations(SCHEMA);
await ensureBucket();
await startClock();
startRelay(SCHEMA);

subscribe({
  schema: SCHEMA,
  group: "scoring",
  handlers: {
    "applicant.ready": async (tx, e) => {
      await tx.execute(sql`insert into scoring.candidates (id, dob) values (${e.data.applicantId}, ${e.data.dob}) on conflict do nothing`);
    },
    // A paid objection. Filed late (final key already out)? Decided at once.
    "payment.confirmed": async (tx, e) => {
      const m = /^OBJECTION:(\d):(\d+)$/.exec(e.data.purpose);
      if (!m) return;
      await tx.execute(sql`insert into scoring.objections (order_id, applicant_id, shift, question) values (${e.data.orderId}, ${e.data.applicantId}, ${Number(m[1])}, ${Number(m[2])}) on conflict do nothing`);
      await decideObjections(tx, Number(m[1]));
    },
  },
});

// All jobs are idempotent: a crashed worker's batch is re-run by another and
// only does the part that is missing (scenario 11).
worker(
  "scoring",
  async (job) => {
    switch (job.name) {
      case "read": return readOne(job.data.serial);
      case "score": return scoreSerials(job.data.serials, job.data.shift, job.data.keyId);
      case "rescore-plan": return planRescore(job.data.keyId);
      case "publish": return publish(job.data.publishAt, job.data.reason, job.data.normalisation ?? {});
      default: throw new Error(`unknown job ${job.name}`);
    }
  },
  { concurrency: Number(process.env.SCORING_CONCURRENCY ?? 8) },
);

log.info("scoring worker started");
