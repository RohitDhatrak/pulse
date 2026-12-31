import { type ExtraKey, extraMetric } from "@/lib/extraMetrics";
import { metricHref } from "@/lib/url";
import { addDays } from "../time";
import {
  activityItem,
  activityKind,
  type DayRow,
  dayStartOf,
  exercisesBetween,
  finite,
  hrReason,
  loadDays,
  loadSeries,
  maybe,
  meanSd,
  minutePoints,
  ms,
  fromReason,
  daySpansOf,
  none,
  ok,
  type QueryCtx,
  strainMetric,
  todayOf,
  toStrain,
  zoneMin,
  type ExerciseRow,
  trendPoints,
} from "./common";
import { effortFromStrainScale, strainToTrimp } from "@/core/scoring/strain";
import { strainTargetConfig } from "@/core/algorithms/strainTarget";
import { ZONE_NAMES } from "@/core/scoring/zones";
import type { HrChart, KeyStat, Metric, SplitPoint, StrainVM, ZoneRow } from "./types";

/** The activity roll-ups the Strain summary shows after Steps (spec §11 EX1). */
export const STRAIN_EXTRAS = ["distance", "floors", "active_minutes", "azm", "active_calories"] as const satisfies readonly ExtraKey[];

const isStrength = (e: ExerciseRow) => activityKind(e.type) === "strength";

/** Strain `/strain` for `day` (spec §7.3). */
export async function getStrain(day: string, ctx: QueryCtx): Promise<StrainVM> {
  const today = todayOf(ctx);
  const isToday = day === today;
  const [rows, exs, hrSeries] = await Promise.all([
    loadDays(ctx, addDays(day, -181), day),
    exercisesBetween(ctx, addDays(day, -59), day),
    loadSeries(ctx, day, "hr"),
  ]);
  const row = rows.get(day);
  const strain = strainMetric(row);
  const t = row?.strainTarget;
  const target: StrainVM["target"] =
    !t
      ? none(isToday ? "awaiting_sleep_sync" : "band_not_worn")
      : t.reason !== null
        ? fromReason(t.reason, isToday, t.nightsLeft)
        : ok({ low: t.low, high: t.high, estimate: t.coldStart || (t.starter ?? false), acwrRule: t.acwrRule, ...(t.easy && { easy: t.easy }), ...(t.hold !== undefined && { hold: t.hold }) });

  const strengthMin = (d: string) => exs.filter((e) => e.day === d && isStrength(e)).reduce((a, e) => a + (e.endTs - e.startTs) / 60, 0);
  const reason = hrReason(row?.s1 ?? null);
  const stat = (key: string, label: string, pick: (d: string) => number | null, unit: string | undefined, why = reason): KeyStat => {
    const prior = meanSd(Array.from({ length: 30 }, (_, k) => pick(addDays(day, -k - 1))));
    return { key, label, metric: maybe(pick(day), why), ...(unit && { unit }), average: prior.mean, ...(prior.sd !== undefined && { sd: prior.sd }), direction: "up", soFar: isToday };
  };
  // Google's roll-ups beside Steps: a missing one is the band left off, or a day the account has none.
  const extra = (key: ExtraKey): KeyStat => {
    const m = extraMetric(key);
    const why = (row?.s1?.hrCount ?? 0) > 0 ? "no_data" : "band_not_worn";
    return { ...stat(key, m.label, (d) => rows.get(d)?.extra[key] ?? null, m.unit, why), format: m.format, direction: m.direction, href: metricHref(key) };
  };
  const worn = (d: string) => (rows.get(d)?.s1?.hrCount ?? 0) > 0;
  const summary: KeyStat[] = [
    stat("zones13", "Heart rate zones 1-3", (d) => zoneMin(rows.get(d), 0, 3), "min"),
    stat("zones45", "Heart rate zones 4-5", (d) => zoneMin(rows.get(d), 3, 5), "min"),
    stat("strength", "Strength activity time", (d) => (worn(d) ? strengthMin(d) : null), "min"),
    { ...stat("steps", "Steps", (d) => rows.get(d)?.metrics?.steps ?? null, undefined), href: metricHref("steps") },
    ...STRAIN_EXTRAS.map(extra),
  ];

  // Today is a gap, as on Trends: a few hours of Strain would pull the week's average down.
  const pts = trendPoints(rows, day, (r) => (finite(r.s1?.effort) && !(isToday && r.day === day) ? toStrain(r.s1.effort) : null));
  // Today's calories are a running total: drawn faded, like a provisional score.
  const soFar = (r: DayRow) => isToday && r.day === day;
  // Workout minutes: a day without any data is a gap, not 0 minutes, and so is today, which isn't over.
  const recorded = (r: DayRow) => !soFar(r) && (workoutMin.has(r.day) || r.s1 !== null || r.metrics !== null);
  const workoutMin = new Map<string, number>();
  for (const e of exs) workoutMin.set(e.day, (workoutMin.get(e.day) ?? 0) + (e.endTs - e.startTs) / 60);

  return {
    day,
    isToday,
    strain,
    soFar: isToday,
    target,
    summary,
    coach: coach(strain, target.value, row, isToday),
    hr: hrChartOf(ctx, row, day, isToday, hrSeries, exs.filter((e) => e.day === day)),
    zones: zoneRows(row),
    maxHr: row?.s1?.maxHr ?? ctx.profile.maxHr,
    zoneNote: zoneNote(row, ctx, { trimp: row?.s1?.trimp, seconds: row?.s1?.zoneSeconds }),
    stepsMissing: !!row?.stress?.stepsMissing,
    activities: exs.filter((e) => e.day === day).map((e) => activityItem(e, row)).sort((a, b) => b.start - a.start),
    trend: { points: pts, target: target.value ? [target.value.low, target.value.high] : null },
    calories: calorieSplit(rows, day, soFar),
    workouts: { points: trendPoints(rows, day, (r) => (recorded(r) ? workoutMin.get(r.day) ?? 0 : null), 60) },
  };
}

