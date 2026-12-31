// Shared by the screen queries: the query context, batched day loaders and the Metric builders.
import type { ExtraKey } from "@/lib/extraMetrics";
import { getConfig } from "../config";
import { and, eq, gte, lte, min } from "drizzle-orm";
import { type Db, getDb } from "../db";
import { dailyMetrics, dailyScores, dailyValues, exercises, intradaySeries, sleepSessions } from "../db/schema";
import { redirect } from "next/navigation";
import { cache } from "react";
import { currentUser } from "../auth";
import { getProfile, type Profile, zoneOf } from "../profile";
import type {
  EnergyBankRow,
  FitnessRow,
  HealthMonitorRow,
  HealthspanRow,
  RecoveryRow,
  SleepPlannerRow,
  SleepRow,
  Stage1Activity,
  Stage1Day,
  StrainTargetRow,
  StressRow,
  TrainingLoadRow,
} from "../pipeline";
import { activityKind, mergeDuplicateWorkouts } from "@/core/algorithms/workouts";
import { detectDeviceSwitch, type DeviceSwitch } from "@/core/deviceSwitch";
import { toStrainScale } from "@/core/scoring/strain";
import { stressLevel } from "@/lib/bands";
import { addDays, atClock, localDay, localMidnight, type Zone } from "../time";
import type { ActivityKind, DayPoint, Metric, MetricTag, ReasonCode, SleepPlanVM, Span, TimelineItem, TimePoint } from "./types";

export type QueryCtx = {
  db: Db;
  /** Whose data: every query filters on it. */
  userId: number;
  /** For day bounds and clock times; `zoneOn(ctx.timeZone, day)` or `ctx.profile.timeZone` where one IANA name is needed. */
  timeZone: Zone;
  profile: Profile;
  mode: "demo" | "google";
  /** Unix seconds. */
  now: number;
};

/**
 * The signed-in user's query context, for pages, actions and routes. A page without a user is sent to /login; the
 * (app) layout sends a user without a profile to /onboarding before any screen query runs.
 */
export const userCtx = cache(async (userId?: number): Promise<QueryCtx> => {
  const id = userId ?? (await currentUser())?.userId;
  if (id === undefined) redirect("/login");
  // Pages render alongside the (app) layout, so a page can get here before the layout's own onboarding redirect.
  return ctxOf(getDb(), id).catch((e: unknown) => {
    if (e instanceof Error && e.message === "profile_missing") redirect("/onboarding");
    throw e;
  });
});

/** The query context for a given user (the worker, tests). Throws `profile_missing` before onboarding. */
export async function ctxOf(db: Db, userId: number): Promise<QueryCtx> {
  const cfg = getConfig();
  const profile = await getProfile(db, userId);
  if (!profile) throw new Error("profile_missing");
  return { db, userId, timeZone: zoneOf(profile), profile, mode: cfg.dataSource === "google" ? "google" : "demo", now: Math.floor(Date.now() / 1000) };
}

export const todayOf = (ctx: QueryCtx) => localDay(ctx.now, ctx.timeZone);

export type MetricsRow = {
  day: string;
  hrvMs: number | null;
  rhrBpm: number | null;
  /** Fitbit's non-REM heart rate: the sleeping resting HR (version 35). */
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
  /** Google's all-day minutes in Light + Moderate and Vigorous + Peak. */
  lightModerateMin: number | null;
  vigorousPeakMin: number | null;
  /** Google's 30-night SD of skin temperature from its baseline, °C. */
  tempSdC: number | null;
};

export type DayRow = {
  day: string;
  s1: Stage1Day | null;
  activities: Stage1Activity[];
  recovery: RecoveryRow | null;
  sleep: SleepRow | null;
  trainingLoad: TrainingLoadRow | null;
  strainTarget: StrainTargetRow | null;
  sleepPlanner: SleepPlannerRow | null;
  energyBank: EnergyBankRow | null;
  stress: StressRow | null;
  healthMonitor: HealthMonitorRow | null;
  healthspan: HealthspanRow | null;
  fitness: FitnessRow | null;
  metrics: MetricsRow | null;
  /** Google's shown-only daily roll-ups (src/lib/extraMetrics.ts); a key is absent when that day has none. */
  extra: Partial<Record<ExtraKey, number>>;
};

