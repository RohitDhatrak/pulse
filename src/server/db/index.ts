// The Postgres connection: one `pg` pool per process (globalThis, so Next's separate bundles and dev reloads share
// it). Tests swap in an in-process PGlite database with setDb(). Migrations run at boot (instrumentation.ts).
import { readFileSync } from "node:fs";
import path from "node:path";
import type { PgDatabase, PgQueryResultHKT } from "drizzle-orm/pg-core";
import { DrizzleQueryError, sql, type SQL } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate as pgMigrate } from "drizzle-orm/node-postgres/migrator";
import pg from "pg";
import { getConfig } from "../config";
import * as schema from "./schema";

export type Schema = typeof schema;
/** Works for the node-postgres pool and for PGlite (tests), and for a transaction handle. */
export type Db = PgDatabase<PgQueryResultHKT, Schema>;

// count(*) and sums come back as int8 (string by default) and numeric (string): numbers fit every value Pulse stores.
pg.types.setTypeParser(20, (v) => Number(v));
pg.types.setTypeParser(1700, (v) => Number(v));

export const MIGRATIONS = path.join(process.cwd(), "drizzle");

const g = globalThis as typeof globalThis & { __pulseDb?: Db; __pulsePool?: pg.Pool };

/** A pool that survives dropped idle connections: it replaces them itself, but an unhandled `error` event would be an uncaught exception. */
export function createPool(connectionString: string) {
  // A wait with no end would freeze every page when the pool is used up; a failed request can be retried.
  const pool = new pg.Pool({ connectionString, max: 10, connectionTimeoutMillis: 30_000 });
  pool.on("error", (err) => console.error(`[db] idle connection lost: ${errorText(err)}`));
  return pool;
}

/**
 * An error's message with its cause's: drizzle's "Failed query: …" keeps what Postgres or the network said in `cause`.
 * Its own message lists the query's values (health data, tokens), so only the SQL is kept. Postgres quotes a value too in
 * a data exception (class 22): only the code is kept then.
 */
export function errorText(err: unknown): string {
  if (!(err instanceof Error)) return String(err);
  const { cause } = err;
  const message = err instanceof DrizzleQueryError ? `Failed query: ${err.query.slice(0, 300)}` : err.message;
  if (!(cause instanceof Error)) return message;
  const code = (cause as { code?: string }).code;
  return `${message}\ncause: ${[code, code?.startsWith("22") ? null : cause.message].filter(Boolean).join(" ")}`;
}

/** The first error code along the cause chain: drizzle wraps the driver's error. */
function codeOf(err: unknown): string | undefined {
  for (let e = err; e instanceof Error; e = e.cause) if ("code" in e && typeof e.code === "string") return e.code;
}

/** The app database: a pool on DATABASE_URL, created on first use. */
export function getDb(): Db {
  if (g.__pulseDb) return g.__pulseDb;
  const pool = (g.__pulsePool ??= createPool(getConfig().databaseUrl));
  return (g.__pulseDb = drizzle(pool, { schema }) as unknown as Db);
}

/** Replaces the app database (tests: a PGlite instance). */
export function setDb(db: Db | undefined) {
  g.__pulseDb = db;
}

/** Applies pending migrations, retrying while Postgres starts (compose brings it up alongside the app). */
export async function migrateDb(db = getDb(), { retries = 30, waitMs = 2000 } = {}) {
  for (let i = 0; ; i++) {
    try {
      await pgMigrate(db as never, { migrationsFolder: MIGRATIONS });
      break;
    } catch (err) {
      const code = codeOf(err);
      const notUp = code === "ECONNREFUSED" || code === "57P03" || code === "ENOTFOUND" || code === "EAI_AGAIN";
      if (!notUp || i >= retries) throw err;
      await new Promise((r) => setTimeout(r, waitMs));
    }
  }
  await checkMigrations(db);
}

/**
 * Throws when a migration in drizzle/ was never applied. The migrator runs only those dated after the last one applied,
 * so one merged in from another branch with an older date is skipped without a word.
 */
export async function checkMigrations(db: Db, entries: { tag: string; when: number }[] = JSON.parse(readFileSync(path.join(MIGRATIONS, "meta/_journal.json"), "utf8")).entries) {
  const applied = new Set((await rows<{ at: number }>(db, sql`select created_at at from drizzle.__drizzle_migrations`)).map((r) => Number(r.at)));
  const skipped = entries.filter((e) => !applied.has(e.when)).map((e) => e.tag);
  if (skipped.length)
    throw new Error(
      `Database migrations were skipped: ${skipped.join(", ")}. They are dated before the last one applied, so they never ran. ` +
        "Take them out of drizzle/ and run `pnpm db:generate` to make one new migration with the same changes.",
    );
}

/** Rows of a raw query, the same on node-postgres and PGlite. Use `sql` with parameters, never string-built SQL. */
export async function rows<T>(db: Db, query: SQL): Promise<T[]> {
  const r = (await db.execute(query)) as unknown as { rows: T[] };
  return r.rows;
}

/** The first row of a raw query, or undefined. */
export async function row<T>(db: Db, query: SQL): Promise<T | undefined> {
  return (await rows<T>(db, query))[0];
}

export { sql };