/**
 * Google's daily total (`total-calories`) split into active (`active-energy-burned`) and resting. Google has no daily
 * basal roll-up, so resting is the remainder; active is capped at the total so resting never goes below 0. A day with a
 * total but no active value keeps its total and `parts: null` (no breakdown), never a guessed split.
 */
export function calorieSplit(rows: Map<string, DayRow>, day: string, provisional?: (r: DayRow) => boolean, n = 30): SplitPoint[] {
  return trendPoints(rows, day, (r) => r.metrics?.calories, n, provisional).map((p) => {
    const active = rows.get(p.day)?.extra.active_calories;
    if (p.value === null || !finite(active)) return { ...p, parts: null };
    const a = Math.min(Math.max(0, active), p.value);
    return { ...p, parts: { active: a, resting: p.value - a } };
  });
}

const fmt1 = (x: number) => x.toFixed(1);

/** Past this many zone 2 minutes the coach stops naming a number: it isn't a plan for one day. */
const COACH_MAX_MIN = 120;
/** Zone 2's Edwards weight: TRIMP per minute. */
const ZONE2_LOAD = 2;

/** At least this much of the hold makes a yellow day's range a rest day's in all but name (Recovery under about 45). */
const MOSTLY_HELD = 0.5;

/** Strain Coach copy (spec §7.3), by position against the day's target. A finished day gets the result, not advice. */
export function coach(strain: Metric<number>, target: { low: number; high: number; easy?: "illness" | "red"; hold?: number } | null, row: DayRow | undefined, isToday = true): string | null {
  if (strain.value == null || !target) return null;
  // Compared as shown: "You reached 7.2, below it" next to a target of 7.2 - 8.2 is wrong.
  const [low, high, at] = [target.low, target.high, strain.value].map((x) => Number(fmt1(x)));
  const range = `${fmt1(low)} - ${fmt1(high)}`;
  if (!isToday && target.easy) {
    // A rest day's range is a ceiling: less is what it asked for.
    return `This was a rest day: up to ${fmt1(high)}. You reached ${fmt1(strain.value)}, ${at <= high ? "within" : "above"} it.`;
  }
  if (!isToday) {
    const where = at < low ? "below" : at <= high ? "inside" : "above";
    return `Your target was ${range}. You reached ${fmt1(strain.value)}, ${where} it.`;
  }
  const red = row?.recovery?.value != null && row.recovery.value < 34;
  if (at > high) {
    return target.easy || red
      ? `Today called for rest, and you are past ${fmt1(high)}. Take it easy from here and prioritise sleep tonight.`
      : "You are past today’s target. Prioritise sleep tonight to recover.";
  }
  if (target.easy === "illness") return `Your vitals or your journal point to illness. Rest today: up to ${fmt1(high)} is plenty, and there’s no need to reach it.`;
  if (target.easy === "red") {
    // Only a full hold stops at the average day; a partial one, or the 4.0 floor, can sit above it.
    const average = target.hold === 1 && target.high > strainTargetConfig.min + 0.05;
    return `Your body needs rest today. ${average ? "No more than your average day: keep" : "Keep"} strain under ${fmt1(high)}.`;
  }
  if (red) return `Your body needs rest today. Keep strain between ${range.replace(" - ", " and ")}.`;
  if (at < low) {
    if ((target.hold ?? 0) >= MOSTLY_HELD) return `Your Recovery is on the low side, so today’s target is a light ${range}. You are at ${fmt1(strain.value)}; less is fine too.`;
    // Strain is logarithmic, so the same gap takes far longer higher up: work it out in load.
    const trimp = (s: number) => strainToTrimp(effortFromStrainScale(s));
    const minutes = Math.max(5, Math.round((trimp(low) - trimp(strain.value)) / ZONE2_LOAD / 5) * 5);
    const lead = `Your target today is ${range}. You are at ${fmt1(strain.value)}`;
    if (minutes > COACH_MAX_MIN) return `${lead}. Reaching it would take over ${COACH_MAX_MIN / 60} hours in heart rate zone 2, so there’s no need to chase it today.`;
    return `${lead}, so about ${minutes} minutes in heart rate zone 2 would put you in range.`;
  }
  return `You are inside today’s target of ${range}. More strain from here adds load faster than benefit.`;
}

