// The sync worker: every 15 minutes it walks the users with something to sync, one after another, so one person's
// backfill can't flood Google's per-project quota for everyone. Per user: pull, then recompute. A Postgres advisory
// lock per user keeps two processes (a second replica, a dev server beside a probe) off the same user.
import { asc, DrizzleQueryError, isNull } from "drizzle-orm";
import pg from "pg";
import { getConfig } from "./config";
import { errorText, type Db, getDb, row, sql } from "./db";
import { oauthTokens } from "./db/schema";
import { ensureDefaultTags } from "./journalTags";
import { recomputeIfNeeded } from "./pipeline";
import { notifyBrief, notifyLostAccess, notifyRecovery, notifySyncProblem } from "./push";
import { GoogleError } from "./sources/google/oauth";
import { googleSource, lostGrant } from "./sources/google/sync";
import { ensureDemoUser, seedSource } from "./sources/seed/generate";
import type { Source } from "./sources/types";

const INTERVAL_MS = 15 * 60_000;
const FRESH_MS = 5 * 60_000;
/** At most one live heart-rate pull per user this often, however many tabs poll. */
const LIVE_MS = 60_000;
/** The advisory lock's first key: "Pulse" in ASCII, so it can't collide with another app's locks on the database. */
const LOCK_KEY = 0x50756c73;

export type UserState = { running: boolean; lastRunAt: number | null; lastSuccessAt: number | null; lastError: string | null };

type WorkerDeps = {
  name: string;
  source: Source;
  recompute: (userId: number, changed: boolean) => Promise<void>;
  /** The users a scheduled cycle syncs, in order. */
  users: () => Promise<number[]>;
  /** Runs `fn` holding the user's lock; false (fn not run) when another process holds it. `queue: false` also gives up when too many runs are going. */
  lock?: (userId: number, fn: () => Promise<void>, o?: { queue?: boolean }) => Promise<boolean>;
  intervalMs?: number;
  log?: Pick<Console, "info" | "error">;
};

/**
 * A sync loop over users. A user's runs never overlap, a failed run never stops the loop, and a cycle runs its
 * users one at a time. requestSync() runs one user now, outside the cycle.
 */
export function createWorker({ name, source, recompute, users, lock = (_, fn) => fn().then(() => true), intervalMs = INTERVAL_MS, log = console }: WorkerDeps) {
  let started = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  /** `liveAt`: the last live heart-rate pull's start; `live`: that pull while it runs. `liveStopped`: a 429 or a lost grant, cleared by the next full run. */
  const states = new Map<number, UserState & { again: boolean; liveAt: number | null; live: Promise<void> | null; liveStopped: boolean }>();
  const stateOf = (userId: number) => {
    let s = states.get(userId);
    if (!s) states.set(userId, (s = { running: false, lastRunAt: null, lastSuccessAt: null, lastError: null, again: false, liveAt: null, live: null, liveStopped: false }));
    return s;
  };

  async function runUser(userId: number): Promise<void> {
    const s = stateOf(userId);
    s.running = true;
    await s.live; // a live pull holds the lock for a second; let it finish rather than skip the run
    try {
      const got = await lock(userId, async () => {
        const { changed, error } = await source.pull(userId);
        await recompute(userId, changed); // what did arrive still counts
        if (error) throw error;
      });
      if (got) {
        s.lastSuccessAt = Date.now();
        s.lastError = null;
      }
    } catch (err) {
      const text = errorText(err);
      s.lastError = err instanceof DrizzleQueryError ? "[worker] run: database_error" : text; // Settings shows this one
      log.error(`[worker] user ${userId} run failed: ${text}`);
    } finally {
      s.lastRunAt = Date.now();
      s.running = false;
      s.liveStopped = false;
    }
    if (s.again) {
      s.again = false;
      await runUser(userId);
    }
  }

  async function cycle() {
    clearTimeout(timer);
    try {
      for (const userId of await users()) if (!stateOf(userId).running) await runUser(userId);
    } catch (err) {
      log.error(`[worker] listing users failed: ${errorText(err)}`);
    } finally {
      timer = setTimeout(cycle, intervalMs);
    }
  }

  return {
    start() {
      if (started) return;
      started = true;
      log.info(`[worker] started (source: ${name})`);
      void cycle();
    },
    /**
     * Runs the user now unless their run is in progress or their last one finished under 5 minutes ago.
     * Gated on the last finished run, not the last success, so a failing source isn't retried on every page load.
     * `force` (a new Google grant, a journal write) skips that gate, and mid-run queues one more run right after.
     */
    requestSync({ userId, force = false }: { userId: number; force?: boolean }) {
      if (!started) return;
      const s = stateOf(userId);
      if (s.running) {
        s.again ||= force;
        return;
      }
      if (!force && s.lastRunAt !== null && Date.now() - s.lastRunAt < FRESH_MS) return;
      void runUser(userId);
    },
    /**
     * The live heart-rate pull, resolved when it is done or skipped: skipped while the user's full run is going (or
     * another process holds their lock), within LIVE_MS of the last one, and after a 429 or a lost grant until the
     * next full run. Never throws: the caller shows what is stored either way.
     */
    async pullHeartRate(userId: number) {
      const s = stateOf(userId);
      if (!source.pullHeartRate || s.running || s.liveStopped || (s.liveAt !== null && Date.now() - s.liveAt < LIVE_MS)) return;
      s.liveAt = Date.now();
      s.live = (async () => {
        try {
          await lock(userId, () => source.pullHeartRate!(userId), { queue: false });
        } catch (err) {
          if (err instanceof GoogleError && (err.status === 429 || err.code === "auth_revoked" || err.code === "not_connected")) s.liveStopped = true;
          log.error(`[worker] user ${userId} live heart rate failed: ${errorText(err)}`);
        } finally {
          s.live = null;
        }
      })();
      await s.live;
    },
    isRunning: (userId: number) => states.get(userId)?.running ?? false,
    stateOf(userId: number): UserState {
      const { running, lastRunAt, lastSuccessAt, lastError } = stateOf(userId);
      return { running, lastRunAt, lastSuccessAt, lastError };
    },
  };
}