/**
 * "Count my data from" (Settings, scoring version 34): the first local day that counts, or null. Raw device tables are
 * read from it; scores, series and reports before it are already gone (the pipeline only keeps the days it scores).
 */
export const dataFromOf = (ctx: QueryCtx): string | null => ctx.profile.dataFrom ?? null;
/** `day` moved up to the first counted day. */
export const countedFrom = (ctx: QueryCtx, day: string): string => {
  const f = dataFromOf(ctx);
  return f && f > day ? f : day;
};
/** A `day ≥ first counted day` condition for a raw table's day column, or undefined (no condition) when all counts. */
export const countedDays = (ctx: QueryCtx, col: Parameters<typeof gte>[0]) => {
  const f = dataFromOf(ctx);
  return f ? gte(col, f) : undefined;
};
/** Unix seconds of the first counted day's local midnight, or −∞ when everything counts. */
export const countedFromTs = (ctx: QueryCtx): number => {
  const f = dataFromOf(ctx);
  return f ? localMidnight(f, ctx.timeZone) : -Infinity;
};

/**
 * A device switch to offer as "count my data from" (version 34), from every main sleep's source; null when there is
 * none, when it was dismissed, or when the date already starts at or after it.
 */
export async function deviceSwitchFor(ctx: QueryCtx): Promise<DeviceSwitch | null> {
  const s = sleepSessions;
  const mains = await ctx.db.select({ day: s.day, source: s.source }).from(s).where(and(eq(s.userId, ctx.userId), eq(s.isMain, true)));
  const sw = detectDeviceSwitch(mains);
  if (!sw || sw.day === ctx.profile.deviceSwitchDismissed) return null;
  const from = dataFromOf(ctx);
  return from && from >= sw.day ? null : sw;
}

/**
 * Every day in [from, to], one query per table (in parallel); days without rows come back empty. Days before "count my
 * data from" (scoring version 34) come back empty too, so callers can still read any day in the range.
 */
export async function loadDays(ctx: QueryCtx, fromDay: string, to: string): Promise<Map<string, DayRow>> {
  const { db, userId } = ctx;
  const from = countedFrom(ctx, fromDay);
  const s = dailyScores;
  const m = dailyMetrics;
  const v = dailyValues;
  const [scoreRows, metricRows, extraRows] = await Promise.all([
    db
      .select({
        day: s.day,
        strain: s.strain,
        activities: s.activities,
        recovery: s.recovery,
        sleep: s.sleep,
        trainingLoad: s.trainingLoad,
        strainTarget: s.strainTarget,
        sleepPlanner: s.sleepPlanner,
        energyBank: s.energyBank,
        stress: s.stress,
        healthMonitor: s.healthMonitor,
        healthspan: s.healthspan,
        fitness: s.fitness,
      })
      .from(s)
      .where(and(eq(s.userId, userId), gte(s.day, from), lte(s.day, to))),
    db
      .select({
        day: m.day,
        hrvMs: m.hrvMs,
        rhrBpm: m.rhrBpm,
        nonRemHrBpm: m.nonRemHrBpm,
        respBpm: m.respBpm,
        nightlyTempC: m.nightlyTempC,
        spo2Pct: m.spo2Pct,
        vo2maxDaily: m.vo2maxDaily,
        vo2maxRun: m.vo2maxRun,
        steps: m.steps,
        calories: m.calories,
        weightKg: m.weightKg,
        bodyFatPct: m.bodyFatPct,
        lightModerateMin: m.lightModerateMin,
        vigorousPeakMin: m.vigorousPeakMin,
        tempSdC: m.tempSdC,
      })
      .from(m)
      .where(and(eq(m.userId, userId), gte(m.day, from), lte(m.day, to))),
    db
      .select({ day: v.day, key: v.key, value: v.value })
      .from(v)
      .where(and(eq(v.userId, userId), gte(v.day, from), lte(v.day, to))),
  ]);
  const scores = new Map(scoreRows.map((r) => [r.day, r]));
  const metrics = new Map<string, MetricsRow>(metricRows.map((r) => [r.day, r]));
  const extra = new Map<string, Partial<Record<ExtraKey, number>>>();
  // daily_values.day is text ('latest' sorts after every date, so the range already excludes it).
  for (const r of extraRows) extra.set(r.day, { ...extra.get(r.day), [r.key as ExtraKey]: r.value });
  const out = new Map<string, DayRow>();
  for (let d = fromDay; d <= to; d = addDays(d, 1)) {
    const r = scores.get(d);
    out.set(d, {
      day: d,
      s1: (r?.strain as Stage1Day | null) ?? null,
      activities: (r?.activities as Stage1Activity[] | null) ?? [],
      recovery: (r?.recovery as RecoveryRow | null) ?? null,
      sleep: (r?.sleep as SleepRow | null) ?? null,
      trainingLoad: (r?.trainingLoad as TrainingLoadRow | null) ?? null,
      strainTarget: (r?.strainTarget as StrainTargetRow | null) ?? null,
      sleepPlanner: (r?.sleepPlanner as SleepPlannerRow | null) ?? null,
      energyBank: (r?.energyBank as EnergyBankRow | null) ?? null,
      stress: (r?.stress as StressRow | null) ?? null,
      healthMonitor: (r?.healthMonitor as HealthMonitorRow | null) ?? null,
      healthspan: (r?.healthspan as HealthspanRow | null) ?? null,
      fitness: (r?.fitness as FitnessRow | null) ?? null,
      metrics: metrics.get(d) ?? null,
      extra: extra.get(d) ?? {},
    });
  }
  return out;
}

