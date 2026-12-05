import os from "node:os";
import { sql } from "drizzle-orm";
import { db, type Tx } from "./db.js";
import { redis, newRedis } from "./redis.js";
import { log } from "./logger.js";
import { streamKey, upcast, latestVersion, readDecision, type Envelope, type EventType } from "./events.js";
import { withTrace } from "./trace.js";

// A handler runs inside the consumer's DB transaction. It may return an
// "after commit" function, used to enqueue jobs only once the state is durable.
export type Handler = (tx: Tx, env: Envelope<any>) => Promise<void | (() => Promise<unknown>)>;

// Idempotent consumer on Redis Streams consumer groups.
// - Each service has one group per stream; replicas share the group's work.
// - A message is processed inside a DB transaction that first inserts
//   (event_id, consumer) into the inbox. A duplicate delivery hits the
//   primary key and is skipped, so handlers run at most once per event.
// - XACK only after commit. If the process dies, the message stays pending and
//   another replica reclaims it with XAUTOCLAIM after 30 s.
// - After MAX_DELIVERIES failures the message goes to the dead-letter stream
//   and an alert is logged; it no longer blocks anything behind it.
const MAX_DELIVERIES = 5;

export function subscribe(opts: {
  schema: string;
  group: string;
  handlers: Partial<Record<EventType, Handler>>;
  known?: Partial<Record<EventType, number>>; // pretend to be an older build (scenario 17)
  consumerName?: string;
}) {
  const types = Object.keys(opts.handlers) as EventType[];
  const keys = types.map(streamKey);
  const consumerName = opts.consumerName ?? `${os.hostname()}-${process.pid}`;
  const conn = newRedis(); // blocking reads need their own connection
  let stopped = false;

  const handle = async (stream: string, id: string, fields: string[], deliveries = 1) => {
    const raw = JSON.parse(fields[1]) as Envelope;
    const type = raw.type as EventType;
    try {
      const known = opts.known?.[type] ?? Number(process.env[`EVENT_MAX_VERSION_${type.replace(/\W/g, "_").toUpperCase()}`] ?? latestVersion(type));
      const decision = readDecision(raw, known);
      if (decision === "wait") {
        // A newer, breaking shape. Leave it pending (not acked) so an upgraded
        // replica of this service, running side by side, takes it.
        log.warn({ type, version: raw.version, known }, "event version newer than this consumer understands; leaving for an upgraded replica");
        return;
      }
      const env = decision === "upcast" ? upcast(raw) : raw;
      await withTrace(env.traceId, async () => {
        const after = await db.transaction(async (tx) => {
          const ins = await tx.execute(
            sql`insert into ${sql.identifier(opts.schema)}.inbox (event_id, consumer) values (${env.id}, ${opts.group}) on conflict do nothing returning event_id`,
          );
          if (ins.rows.length === 0) return; // duplicate delivery
          return opts.handlers[type]!(tx, env);
        });
        if (after) await after().catch((e) => log.warn({ err: e }, "after-commit hook failed (sweeper will catch up)"));
      });
      await redis().xack(stream, opts.group, id);
    } catch (err) {
      log.error({ err, type, id, deliveries }, "event handler failed");
      if (deliveries >= MAX_DELIVERIES) {
        await redis().xadd("dlq:events", "*", "group", opts.group, "stream", stream, "e", fields[1], "error", String(err));
        await redis().xack(stream, opts.group, id);
        log.error({ type, id }, "ALERT event moved to dead-letter stream");
      }
    }
  };

  const loop = async () => {
    for (const k of keys) {
      try {
        // '0' = a new group starts from the beginning of the stream, so a
        // service deployed late still sees history.
        await redis().xgroup("CREATE", k, opts.group, "0", "MKSTREAM");
      } catch (e: any) {
        if (!String(e?.message).includes("BUSYGROUP")) throw e;
      }
    }
    while (!stopped) {
      try {
        const res = (await conn.xreadgroup(
          "GROUP", opts.group, consumerName, "COUNT", 100, "BLOCK", 2000, "STREAMS", ...keys, ...keys.map(() => ">"),
        )) as [string, [string, string[]][]][] | null;
        if (!res) continue;
        for (const [stream, msgs] of res) for (const [id, fields] of msgs) await handle(stream, id, fields);
      } catch (e) {
        if (!stopped) log.error({ err: e }, "consumer loop error");
        await new Promise((r) => setTimeout(r, 1000));
      }
    }
  };

  // Reclaim messages left pending by dead consumers (or failed handlers).
  const reclaim = async () => {
    for (const k of keys) {
      try {
        const [, msgs] = (await redis().xautoclaim(k, opts.group, consumerName, 30000, "0", "COUNT", 100)) as [string, [string, string[]][]];
        for (const [id, fields] of msgs) {
          if (!fields) continue;
          const pend = (await redis().xpending(k, opts.group, "IDLE", 0, id, id, 1)) as any[];
          const deliveries = pend?.[0]?.[3] ?? 1;
          await handle(k, id, fields, deliveries);
        }
      } catch (e) {
        log.error({ err: e }, "reclaim error");
      }
    }
  };
  const t = setInterval(reclaim, 10000);
  loop();
  return () => {
    stopped = true;
    clearInterval(t);
    conn.disconnect();
  };
}
