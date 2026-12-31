import { and, eq, inArray } from "drizzle-orm";
import { sleepAwakenings, sleepSegments } from "../db/schema";
import { readHr, readTenths } from "../samples";
import { restorativeTargets } from "@/core/scoring/sleep";
import { addDays, fractionalYears, localMinutes, type Zone } from "../time";
import {
  type DayRow,
  finite,
  fromReason,
  loadDays,
  maybe,
  ms,
  none,
  ok,
  planVM,
  priorStats,
  type QueryCtx,
  sleepMetric,
  todayOf,
  vitalReason,
  trendPoints,
} from "./common";
import type { KeyStat, Metric, NightSeries, SleepStatus, SleepVM, TimePoint } from "./types";

type Stage = "awake" | "rem" | "light" | "deep";
const STAGE_ROWS: { stage: Stage; label: string; typical: [number, number] }[] = [
  { stage: "awake", label: "Awake", typical: [5, 10] },
  { stage: "rem", label: "REM", typical: [20, 25] },
  { stage: "light", label: "Light", typical: [45, 55] },
  { stage: "deep", label: "Deep", typical: [13, 23] },
];

/**
 * The stage rows' typical ranges and the restorative status for an exact age: deep and REM scale with the score's
 * targets (version 43, audit S8), so from 40 to 60 they ease down with the age-typical decline; under 40, as listed.
 */
function ageScaled(ageYears: number | null) {
  const t = restorativeTargets(ageYears);
  const base = restorativeTargets(null);
  const deep = t.deep / base.deep;
  const rem = (t.restorative - t.deep) / (base.restorative - base.deep);
  const scale = ([lo, hi]: [number, number], k: number): [number, number] => [Math.round(lo * k), Math.round(hi * k)];
  return {
    rows: STAGE_ROWS.map((r) => (r.stage === "deep" ? { ...r, typical: scale(r.typical, deep) } : r.stage === "rem" ? { ...r, typical: scale(r.typical, rem) } : r)),
    restorative: t.restorative / base.restorative,
  };
}

const status = (v: number | null | undefined, optimal: number, sufficient: number): SleepStatus | undefined =>
  !finite(v) ? undefined : v >= optimal ? "optimal" : v >= sufficient ? "sufficient" : "poor";

const hoursPct = (r: DayRow) => {
  const m = r.sleep?.main;
  return m && r.sleep ? (m.asleepMin / (r.sleep.needHours * 60)) * 100 : null;
};
const efficiencyPct = (r: DayRow) => (r.sleep?.main ? r.sleep.main.efficiency * 100 : null);
const restorativePct = (r: DayRow) => {
  const m = r.sleep?.main;
  return m && m.asleepMin > 0 && m.deepMin != null && m.remMin != null ? ((m.deepMin + m.remMin) / m.asleepMin) * 100 : null;
};

/** Under the Sleep Performance dial for a main sleep without stages (scoring version 31). */
export const UNSTAGED_USUAL = "No sleep stages last night: restorative sleep counted at your usual.";
export const UNSTAGED_OMITTED = "No sleep stages last night: scored on duration, efficiency and consistency.";

