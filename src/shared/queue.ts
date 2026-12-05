import { Queue, Worker, type Job, type Processor, type WorkerOptions } from "bullmq";
import { newRedis } from "./redis.js";
import { log } from "./logger.js";
import { currentTraceId, withTrace } from "./trace.js";

// Work queues (BullMQ on Redis). Why BullMQ: priorities (urgent admit card
// reissue jumps the bulk run), retries with exponential back-off, stalled-job
// recovery (a killed worker's job is picked up again), a rate limiter (SMS
// vendor 100/s), and it reuses the Redis we already need.
//
// Every job must be idempotent: it can run more than once after a crash.
export const PRIORITY = { URGENT: 1, NORMAL: 5, BULK: 10 } as const;

const queues = new Map<string, Queue>();
export function queue(name: string) {
  let q = queues.get(name);
  if (!q) {
    q = new Queue(name, {
      connection: newRedis(),
      defaultJobOptions: {
        attempts: 5,
        backoff: { type: "exponential", delay: 1000 },
        removeOnComplete: { count: 1000 },
        removeOnFail: { count: 5000 },
      },
    });
    queues.set(name, q);
  }
  return q;
}

export async function enqueue(name: string, jobName: string, data: Record<string, unknown>, opts: { jobId?: string; priority?: number; delay?: number } = {}) {
  // BullMQ forbids ':' in custom ids.
  const jobId = opts.jobId?.replaceAll(":", "_");
  return queue(name).add(jobName, { ...data, _trace: currentTraceId() }, { ...opts, jobId });
}

// Dead-letter: a job that exhausted its attempts is copied to the "dead-letter"
// queue with its error, and an alert is logged. Nothing behind it waits.
export function worker(name: string, fn: Processor, opts: Partial<WorkerOptions> = {}) {
  const w = new Worker(name, (job: Job) => withTrace(job.data?._trace, () => fn(job)), {
    connection: newRedis(),
    concurrency: 4,
    // A worker that dies stops renewing its lock; after lockDuration the job
    // is considered stalled and handed to another worker.
    lockDuration: 30000,
    stalledInterval: 15000,
    maxStalledCount: 3,
    ...opts,
  });
  w.on("failed", async (job, err) => {
    if (!job) return;
    log.warn({ queue: name, job: job.name, id: job.id, attempt: job.attemptsMade, err: err.message }, "job failed");
    if (job.attemptsMade >= (job.opts.attempts ?? 1)) {
      await queue("dead-letter").add("dead", { queue: name, job: job.name, jobId: job.id, data: job.data, error: err.message });
      log.error({ queue: name, id: job.id }, "ALERT job moved to dead-letter queue");
    }
  });
  w.on("error", (err) => log.error({ err, queue: name }, "worker error"));
  return w;
}
