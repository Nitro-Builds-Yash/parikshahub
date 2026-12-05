import pg from "pg";
import { drizzle, type NodePgDatabase } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { sql } from "drizzle-orm";
import { config } from "./config.js";
import { log } from "./logger.js";

// Each service owns one Postgres schema (registration, allocation, scoring,
// results) and only ever touches its own. One Postgres server keeps the demo
// cheap; moving a schema to its own server is a connection-string change.
export const pool = new pg.Pool({ connectionString: config.databaseUrl, max: Number(process.env.PG_POOL ?? 10) });
export const db = drizzle(pool);
export type Db = NodePgDatabase;
export type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];
export type DbOrTx = Db | Tx;

export async function runMigrations(schema: string) {
  // Advisory lock so two replicas starting together don't race.
  const client = await pool.connect();
  try {
    await client.query("select pg_advisory_lock(hashtext($1))", [schema]);
    await migrate(drizzle(client), {
      migrationsFolder: `drizzle/${schema}`,
      migrationsSchema: "drizzle",
      migrationsTable: `migrations_${schema}`,
    });
    log.info({ schema }, "migrations applied");
  } finally {
    await client.query("select pg_advisory_unlock(hashtext($1))", [schema]);
    client.release();
  }
}

export { sql };

// drizzle's sql`` expands JS arrays into tuples; pass Postgres arrays explicitly.
export const textArray = (a: string[]) => sql`${"{" + a.map((x) => `"${x.replace(/["\\]/g, "\\$&")}"`).join(",") + "}"}::text[]`;
export const intArray = (a: number[]) => sql`${"{" + a.join(",") + "}"}::int[]`;