export type Worker = ReturnType<typeof createWorker>;

/** Syncs at once, over all users; more wait their turn. */
const MAX_RUNS = 4;
const lockPools = new WeakMap<pg.Pool, pg.Pool>();
/**
 * The connections that hold locks, apart from the app's pool: a run keeps its lock's connection while its queries need
 * others, so with one shared pool enough runs at once took every connection and none could finish.
 */
function lockPoolOf(pool: pg.Pool): pg.Pool {
  let p = lockPools.get(pool);
  if (!p) {
    lockPools.set(pool, (p = new pg.Pool({ ...pool.options, max: MAX_RUNS, connectionTimeoutMillis: 0 })));
    p.on("error", (err) => console.error(`[worker] idle lock connection lost: ${errorText(err)}`));
  }
  return p;
}

/**
 * Runs `fn` holding a session advisory lock on (LOCK_KEY, userId). A session lock lives on one connection, so on
 * a pool it takes a dedicated client for the lock and its release; PGlite (tests) is one session anyway. At most
 * MAX_RUNS at once: others wait, or with `queue: false` are refused.
 */
export async function withUserLock(db: Db, userId: number, fn: () => Promise<void>, { queue = true } = {}): Promise<boolean> {
  const appPool = (db as unknown as { $client?: unknown }).$client;
  if (appPool instanceof pg.Pool) {
    const pool = lockPoolOf(appPool);
    if (!queue && pool.idleCount === 0 && pool.totalCount >= MAX_RUNS) return false;
    const client = await pool.connect();
    // The lock's connection sits idle for the whole run. If it drops, Postgres frees the lock; without a listener
    // the drop would be an uncaught exception.
    let lost: Error | undefined;
    const onError = (err: Error) => void (lost = err);
    client.on("error", onError);
    try {
      const r = await client.query<{ ok: boolean }>("select pg_try_advisory_lock($1, $2) as ok", [LOCK_KEY, userId]);
      if (!r.rows[0]?.ok) return false;
      try {
        await fn();
      } finally {
        // A failed unlock must not hide the run's own error. The connection is closed below, which frees the lock.
        await client.query("select pg_advisory_unlock($1, $2)", [LOCK_KEY, userId]).catch((err: Error) => (lost ??= err));
      }
      return true;
    } finally {
      client.off("error", onError);
      client.release(lost);
    }
  }
  const got = await row<{ ok: boolean }>(db, sql`select pg_try_advisory_lock(${LOCK_KEY}, ${userId}) as ok`);
  if (!got?.ok) return false;
  try {
    await fn();
  } finally {
    await db.execute(sql`select pg_advisory_unlock(${LOCK_KEY}, ${userId})`);
  }
  return true;
}