export async function loadSeries(ctx: QueryCtx, day: string, kind: string): Promise<(number | null)[] | null> {
  if (countedFrom(ctx, day) !== day) return null;
  const t = intradaySeries;
  const [r] = await ctx.db
    .select({ data: t.data })
    .from(t)
    .where(and(eq(t.userId, ctx.userId), eq(t.day, day), eq(t.kind, kind)));
  return (r?.data as (number | null)[] | undefined) ?? null;
}

export async function firstDay(ctx: QueryCtx): Promise<string | null> {
  const [r] = await ctx.db.select({ d: min(dailyScores.day) }).from(dailyScores).where(eq(dailyScores.userId, ctx.userId));
  return r?.d ?? null;
}

// ── Metric builders ─────────────────────────────────────────────────────────

export const finite = (x: number | null | undefined): x is number => typeof x === "number" && Number.isFinite(x);

export function ok<T>(value: T, provisional = false, tags: MetricTag[] = []): Metric<T> {
  if (typeof value === "number" && !Number.isFinite(value)) return none("no_data");
  return { value, reason: null, provisional, ...(tags.length && { tags }) };
}

export function none<T>(reason: ReasonCode, nightsLeft?: number): Metric<T> {
  return { value: null, reason, provisional: false, ...(nightsLeft !== undefined && { nightsLeft }) };
}

/** A stored `{ reason, nightsLeft }` as a null metric; "band_not_worn" on today means the night hasn't synced yet. */
export const fromReason = <T>(reason: ReasonCode | null | undefined, isToday: boolean, nightsLeft?: number): Metric<T> =>
  none(nightReason(reason ?? "no_data", isToday), nightsLeft);

export const nightReason = (reason: ReasonCode, isToday: boolean): ReasonCode =>
  reason === "band_not_worn" && isToday ? "awaiting_sleep_sync" : reason;

/** Why a nightly vital (HRV, resting HR, …) is missing on `row`'s day. */
export function vitalReason(row: DayRow | undefined, isToday: boolean, hrv = false): ReasonCode {
  const main = row?.sleep?.main;
  if (!main && row?.sleep?.awakeAllNight) return "no_sleep";
  if (!main) return isToday ? "awaiting_sleep_sync" : "band_not_worn";
  if (!main.processed) return "awaiting_sleep_sync";
  return hrv ? "no_hrv_last_night" : "no_data";
}

/** Minutes in zones from..to-1 (0-based): the same zones as the zone chart and Pulse Age. Null on a day without heart rate. */
export const zoneMin = (r: DayRow | undefined, from: number, to: number) =>
  r?.s1 && r.s1.hrCount > 0 ? r.s1.zoneSeconds.slice(from, to).reduce((a, b) => a + b, 0) / 60 : null;

