// Loading: the daily rows, sessions and exercises both stages fold over, and small shared helpers.
import { createHash } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import type { AnyPgColumn } from "drizzle-orm/pg-core";
import type { Db } from "../db";
import { mergeDuplicateWorkouts } from "@/core/algorithms/workouts";
import { joinNight } from "@/core/scoring/sleep";
import { dailyMetrics, exercises as exercisesTable, intradaySeries, sleepSessions } from "../db/schema";
import { sampleRange } from "../samples";
import { addDays, daysBetween, localDay, localMidnight } from "../time";
import type { PipelineOptions } from "./types";

export type Session = {
  id: string;
  day: string;
  startTs: number;
  endTs: number;
  isMain: boolean;
  processed: boolean;
  stagesStatus: string | null;
  utcOffsetS: number | null;
  asleepMin: number | null;
  awakeMin: number | null;
  deepMin: number | null;
  lightMin: number | null;
  remMin: number | null;
  /** A night joined from several sessions (version 53): each piece, in time order. Absent for a single session. */
  parts?: { id: string; startTs: number; endTs: number }[];
};
export type Exercise = { id: string; day: string; startTs: number; endTs: number; type: string; name: string | null; calories: number | null; source: string };
export type Metrics = {
  day: string;
  hrvMs: number | null;
  rhrBpm: number | null;
  /** Fitbit's non-REM heart rate (version 35). */
  nonRemHrBpm: number | null;
  respBpm: number | null;
  nightlyTempC: number | null;
  spo2Pct: number | null;
  vo2maxDaily: number | null;
  vo2maxRun: number | null;
  steps: number | null;
  calories: number | null;
  weightKg: number | null;
  bodyFatPct: number | null;
  /** Google's zone bounds for the day (see daily_metrics.hr_zones). */
  hrZones: number[] | null;
  lightModerateMin: number | null;
  vigorousPeakMin: number | null;
  tempBaselineC: number | null;
  tempSdC: number | null;
  rhrRangeLow: number | null;
  rhrRangeHigh: number | null;
  hrvRangeLow: number | null;
  hrvRangeHigh: number | null;
};
export type Segment = { sessionId: string; startTs: number; endTs: number; stage: "awake" | "light" | "deep" | "rem" };

export type Data = Awaited<ReturnType<typeof load>> & {};

export function groupBy<T>(xs: T[], key: (x: T) => string) {
  const m = new Map<string, T[]>();
  for (const x of xs) {
    const k = key(x);
    const list = m.get(k);
    if (list) list.push(x);
    else m.set(k, [x]);
  }
  return m;
}

// Text tie-breaks sort bytewise ("C"), as SQLite did: session and exercise order feeds stage 1's keys and the naps list.
const byteOrder = (c: AnyPgColumn) => sql`${c} collate "C"`;