/** Sleep `/sleep` for `day` (spec §7.5). */
export async function getSleep(day: string, ctx: QueryCtx): Promise<SleepVM> {
  const today = todayOf(ctx);
  const isToday = day === today;
  const rows = await loadDays(ctx, addDays(day, -181), day);
  const row = rows.get(day);
  const s = row?.sleep ?? null;
  const main = s?.main ?? null;
  const performance = sleepMetric(row, isToday);
  const noNight = performance.value == null ? performance.reason ?? "no_data" : null;
  const reason = noNight ?? "no_data";

  const aged = ageScaled(fractionalYears(ctx.profile.birthDate, day));
  const stat = (key: string, label: string, pick: (r: DayRow) => number | null | undefined, unit: string | undefined, st?: (v: number | null | undefined) => SleepStatus | undefined, r = reason): KeyStat => {
    const v = row ? pick(row) : null;
    const { mean, sd } = priorStats(rows, day, pick);
    const sv = st?.(v);
    return { key, label, metric: maybe(v, r), ...(unit && { unit }), average: mean, ...(sd !== undefined && { sd }), direction: "up", ...(sv && { status: sv }) };
  };
  const summary = [
    stat("hours", "Hours vs. usual need", hoursPct, "%", (v) => status(v, 85, 70)),
    stat("consistency", "Sleep consistency", (r) => r.sleep?.consistency, "%", (v) => status(v, 80, 70), main ? "calibrating" : reason),
    stat("efficiency", "Sleep efficiency", efficiencyPct, "%", (v) => status(v, 85, 75)),
    stat("restorative", "Restorative sleep", restorativePct, "%", (v) => status(v, 40 * aged.restorative, 30 * aged.restorative)),
  ];

  // Last night's need is the plan made the evening before.
  const prevPlan = rows.get(addDays(day, -1))?.sleepPlanner;
  const hoursVsNeed: SleepVM["hoursVsNeed"] =
    !main || !s
      ? fromReason(noNight, isToday)
      : prevPlan && prevPlan.reason === null
        ? ok({ asleepMin: main.asleepMin, needMin: prevPlan.needMin, parts: prevPlan.parts, calibrating: false })
        : ok({ asleepMin: main.asleepMin, needMin: s.needHours * 60, parts: { baselineMin: s.needHours * 60, strainMin: 0, debtMin: 0, napMin: 0, napAsleepMin: 0 }, calibrating: true });

  const prior = priorStats(rows, day, (r) => r.sleep?.main?.asleepMin);
  const hours: SleepVM["hours"] = main
    ? ok({ asleepMin: main.asleepMin, average: prior.mean, ...(prior.sd !== undefined && { sd: prior.sd }) })
    : fromReason(noNight, isToday);

  const details = [
    { ...stat("timeInBed", "Time in bed", (r) => r.sleep?.main?.inBedMin, "min"), direction: "neutral" as const },
    { ...stat("wakeEvents", "Wake events", (r) => r.sleep?.main?.wakeEvents, undefined), direction: "down" as const },
    // Fitbit's brief awakenings, too short to stage as awake (version 35): shown, not scored.
    { ...stat("disturbances", "Disturbances", (r) => r.sleep?.main?.disturbances, undefined), direction: "down" as const },
    { ...stat("resp", "Respiratory rate", (r) => r.metrics?.respBpm, "rpm", undefined, vitalReason(row, isToday)), direction: "neutral" as const },
    { ...stat("debt", "Sleep debt", (r) => (r.sleep?.main || r.sleep?.awakeAllNight ? r.sleep.debtMin : null), "min"), direction: "down" as const },
  ];

  const plan = planVM(ctx, row, isToday);
  const [stages, nightHr, nightHrv, nightSpo2] = await Promise.all([
    stagesOf(ctx, row, noNight, day),
    main ? nightHrOf(ctx, main.start, main.end) : fromReason<never>(noNight, isToday),
    main ? nightSeriesOf(ctx, "hrv", main.start, main.end) : fromReason<never>(noNight, isToday),
    main ? nightSeriesOf(ctx, "spo2", main.start, main.end) : fromReason<never>(noNight, isToday),
  ]);
  return {
    day,
    isToday,
    performance,
    performanceNote: s?.restorative === "usual" ? UNSTAGED_USUAL : s?.restorative === "omitted" ? UNSTAGED_OMITTED : null,
    summary,
    insight: insightOf(rows, day, ctx.timeZone),
    stages,
    hours,
    nightHr,
    nightHrv,
    nightSpo2,
    hoursVsNeed,
    details,
    debtTrend: {
      points: trendPoints(rows, day, (r) => (r.sleep?.main || r.sleep?.awakeAllNight ? r.sleep.debtMin / 60 : null)),
    },
    planner: plan.value ? ok({ ...plan.value, weekdayWake: !plan.value.weekend }) : (plan as Metric<never>),
  };
}