/** A value metric when finite, else the given reason. */
export const maybe = (v: number | null | undefined, reason: ReasonCode, provisional = false, tags: MetricTag[] = []): Metric<number> =>
  finite(v) ? ok(v, provisional, tags) : none(reason);

/** Why strain-type (HR) data is missing. */
export const hrReason = (s1: Stage1Day | null): ReasonCode => (!s1 || s1.hrCount === 0 ? "band_not_worn" : "insufficient_hr_data");

export const toStrain = toStrainScale;
export const ms = (s: number) => s * 1000;

export function meanSd(xs: (number | null | undefined)[]) {
  const v = xs.filter(finite);
  if (!v.length) return { mean: null, sd: undefined };
  const mean = v.reduce((a, b) => a + b, 0) / v.length;
  const sd = v.length > 1 ? Math.sqrt(v.reduce((a, x) => a + (x - mean) ** 2, 0) / (v.length - 1)) : undefined;
  return { mean, sd };
}

/** Mean and SD over the `n` days before `day` (exclusive). */
export function priorStats(rows: Map<string, DayRow>, day: string, pick: (r: DayRow) => number | null | undefined, n = 30) {
  const xs: (number | null | undefined)[] = [];
  for (let k = 1; k <= n; k++) {
    const r = rows.get(addDays(day, -k));
    if (r) xs.push(pick(r));
  }
  return meanSd(xs);
}

/** `n` days ending on `day`, oldest first. */
export function trendPoints(rows: Map<string, DayRow>, day: string, pick: (r: DayRow) => number | null | undefined, n = 182, provisional?: (r: DayRow) => boolean): DayPoint[] {
  return Array.from({ length: n }, (_, k) => {
    const d = addDays(day, k - n + 1);
    const r = rows.get(d);
    const v = r ? pick(r) : null;
    return { day: d, value: finite(v) ? v : null, ...(r && provisional?.(r) && { provisional: true }) };
  });
}

/** A per-minute series on the day's grid → points every `step` minutes (nulls kept as gaps). */
export function minutePoints(series: (number | null)[] | null, dayStart: number, step = 1, from = 0, to = Infinity): TimePoint[] {
  if (!series) return [];
  const out: TimePoint[] = [];
  for (let m = Math.max(0, from); m < Math.min(series.length, to); m += step) {
    const v = series[m];
    out.push({ t: ms(dayStart + m * 60), v: finite(v) ? v : null });
  }
  return out;
}

export const dayStartOf = (ctx: QueryCtx, day: string) => localMidnight(day, ctx.timeZone);

// ── Activities and plans ─────────────────────────────────────────────────────

export { activityKind };

export const ACTIVITY_NAME: Record<ActivityKind, string> = {
  run: "Running",
  ride: "Cycling",
  walk: "Walking",
  strength: "Strength training",
  workout: "Workout",
};

export type ExerciseRow = { id: string; day: string; startTs: number; endTs: number; type: string; name: string | null; calories: number | null; distanceM: number | null };

/**
 * Workouts on days from..to, one per session (version 51): the same session from two sources (the band, and an app
 * writing to Health Connect) is merged into the band's copy. A day's margin each side catches a pair split by the edge.
 */
export async function exercisesBetween(ctx: QueryCtx, from: string, to: string): Promise<ExerciseRow[]> {
  const e = exercises;
  const lo = countedFrom(ctx, from);
  const rows = await ctx.db
    .select({ id: e.id, day: e.day, startTs: e.startTs, endTs: e.endTs, type: e.type, name: e.name, calories: e.calories, distanceM: e.distanceM, source: e.source })
    .from(e)
    .where(and(eq(e.userId, ctx.userId), gte(e.day, countedFrom(ctx, addDays(lo, -1))), lte(e.day, addDays(to, 1))))
    .orderBy(e.startTs, e.id);
  return mergeDuplicateWorkouts(rows)
    .filter((x) => x.day >= lo && x.day <= to)
    .map((x) => ({ id: x.id, day: x.day, startTs: x.startTs, endTs: x.endTs, type: x.type, name: x.name, calories: x.calories, distanceM: x.distanceM }));
}

