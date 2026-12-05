import { enableChaos } from "../../shared/chaos.js";
import { runMigrations } from "../../shared/db.js";
import { startRelay } from "../../shared/outbox.js";
import { subscribe } from "../../shared/consumer.js";
import { startClock } from "../../shared/clock.js";
import { log } from "../../shared/logger.js";
import { SCHEMA } from "./schema.js";
import { importSnapshot } from "./importer.js";

enableChaos();
await runMigrations(SCHEMA);
await startClock();
startRelay(SCHEMA);

subscribe({
  schema: SCHEMA,
  group: "results",
  handlers: {
    "results.snapshot_ready": async (tx, e) => {
      const rev = await importSnapshot(tx, e.data);
      log.info({ revision: rev, publicationId: e.data.publicationId, publishAt: e.data.publishAt }, "result revision imported (visible from publishAt)");
    },
  },
});
log.info("results worker started");