async function stagesOf(ctx: QueryCtx, row: DayRow | undefined, noNight: SleepVM["performance"]["reason"], day: string): Promise<SleepVM["stages"]> {
  const main = row?.sleep?.main;
  if (!main) return none(noNight ?? "no_data");
  if (!main.staged) return null;
  const g = sleepSegments;
  const a = sleepAwakenings;
  // A night joined from pieces (version 53): every piece's stages, and each gap between them awake.
  const ids = main.parts?.map((p) => p.id) ?? [main.id];
  const [segRows, wakeRows] = await Promise.all([
    ctx.db
      .select({ stage: g.stage, startTs: g.startTs, endTs: g.endTs })
      .from(g)
      .where(and(eq(g.userId, ctx.userId), inArray(g.sessionId, ids)))
      .orderBy(g.startTs),
    ctx.db
      .select({ stage: a.stage, startTs: a.startTs, endTs: a.endTs })
      .from(a)
      .where(and(eq(a.userId, ctx.userId), inArray(a.sessionId, ids)))
      .orderBy(a.startTs),
  ]);
  const parts = main.parts ?? [];
  const gaps = parts.slice(1).flatMap((p, i) => (p.start > parts[i].end ? [{ stage: "awake" as const, startTs: parts[i].end, endTs: p.start }] : []));
  const segments = [...segRows, ...gaps].sort((x, y) => x.startTs - y.startTs).map((g) => ({ stage: g.stage, start: ms(g.startTs), end: ms(g.endTs) }));
  const awakenings = wakeRows.map((w) => ({ stage: w.stage, start: ms(w.startTs), end: ms(w.endTs) }));
  const minutes: Record<Stage, number> = { awake: main.awakeMin, rem: main.remMin ?? 0, light: main.lightMin ?? 0, deep: main.deepMin ?? 0 };
  const total = minutes.awake + minutes.rem + minutes.light + minutes.deep;
  return ok({
    bed: ms(main.start),
    wake: ms(main.end),
    segments,
    rows: ageScaled(fractionalYears(ctx.profile.birthDate, day)).rows.map((r) => ({ ...r, minutes: minutes[r.stage], pct: total > 0 ? (minutes[r.stage] / total) * 100 : 0 })),
    awakenings,
  });
}

/** Fitbit's sampling: HRV about every 5 minutes asleep, SpO2 about every minute. A gap is over 3 cadences. */
const NIGHT_CADENCE_S = { hrv: 300, spo2: 60 } as const;
/** Fewer samples than this is too thin to draw. */
const NIGHT_MIN_POINTS = 6;

/**
 * The main sleep's overnight HRV or SpO2 samples (version 35), clipped to [start, end] with no padding: the band
 * also takes the odd daytime SpO2 spot check, which isn't part of the night. Points as sampled, with a null where the
 * band missed more than 3 cadences; low and high are actual samples; median is Fitbit's nightly HRV (checked against
 * Google's daily value on 6 of 6 of the owner's nights).
 */
export async function nightSeriesOf(ctx: QueryCtx, kind: "hrv" | "spo2", start: number, end: number): Promise<NightSeries> {
  const samples = await readTenths(ctx.db, kind, ctx.userId, start, end + 1);
  if (samples.length < NIGHT_MIN_POINTS) return none("no_data");
  const gap = 3 * NIGHT_CADENCE_S[kind];
  const points: TimePoint[] = [];
  samples.forEach((s, i) => {
    if (i > 0 && s.ts - samples[i - 1].ts > gap) points.push({ t: ms(samples[i - 1].ts + NIGHT_CADENCE_S[kind]), v: null });
    points.push({ t: ms(s.ts), v: s.v });
  });
  const pick = (better: (a: number, b: number) => boolean) => samples.reduce((m, s) => (better(s.v, m.v) ? s : m));
  const low = pick((a, b) => a < b);
  const high = pick((a, b) => a > b);
  const sorted = samples.map((s) => s.v).sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  const median = sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
  return ok({ bed: ms(start), wake: ms(end), points, low: { t: ms(low.ts), v: low.v }, high: { t: ms(high.ts), v: high.v }, median });
}

