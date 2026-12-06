// All-in-one demo mode for the free hosting tier (512 MB RAM, no S3, disk wiped
// on every wake). Every service and worker runs in ONE Node process on
// internal ports; object storage is an in-process S3 server; and because the
// disk is wiped, the demo world is rebuilt from a fixed seed on every boot.
// The real topology (one container per service/worker) is docker-compose.yml.
const set = (k: string, v: string) => (process.env[k] ??= v);
set("SERVICE_NAME", "allinone");
set("INTERNAL_HOST", "127.0.0.1");
set("PORT_REGISTRATION", "3001");
set("PORT_ALLOCATION", "3002");
set("PORT_SCORING", "3003");
set("PORT_RESULTS", "3004");
set("PORT_SIMULATORS", "4000");
set("PORT_NOTIFICATIONS", "3005");
set("DEPARTMENTS", "40");
set("NOTIFICATIONS_URL", "http://127.0.0.1:3005");
set("SMS_RECEIPT_TIMEOUT_MS", "15000");
set("REGISTRATION_URL", "http://127.0.0.1:3001");
set("ALLOCATION_URL", "http://127.0.0.1:3002");
set("SCORING_URL", "http://127.0.0.1:3003");
set("RESULTS_URL", "http://127.0.0.1:3004");
set("SIMULATORS_URL", "http://127.0.0.1:4000");
set("GATEWAY_URL", "http://127.0.0.1:4000/gateway");
set("S3_ENDPOINT", "http://127.0.0.1:9000");
set("S3_ACCESS_KEY", "S3RVER");
set("S3_SECRET_KEY", "S3RVER");
set("PG_POOL", "6");
set("CARD_CONCURRENCY", "2");
set("SCORING_CONCURRENCY", "2");

// @ts-ignore no types
const { default: S3rver } = await import("s3rver");
await new S3rver({ port: 9000, address: "127.0.0.1", silent: true, directory: "/tmp/s3", configureBuckets: [] }).run();

// Public edge first, on $PORT, on all interfaces.
await import("./web/server.js");
await import("./simulators/app.js");
await import("./services/registration/api.js");
await import("./services/allocation/api.js");
await import("./services/scoring/api.js");
await import("./services/results/api.js");
await import("./services/notifications/api.js");
await import("./services/registration/worker.js");
await import("./services/allocation/worker.js");
await import("./services/scoring/worker.js");
await import("./services/results/worker.js");
await import("./services/notifications/worker.js");

const { log } = await import("./shared/logger.js");
const { bootstrapDemo } = await import("./demo.js");
bootstrapDemo().catch((e) => log.error({ err: e }, "demo bootstrap failed"));