// globalThis singleton: survives dev reloads and is shared by the instrumentation and route bundles. Queries read
// `isRunning` / `stateOf` off it without importing this module.
const g = globalThis as typeof globalThis & { __pulseWorker?: Worker };

/** Starts the process-wide worker once. Called from instrumentation register(). */
export function startWorker() {
  if (g.__pulseWorker) return;
  const google = getConfig().dataSource === "google";
  // Demo instance: the one demo user, created on the first cycle (and retried on the next if that fails).
  let demo: Promise<number> | undefined;
  const demoUser = () =>
    (demo ??= (async () => {
      const db = getDb();
      const id = await ensureDemoUser(db);
      await ensureDefaultTags(db, id); // the Journal's default behaviours exist before the first sync
      return id;
    })().catch((err) => {
      demo = undefined;
      throw err;
    }));
  // Google instance: everyone with a live grant. A revoked one waits for the user to reconnect.
  const grantees = async () =>
    (await getDb().select({ id: oauthTokens.userId }).from(oauthTokens).where(isNull(oauthTokens.revokedAt)).orderBy(asc(oauthTokens.userId))).map((r) => r.id);
  const source: Source = google
    ? {
        ...googleSource,
        // Lost Google access: tell the user once a day (the worker then drops them from its cycle).
        pull: async (userId) => {
          const r = await googleSource.pull(userId);
          if (lostGrant(r.error)) await notifySyncProblem(getDb(), userId);
          return r;
        },
      }
    : seedSource;
  g.__pulseWorker = createWorker({
    name: google ? "google" : "seed",
    source,
    recompute: async (userId, changed) => {
      await recomputeIfNeeded(userId, changed);
      await notifyRecovery(getDb(), userId);
      await notifyBrief(getDb(), userId);
    },
    users: google
      ? async () => {
          await notifyLostAccess(getDb()); // these users are no longer in the cycle
          return grantees();
        }
      : async () => [await demoUser()],
    lock: (userId, fn, o) => withUserLock(getDb(), userId, fn, o),
  });
  g.__pulseWorker.start();
}

/**
 * Fire-and-forget from page loads, so a morning visit doesn't wait for the next scheduled run.
 * `force` skips the 5-minute gate: for writes the next scores depend on (a new grant, a journal check-in).
 */
export function requestSync(opts: { userId: number; force?: boolean }) {
  g.__pulseWorker?.requestSync(opts);
}

/** The live heart-rate view's throttled pull (createWorker's pullHeartRate); nothing without a worker. */
export async function pullHeartRate(userId: number) {
  await g.__pulseWorker?.pullHeartRate(userId);
}

/**
 * "Sync now": a forced run for the user, resolved when it has finished (a run already going finishes first, then
 * the forced one). Gives up waiting after `timeoutMs`; the run itself carries on.
 */
export async function syncAndWait(userId: number, timeoutMs = 60_000): Promise<{ ok: boolean; error: string | null }> {
  const w = g.__pulseWorker;
  if (!w) return { ok: false, error: "The sync worker isn’t running" };
  let runs = w.isRunning(userId) ? 2 : 1;
  let seen = w.stateOf(userId).lastRunAt;
  w.requestSync({ userId, force: true });
  const end = Date.now() + timeoutMs;
  while (runs > 0 && Date.now() < end) {
    await new Promise((r) => setTimeout(r, 200));
    const now = w.stateOf(userId).lastRunAt;
    if (now !== seen) {
      seen = now;
      runs--;
    }
  }
  if (runs > 0) return { ok: true, error: null }; // still going: the status updates when it lands
  const { lastError } = w.stateOf(userId);
  return { ok: lastError === null, error: lastError };
}