export function activityItem(e: ExerciseRow, row: DayRow | undefined): Extract<TimelineItem, { kind: "activity" }> {
  const kind = activityKind(e.type);
  const a = row?.activities.find((x) => x.id === e.id);
  const strain = a?.effort != null ? ok(toStrain(a.effort)) : none<number>(a && a.hrCount > 0 ? "insufficient_hr_data" : "band_not_worn");
  return { kind: "activity", id: e.id, day: e.day, name: ACTIVITY_NAME[kind], activityKind: kind, strain, start: ms(e.startTs), end: ms(e.endTs), ...distanceOf(e) };
}

/** Slower than this (20:00 /km) is a stop-and-go walk: its "85:55 /km" isn't a pace. */
const MAX_PACE_S = 1200;

/** Distance in km where the workout recorded one, and pace (seconds per km) for runs and walks. */
export function distanceOf(e: ExerciseRow): { distanceKm: number | null; paceS: number | null } {
  const km = finite(e.distanceM) && e.distanceM > 0 ? e.distanceM / 1000 : null;
  const paced = km !== null && /^(run|walk)$/.test(activityKind(e.type));
  const pace = paced ? (e.endTs - e.startTs) / km : null;
  return { distanceKm: km, paceS: pace !== null && pace <= MAX_PACE_S ? pace : null };
}

/** The day's timeline: main sleep, naps and workouts, in time order. */
export async function timeline(ctx: QueryCtx, row: DayRow | undefined, day: string): Promise<TimelineItem[]> {
  return timelineOf(row, day, await exercisesBetween(ctx, day, day));
}

/** timeline() with the day's exercises already loaded (lets callers fetch them alongside other reads). */
export function timelineOf(row: DayRow | undefined, day: string, exs: ExerciseRow[]): TimelineItem[] {
  const items: TimelineItem[] = [];
  const s = row?.sleep;
  if (s?.main) items.push({ kind: "sleep", id: s.main.id, day, minutes: s.main.asleepMin, start: ms(s.main.start), end: ms(s.main.end) });
  for (const n of s?.naps ?? []) items.push({ kind: "nap", id: n.id, day, minutes: n.asleepMin, start: ms(n.start), end: ms(n.end) });
  for (const e of exs) items.push(activityItem(e, row));
  return items.sort((a, b) => b.start - a.start); // newest first, like the Activities page
}

const SPAN_LABEL: Record<ActivityKind, string> = { run: "Run", ride: "Ride", walk: "Walk", strength: "Strength", workout: "Workout" };

/** Chart spans for the day: main sleep (clipped to `dayStart`), naps and workouts. */
export async function daySpans(ctx: QueryCtx, row: DayRow | undefined, day: string, dayStart: number): Promise<Span[]> {
  return daySpansOf(row, dayStart, await exercisesBetween(ctx, day, day));
}

/** daySpans() with the day's exercises already loaded. */
export function daySpansOf(row: DayRow | undefined, dayStart: number, exs: ExerciseRow[]): Span[] {
  const spans: Span[] = [];
  const s = row?.sleep;
  if (s?.main) spans.push({ kind: "sleep", label: "Sleep", start: ms(Math.max(s.main.start, dayStart)), end: ms(s.main.end) });
  for (const n of s?.naps ?? []) spans.push({ kind: "nap", label: "Nap", start: ms(n.start), end: ms(n.end) });
  for (const e of exs) spans.push({ kind: "workout", label: SPAN_LABEL[activityKind(e.type)], start: ms(e.startTs), end: ms(e.endTs) });
  return spans;
}

const PLAN_LABELS = [
  ["peak", "Peak"],
  ["perform", "Perform"],
  ["get_by", "Get by"],
] as const;

/** Shown when recent efficiency is under 85 % (scoring version 24): why the bedtime isn't earlier. */
export const PLAN_EFFICIENCY_NOTE =
  "You've been awake in bed for a good part of recent nights. These bedtimes plan for 85% of your time in bed asleep. Going to bed earlier usually adds time awake, not sleep.";
const formatHours = (min: number) => `${+(min / 60).toFixed(1)} h`;
const formatHm = (min: number) => {
  const m = Math.round(min);
  return m >= 60 ? `${Math.floor(m / 60)} h${m % 60 ? ` ${m % 60} min` : ""}` : `${m} min`;
};

/** A range narrower than this reads as one time. */
const WAKE_RANGE_SHOWN_MIN = 60;