const HR_PAD_S = 15 * 60;

/** Per-minute mean HR over the sleep [start, end) (unix seconds) plus 15 minutes each side; empty minutes are null. */
export async function nightHrOf(ctx: QueryCtx, start: number, end: number): Promise<SleepVM["nightHr"]> {
  const from = Math.floor((start - HR_PAD_S) / 60) * 60;
  const to = end + HR_PAD_S;
  const sums = new Map<number, { sum: number; n: number }>();
  for (const { ts, bpm } of await readHr(ctx.db, ctx.userId, from, to)) {
    const m = Math.floor(ts / 60) * 60;
    const a = sums.get(m) ?? { sum: 0, n: 0 };
    a.sum += bpm;
    a.n++;
    sums.set(m, a);
  }
  const rows = [...sums].map(([m, a]) => ({ m, bpm: Math.round(a.sum / a.n) }));
  const byMin = new Map(rows.map((r) => [r.m, r.bpm]));
  const points: TimePoint[] = [];
  for (let m = from; m < to; m += 60) points.push({ t: ms(m), v: byMin.get(m) ?? null });
  // Under a third of the night's minutes is too thin to draw honestly.
  const inNight = rows.filter((r) => r.m + 60 > start && r.m < end).length;
  if (inNight < (end - start) / 180) return none("insufficient_hr_data");
  return ok({ bed: ms(start), wake: ms(end), points });
}

/** Bedtime as minutes from midnight, evening negative. */
const bedMin = (start: number, tz: Zone) => {
  const m = localMinutes(start, tz);
  return m > 720 ? m - 1440 : m;
};

const USUAL_MIN_NIGHTS = 3;

export function insightOf(rows: Map<string, DayRow>, day: string, tz: Zone): string | null {
  const row = rows.get(day);
  const perf = row?.sleep?.performance;
  const main = row?.sleep?.main;
  if (!finite(perf) || !main) return null;
  const word = perf >= 85 ? "optimal" : perf >= 70 ? "sufficient" : "poor";
  // Too little sleep comes first: no bedtime habit matters more (version 58).
  const short = Math.round(row.sleep!.needHours * 60 - main.asleepMin);
  if (short > row.sleep!.needHours * 60 * 0.15) {
    const by = short < 60 ? `${short} minutes` : short % 60 ? `${Math.floor(short / 60)} h ${short % 60} min` : `${short / 60} h`;
    return `Your sleep was ${word}. You slept ${by} less than you needed; an earlier night helps.`;
  }
  const prior: number[] = [];
  for (let k = 1; k <= 14; k++) {
    const m = rows.get(addDays(day, -k))?.sleep?.main;
    if (m) prior.push(bedMin(m.start, tz));
  }
  prior.sort((a, b) => a - b);
  // A usual bedtime takes a few nights.
  const usual = prior.length >= USUAL_MIN_NIGHTS ? prior[Math.floor(prior.length / 2)] : null;
  const shift = usual == null ? 0 : bedMin(main.start, tz) - usual;
  const consistency = row?.sleep?.consistency;
  if (Math.abs(shift) >= 45) {
    const went = `ou went to bed ${Math.abs(Math.round(shift))} minutes ${shift > 0 ? "later" : "earlier"} than usual`;
    // Consistency already optimal (80, as its row says) is nothing to win.
    return finite(consistency) && consistency >= 80 ? `Your sleep was ${word}. Y${went}, but your schedule is still steady.` : `Your sleep was ${word}. Consistency is the easiest win: y${went}.`;
  }
  if (finite(consistency) && consistency < 70) return `Your sleep was ${word}. Keeping a steadier bedtime and wake time would lift your consistency.`;
  if (usual == null) return `Your sleep was ${word}. You slept close to your need.`;
  return `Your sleep was ${word}. You kept to your usual schedule and slept close to your need.`;
}