export async function load(db: Db, { userId, timeZone: tz, dataFrom }: PipelineOptions) {
  const m = dailyMetrics;
  const s = sleepSessions;
  const e = exercisesTable;
  const [metrics, sessions, exercises, hrSpan] = await Promise.all([
    db
      .select({
        day: m.day, hrvMs: m.hrvMs, rhrBpm: m.rhrBpm, nonRemHrBpm: m.nonRemHrBpm, respBpm: m.respBpm, nightlyTempC: m.nightlyTempC, spo2Pct: m.spo2Pct,
        vo2maxDaily: m.vo2maxDaily, vo2maxRun: m.vo2maxRun, steps: m.steps, calories: m.calories, weightKg: m.weightKg,
        bodyFatPct: m.bodyFatPct, hrZones: m.hrZones, lightModerateMin: m.lightModerateMin, vigorousPeakMin: m.vigorousPeakMin,
        tempBaselineC: m.tempBaselineC, tempSdC: m.tempSdC, rhrRangeLow: m.rhrRangeLow, rhrRangeHigh: m.rhrRangeHigh,
        hrvRangeLow: m.hrvRangeLow, hrvRangeHigh: m.hrvRangeHigh,
      })
      .from(m)
      .where(eq(m.userId, userId))
      .orderBy(m.day) as Promise<Metrics[]>,
    db
      .select({
        id: s.id, day: s.day, startTs: s.startTs, endTs: s.endTs, isMain: s.isMain, processed: s.processed, stagesStatus: s.stagesStatus, utcOffsetS: s.utcOffsetS,
        asleepMin: s.asleepMin, awakeMin: s.awakeMin, deepMin: s.deepMin, lightMin: s.lightMin, remMin: s.remMin,
      })
      .from(s)
      .where(eq(s.userId, userId))
      .orderBy(s.startTs, byteOrder(s.id)) as Promise<Session[]>,
    db
      .select({ id: e.id, day: e.day, startTs: e.startTs, endTs: e.endTs, type: e.type, name: e.name, calories: e.calories, source: e.source })
      .from(e)
      .where(eq(e.userId, userId))
      .orderBy(e.startTs, byteOrder(e.id))
      // One per session (version 51): the band's copy and an app's Health Connect copy are merged.
      .then((xs) => mergeDuplicateWorkouts(xs)) as Promise<Exercise[]>,
    sampleRange(db, "hr", userId),
  ]);
  // "Count my data from" (version 34): earlier days don't exist for scoring. The rows stay stored.
  const counts = (day: string) => !dataFrom || day >= dataFrom;
  if (dataFrom) {
    for (const xs of [metrics, sessions, exercises] as { day: string }[][]) {
      const kept = xs.filter((x) => counts(x.day));
      xs.splice(0, xs.length, ...kept);
    }
  }
  // Heart rate that runs across the date starts the days at the date itself.
  const hrDays = hrSpan && counts(localDay(hrSpan.max, tz)) ? [counts(localDay(hrSpan.min, tz)) ? localDay(hrSpan.min, tz) : dataFrom!, localDay(hrSpan.max, tz)] : [];
  const candidates = [...metrics.map((m) => m.day), ...sessions.map((s) => s.day), ...exercises.map((x) => x.day), ...hrDays].sort();
  if (!candidates.length) return null;
  const first = candidates[0];
  const last = candidates[candidates.length - 1];
  const days = Array.from({ length: daysBetween(first, last) + 1 }, (_, i) => addDays(first, i));
  const start = new Map(days.map((d) => [d, localMidnight(d, tz)]));
  start.set(addDays(last, 1), localMidnight(addDays(last, 1), tz));

  const sessionsByDay = groupBy(sessions, (s) => s.day);
  const mainOf = new Map<string, Session>();
  for (const [day, list] of sessionsByDay) {
    const mains = list.filter((s) => s.isMain).sort((a, b) => b.endTs - b.startTs - (a.endTs - a.startTs) || a.id.localeCompare(b.id));
    if (mains.length) mainOf.set(day, mains[0]);
  }
  // One night from its pieces (version 53): non-main sessions chained to a main by short awake gaps join it, across
  // midnight too. `sessions` and `sessionsByDay` stay raw, so the regularity index still sees the gaps as awake.
  const joinedIds = new Set<string>();
  const loose = sessions.filter((s) => !s.isMain);
  for (const [day, main] of mainOf) {
    const parts = joinNight(main, loose.filter((s) => !joinedIds.has(s.id)));
    if (parts.length < 2) continue;
    for (const p of parts) if (p !== main) joinedIds.add(p.id);
    mainOf.set(day, mergeNight(main, parts));
  }
  return {
    days,
    first,
    last,
    dayStart: (d: string) => start.get(d) ?? localMidnight(d, tz),
    metrics: new Map(metrics.map((m) => [m.day, m])),
    sessions,
    sessionsByDay,
    mainOf,
    joinedIds,
    exercises,
    exercisesByDay: groupBy(exercises, (x) => x.day),
  };
}

/** Sessions and exercises that overlap [lo, hi). */
export const touching = <T extends { startTs: number; endTs: number }>(xs: T[], lo: number, hi: number) =>
  xs.filter((x) => x.endTs > lo && x.startTs < hi);

export const sha = (s: string) => createHash("sha1").update(s).digest("hex").slice(0, 16);
export const round = (x: number, dp: number) => Math.round(x * 10 ** dp) / 10 ** dp;
export const r1 = (x: number | null) => (x == null ? null : round(x, 1));

/** Days per write transaction: keeps memory flat in history length and each write lock short. */
export const BATCH_DAYS = 30;

/** Upserts per-minute series in one statement, writing only the rows whose data differs. */
export async function upsertSeries(db: Db, userId: number, rows: { day: string; kind: string; data: (number | null)[] }[]) {
  if (!rows.length) return;
  const t = intradaySeries;
  await db
    .insert(t)
    .values(rows.map((r) => ({ userId, ...r })))
    .onConflictDoUpdate({
      target: [t.userId, t.day, t.kind],
      set: { data: sql`excluded.data` },
      setWhere: sql`intraday_series.data is distinct from excluded.data`,
    });
}

/** The main session spanning all its pieces: the main's id, asleep summed, the gaps awake, stages only if all have them. */
function mergeNight(main: Session, parts: Session[]): Session {
  const sum = (k: "deepMin" | "lightMin" | "remMin") => (parts.every((p) => p[k] != null) ? parts.reduce((a, p) => a + p[k]!, 0) : null);
  const gapMin = parts.slice(1).reduce((a, p, i) => a + Math.max(0, p.startTs - parts[i].endTs) / 60, 0);
  const awake = parts.every((p) => p.awakeMin != null) ? parts.reduce((a, p) => a + p.awakeMin!, 0) + gapMin : null;
  return {
    ...main,
    startTs: parts[0].startTs,
    endTs: Math.max(...parts.map((p) => p.endTs)),
    processed: parts.every((p) => p.processed),
    stagesStatus: parts.every((p) => p.stagesStatus === "SUCCEEDED") ? "SUCCEEDED" : parts.every((p) => p.stagesStatus === main.stagesStatus) ? main.stagesStatus : null,
    asleepMin: parts.some((p) => p.asleepMin != null) ? parts.reduce((a, p) => a + (p.asleepMin ?? 0), 0) : null,
    awakeMin: awake,
    deepMin: sum("deepMin"),
    lightMin: sum("lightMin"),
    remMin: sum("remMin"),
    parts: parts.map((p) => ({ id: p.id, startTs: p.startTs, endTs: p.endTs })),
  };
}