export function planVM(ctx: QueryCtx, row: DayRow | undefined, isToday: boolean): Metric<SleepPlanVM> {
  const p = row?.sleepPlanner;
  if (!p) return none(isToday ? "awaiting_sleep_sync" : "no_data");
  if (p.reason !== null) return none(p.reason, p.nightsLeft);
  if (p.wakeMin == null) return none("no_data");
  // The wake by the clock, and each bedtime counted back from it, so a night the clocks change is as long as planned.
  const { wakeMin } = p;
  const wakeAt = atClock(p.wakeDay, wakeMin, ctx.timeZone);
  return ok({
    needMin: p.needMin,
    parts: p.parts,
    wakeAt: ms(wakeAt),
    wakeRange:
      p.wakeRange && p.wakeRange.high - p.wakeRange.low >= WAKE_RANGE_SHOWN_MIN
        ? { from: ms(wakeAt + Math.round((p.wakeRange.low - wakeMin) * 60)), to: ms(wakeAt + Math.round((p.wakeRange.high - wakeMin) * 60)) }
        : null,
    weekend: p.weekend,
    plans: p.plans.map((x, i) => ({
      key: PLAN_LABELS[i][0],
      label: PLAN_LABELS[i][1],
      share: x.share,
      needPct: Math.round(p.needMin > 0 ? (100 * x.sleepMin) / p.needMin : 100 * x.share),
      sleepMin: x.sleepMin,
      bedtimeAt: ms(wakeAt - Math.round((wakeMin - x.bedtimeMin) * 60)),
    })),
    efficiencyFloored: p.efficiencyFloored,
    capped: p.capped,
    inBedCapMin: p.inBedCapMin,
    notes: [
      ...(p.efficiencyFloored ? [PLAN_EFFICIENCY_NOTE] : []),
      ...(p.capped ? [`Time in bed is capped at ${formatHours(p.inBedCapMin)} for your age.`] : []),
      // Version 42: a nap covers tonight's extras, not the baseline need.
      ...(p.parts.napAsleepMin > p.parts.napMin ? [`Today’s ${formatHm(p.parts.napAsleepMin)} nap covers your extra need, not your night’s sleep.`] : []),
    ],
  });
}

export { recoveryBand, stressLevel } from "@/lib/bands";

/** Recovery tags: stale baselines and a late-gained term. */
export const recoveryTags = (r: RecoveryRow): MetricTag[] => [...(r.stale.length ? ["stale_baseline" as const] : []), ...(r.updated ? ["updated" as const] : [])];

export function recoveryMetric(row: DayRow | undefined, isToday: boolean): Metric<number> {
  const r = row?.recovery;
  if (!r) return none(isToday ? "awaiting_sleep_sync" : "band_not_worn");
  if (r.value == null) return fromReason(r.reason, isToday, r.nightsLeft);
  return ok(r.value, r.provisional, recoveryTags(r));
}

export function sleepMetric(row: DayRow | undefined, isToday: boolean): Metric<number> {
  const s = row?.sleep;
  if (!s) return none(isToday ? "awaiting_sleep_sync" : "band_not_worn");
  if (s.performance == null) return fromReason(s.reason, isToday);
  return ok(s.performance);
}

export function strainMetric(row: DayRow | undefined): Metric<number> {
  const s1 = row?.s1;
  return s1?.effort != null ? ok(toStrain(s1.effort)) : none(hrReason(s1 ?? null));
}

/** Why a day has no Stress. */
export const stressReason = (row: DayRow | undefined): ReasonCode =>
  !row?.s1?.hrCount ? "band_not_worn" : row.stress?.stepsMissing ? "steps_missing" : "no_data";

export function stressNow(row: DayRow | undefined, isToday: boolean): Metric<{ value: number; level: "low" | "medium" | "high"; at: number | null; dayAverage: boolean }> {
  const st = row?.stress;
  if (!row?.s1?.hrCount || !st || st.average == null) return none(stressReason(row));
  if (isToday && st.latest) return ok({ value: st.latest.value, level: stressLevel(st.latest.value), at: ms(st.latest.ts), dayAverage: false }, st.provisional);
  return ok({ value: st.average, level: stressLevel(st.average), at: null, dayAverage: true }, st.provisional);
}
