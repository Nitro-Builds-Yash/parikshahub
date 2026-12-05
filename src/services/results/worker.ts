import { enableChaos, holdWhileDown } from "../../shared/chaos.js";
import { runMigrations } from "../../shared/db.js";
import { startRelay } from "../../shared/outbox.js";
import { subscribe } from "../../shared/consumer.js";
import { startClock } from "../../shared/clock.js";
import { log } from "../../shared/logger.js";
import { SCHEMA } from "./schema.js";
import { importSnapshot } from "./importer.js";
import { applyCardEvent } from "./cardchecks.js";
import { announceDue } from "./announce.js";
import { ensureBucket } from "../../shared/s3.js";

enableChaos();
await holdWhileDown();
await runMigrations(SCHEMA);
await ensureBucket();
await startClock();
startRelay(SCHEMA);

// Announce revisions at their publication minute (driven by the shared clock).
setInterval(() => announceDue().catch((e) => log.error({ err: e }, "announce failed")), 1000);

subscribe({
  schema: SCHEMA,
  group: "results",
  handlers: {
    "results.snapshot_ready": async (tx, e) => {
      const rev = await importSnapshot(tx, e.data);
      log.info({ revision: rev, publicationId: e.data.publicationId, publishAt: e.data.publishAt }, "result revision imported (visible from publishAt)");
    },
    "admit_card.issued": (tx, e) => applyCardEvent(tx, e),
    "admit_card.withdrawn": (tx, e) => applyCardEvent(tx, e),
  },
});
log.info("results worker started");
