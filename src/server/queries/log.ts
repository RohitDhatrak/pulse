// Journal's Log section (spec §11 LG1): which sheets to offer, whether each can write to Google, and the recent log.
import { describeEntry, isCycleKind, KIND_TYPES, LOG_KINDS, type LogKind, type LogType } from "@/lib/log";
import { and, desc, eq, lt, notInArray, or, sql } from "drizzle-orm";
import { loggedEntries } from "../db/schema";
import { logAccess, recentEntries, waterOn, type LogAccess, type LoggedEntry } from "../log";
import { addDays, localMidnight } from "../time";
import { type QueryCtx, todayOf } from "./common";

export type LogVM = {
  /** Cycle kinds are absent on a male profile. */
  kinds: LogKind[];
  /** Per sheet: the worst access of the types it writes (weight needs weight and body fat). */
  access: Record<LogKind, LogAccess>;
  /** Today's water, synced roll-up plus what Pulse logged since that sync. */
  waterToday: number;
  /** The last 14 days, newest first. */
  recent: LoggedEntry[];
  /** Entries before `recent`, loaded on request (`olderEntries`). */
  older: boolean;
  today: string;
  timeZone: string;
  /** Demo mode: entries stay in Pulse. */
  demo: boolean;
};

/** Where the next page starts: the last entry shown. */
export type LogCursor = { ts: number; id: string };
const LOG_PAGE = 50;

/** One page of entries before `after`, newest first (from the newest without it). A male profile never sees cycle entries. */
export async function olderEntries(ctx: QueryCtx, after: LogCursor | null, limit = LOG_PAGE): Promise<{ entries: LoggedEntry[]; more: boolean }> {
  const l = loggedEntries;
  const rows = await ctx.db
    .select()
    .from(l)
    .where(
      and(
        eq(l.userId, ctx.userId),
        ctx.profile.sex === "female" ? undefined : notInArray(l.type, ["menstrual-period", "ovulation-test"]),
        // Entries of one second (weight with body fat) follow the list's own order, newest created first.
        after
          ? or(
              lt(l.ts, after.ts),
              and(eq(l.ts, after.ts), sql`(${l.createdAt}, ${l.id}) < (select c.created_at, c.id from logged_entries c where c.user_id = ${ctx.userId} and c.id = ${after.id})`),
            )
          : undefined,
      ),
    )
    .orderBy(desc(l.ts), desc(l.createdAt), desc(l.id))
    .limit(limit + 1);
  return {
    entries: rows.slice(0, limit).map((r) => ({ id: r.id, type: r.type as LogType, ts: r.ts, day: r.day, ...describeEntry(r.type as LogType, r.data), atGoogle: r.googleName !== null })),
    more: rows.length > limit,
  };
}

const RANK: Record<LogAccess, number> = { ok: 0, demo: 0, reconnect: 1, not_connected: 2 };

export async function getLog(ctx: QueryCtx): Promise<LogVM> {
  const today = todayOf(ctx);
  const [byType, waterToday, recent] = await Promise.all([
    logAccess(ctx.db, ctx.userId, ctx.mode),
    waterOn(ctx.db, ctx.userId, today),
    recentEntries(ctx.db, ctx.userId, localMidnight(addDays(today, -13), ctx.timeZone)),
  ]);
  const last = recent.at(-1);
  const { more: older } = await olderEntries(ctx, last ? { ts: last.ts, id: last.id } : null, 0);
  const kinds = LOG_KINDS.filter((k) => ctx.profile.sex === "female" || !isCycleKind(k));
  const access = Object.fromEntries(
    LOG_KINDS.map((k) => [k, KIND_TYPES[k].map((t) => byType[t]).reduce((a, b) => (RANK[b] > RANK[a] ? b : a))]),
  ) as Record<LogKind, LogAccess>;
  return {
    kinds,
    access,
    waterToday,
    // A male profile never sees cycle entries, even ones logged before the profile changed.
    recent: recent.filter(
      (e) => ctx.profile.sex === "female" || (e.type !== "menstrual-period" && e.type !== "ovulation-test"),
    ),
    older,
    today,
    timeZone: ctx.profile.timeZone,
    demo: ctx.mode === "demo",
  };
}
