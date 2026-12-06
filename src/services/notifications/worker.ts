import { enableChaos, holdWhileDown } from "../../shared/chaos.js";
import { sql } from "drizzle-orm";
import { runMigrations } from "../../shared/db.js";
import { worker, queue, enqueue } from "../../shared/queue.js";
import { Worker } from "bullmq";
import { startRelay } from "../../shared/outbox.js";
import { subscribe } from "../../shared/consumer.js";
import { startClock } from "../../shared/clock.js";
import { ensureBucket } from "../../shared/s3.js";
import { log } from "../../shared/logger.js";
import { SCHEMA } from "./schema.js";
import { sendOne, fallbackSweep, planRevision, deptSweep, createNotifications, SMS_PER_SECOND } from "./send.js";

enableChaos();
await holdWhileDown();
await runMigrations(SCHEMA);
await ensureBucket();
await startClock();
startRelay(SCHEMA);

subscribe({
  schema: SCHEMA,
  group: "notifications",
  handlers: {
    "applicant.ready": async (tx, e) => {
      await tx.execute(sql`insert into notifications.recipients (candidate_id, phone, email) values (${e.data.applicantId}, ${e.data.phone}, ${e.data.email})
        on conflict (candidate_id) do update set phone = coalesce(excluded.phone, notifications.recipients.phone), email = coalesce(excluded.email, notifications.recipients.email)`);
    },
    // Fan-out happens in a job after commit, so a crash mid-way just re-runs it.
    "results.revision_published": async (_tx, e) => () => enqueue("notify-plan", "revision", e.data, { jobId: `revision:${e.data.revision}:${e.data.sha256.slice(0, 12)}` }),
    // A reissued admit card (photo change, centre move) is notified once.
    "admit_card.issued": async (_tx, e) => {
      if (e.data.version < 2) return;
      return () => createNotifications([{ candidateId: e.data.candidateId, kind: "ADMIT_CARD", ref: String(e.data.version),
        text: `Your admit card was reissued (version ${e.data.version}): centre ${e.data.centreId}, shift ${e.data.shift}. Older cards are no longer valid.` }]);
    },
  },
});

worker("notify-plan", async (job) => planRevision(job.data), { concurrency: 1 });

// SMS vendor accepts 100 messages a second. The limiter holds jobs in Redis
// instead of flooding the vendor (back-pressure); nothing is lost while waiting.
const sms = worker("notify-sms", async (job) => {
  try {
    return await sendOne(job.data.notificationId, "SMS");
  } catch (e: any) {
    // The vendor said "too many": pause this queue for a second and put the job
    // back WITHOUT using up one of its attempts.
    if (e?.vendorBusy) { await sms.rateLimit(1000); throw Worker.RateLimitError(); }
    throw e;
  }
}, {
  concurrency: 20,
  limiter: { max: SMS_PER_SECOND, duration: 1000 }, // the same figure the result-day SMS budget uses
});
worker("notify-whatsapp", async (job) => sendOne(job.data.notificationId, "WHATSAPP"), { concurrency: 20 });

await queue("notify-sweep").upsertJobScheduler("fallback", { every: 5_000 }, { name: "fallback" });
await queue("notify-sweep").upsertJobScheduler("departments", { every: 3_000 }, { name: "departments" });
worker("notify-sweep", async (job) => (job.name === "fallback" ? fallbackSweep() : deptSweep()), { concurrency: 1 });

log.info("notifications worker started");