export const zoneBounds = (lower: number[]): ZoneRow[] =>
  lower.map((min, i) => ({ zone: i + 1, label: ZONE_NAMES[i], min: Math.round(min), max: i < lower.length - 1 ? Math.round(lower[i + 1]) - 1 : null, seconds: 0 }));

/** Load from walking below zone 1, TRIMP, worth a line under the zones. */
const WALK_NOTE_TRIMP = 2;

/** How the day's zones are set, under the zone rows. */
export function zoneNote(row: DayRow | undefined, ctx: QueryCtx, load?: { trimp?: number | null; seconds?: number[] }) {
  const base = `Zones on your heart-rate reserve: resting ${Math.round(row?.s1?.restingHr ?? 0)} to max ${row?.s1?.maxHr ?? ctx.profile.maxHr} bpm.`;
  // Load the zones don't explain is brisk walking under zone 1 (version 65).
  const inZones = (load?.seconds ?? []).reduce((a, s, i) => a + (s / 60) * (i + 1), 0);
  return (load?.trimp ?? 0) - inZones >= WALK_NOTE_TRIMP ? `${base} Brisk walking below zone 1 adds Strain without zone time.` : base;
}

export function zoneRows(row: DayRow | undefined, seconds = row?.s1?.zoneSeconds): Metric<ZoneRow[]> {
  const s1 = row?.s1;
  if (!s1 || s1.hrCount === 0 || !seconds) return none(hrReason(s1 ?? null));
  return ok(zoneBounds(s1.zoneLower).map((z, i) => ({ ...z, seconds: Math.round(seconds[i]) })));
}

/** Intraday HR for the day, or for [from, to) unix seconds (an activity window). */
export async function hrChart(ctx: QueryCtx, row: DayRow | undefined, day: string, isToday: boolean, from?: number, to?: number): Promise<Metric<HrChart>> {
  if (!row?.s1 || row.s1.hrCount === 0) return none("band_not_worn");
  const [series, exs] = await Promise.all([loadSeries(ctx, day, "hr"), exercisesBetween(ctx, day, day)]);
  return hrChartOf(ctx, row, day, isToday, series, exs, from, to);
}

/** hrChart() with the day's "hr" series and exercises already loaded. */
export function hrChartOf(
  ctx: QueryCtx,
  row: DayRow | undefined,
  day: string,
  isToday: boolean,
  series: (number | null)[] | null,
  dayExs: ExerciseRow[],
  from?: number,
  to?: number,
): Metric<HrChart> {
  const s1 = row?.s1;
  if (!s1 || s1.hrCount === 0) return none("band_not_worn");
  const start = dayStartOf(ctx, day);
  const fromM = from == null ? 0 : Math.floor((from - start) / 60);
  const toM = to == null ? Infinity : Math.ceil((to - start) / 60);
  const points = minutePoints(series, start, from == null ? 2 : 1, fromM, toM);
  if (!points.some((p) => finite(p.v))) return none("insufficient_hr_data");
  const spans = daySpansOf(row, start, dayExs);
  return ok({
    points,
    zones: zoneBounds(s1.zoneLower),
    // An activity window marks only its workouts, not sleep or a neighbouring session caught in the padding.
    spans: from == null ? spans : spans.filter((x) => x.kind === "workout" && x.end > ms(from) && x.start < ms(to!)),
    now: isToday && from == null && s1.lastHrTs != null ? ms(s1.lastHrTs) : null,
  });
}
