import { pgSchema, text, uuid, integer, jsonb, timestamp, primaryKey, index } from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import { pool, type Tx } from "./db.js";
import { makeEnvelope, streamKey, type EventType, type EventData } from "./events.js";
import { redis } from "./redis.js";
import { log } from "./logger.js";

// Transactional outbox: a service writes its state change AND the event it
// announces in the same database transaction. A relay later copies outbox rows
// to the broker. If the service crashes between the two, the row is still
// there and gets published on restart, so state and events never disagree.
// The relay may publish a row twice (crash after XADD, before marking it);
// consumers dedupe on event id via the inbox table (consumer.ts).
export function outboxTables(schemaName: string) {
  const s = pgSchema(schemaName);
  const outbox = s.table(
    "outbox",
    {
      id: uuid("id").primaryKey(),
      type: text("type").notNull(),
      version: integer("version").notNull(),
      envelope: jsonb("envelope").notNull(),
      createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
      publishedAt: timestamp("published_at", { withTimezone: true }),
    },
    (t) => [index(`${schemaName}_outbox_unpublished`).on(t.createdAt).where(sql`published_at is null`)],
  );
  const inbox = s.table(
    "inbox",
    {
      eventId: uuid("event_id").notNull(),
      consumer: text("consumer").notNull(),
      processedAt: timestamp("processed_at", { withTimezone: true }).notNull().defaultNow(),
    },
    (t) => [primaryKey({ columns: [t.eventId, t.consumer] })],
  );
  return { s, outbox, inbox };
}

export async function emit<T extends EventType>(tx: Tx, schemaName: string, type: T, data: EventData<T>) {
  const env = makeEnvelope(type, data);
  await tx.execute(
    sql`insert into ${sql.identifier(schemaName)}.outbox (id, type, version, envelope) values (${env.id}, ${env.type}, ${env.version}, ${JSON.stringify(env)}::jsonb)`,
  );
  return env;
}

// Relay loop. Several replicas may run it; SKIP LOCKED gives each a disjoint batch.
export function startRelay(schemaName: string, intervalMs = 200) {
  let stopped = false;
  const tick = async () => {
    while (!stopped) {
      let n = 0;
      const client = await pool.connect();
      try {
        await client.query("begin");
        const { rows } = await client.query(
          `select id, type, envelope from ${schemaName}.outbox where published_at is null order by created_at limit 500 for update skip locked`,
        );
        n = rows.length;
        if (n) {
          const pipe = redis().pipeline();
          for (const r of rows) pipe.xadd(streamKey(r.type), "MAXLEN", "~", "2000000", "*", "e", JSON.stringify(r.envelope));
          const res = await pipe.exec();
          const failed = res?.find(([err]) => err);
          if (failed) throw failed[0];
          await client.query(`update ${schemaName}.outbox set published_at = now() where id = any($1)`, [rows.map((r) => r.id)]);
        }
        await client.query("commit");
      } catch (e) {
        await client.query("rollback").catch(() => {});
        log.error({ err: e }, "outbox relay error");
      } finally {
        client.release();
      }
      if (n < 500) await new Promise((r) => setTimeout(r, intervalMs));
    }
  };
  tick();
  return () => (stopped = true);
}
