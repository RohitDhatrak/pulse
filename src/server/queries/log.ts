// Journal's Log section (spec §11 LG1): which sheets to offer, whether each can write to Google, and the recent log.
import { isCycleKind, KIND_TYPES, LOG_KINDS, type LogKind } from "@/lib/log";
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
  today: string;
  timeZone: string;
  /** Demo mode: entries stay in Pulse. */
  demo: boolean;
};

const RANK: Record<LogAccess, number> = { ok: 0, demo: 0, reconnect: 1, not_connected: 2 };

export async function getLog(ctx: QueryCtx): Promise<LogVM> {
  const today = todayOf(ctx);
  const [byType, waterToday, recent] = await Promise.all([
    logAccess(ctx.db, ctx.userId, ctx.mode),
    waterOn(ctx.db, ctx.userId, today),
    recentEntries(ctx.db, ctx.userId, localMidnight(addDays(today, -13), ctx.timeZone)),
  ]);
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
    today,
    timeZone: ctx.profile.timeZone,
    demo: ctx.mode === "demo",
  };
}
