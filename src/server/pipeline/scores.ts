// Stage 2's per-day scorers, one per daily_scores column. Each reads the day and the fold (state built
// from earlier days only) and returns its row; the few that feed later days push onto the fold.
// stage2.ts calls them in a fixed order, which the pushes depend on.
import type { ReasonCode } from "@/lib/reasons";
import { addDays, fractionalYears, localMidnight, localMinutes, wholeYears, type Zone, utcOffsetS } from "../time";
import { deviation, illnessWardZ, isTrusted, isUsable, nextHold, noHold, sigma, zSigma } from "@/core/scoring/baselines";
import { chargeDrivers, type ChargeDriver } from "@/core/scoring/drivers";
import { forecast as recoveryForecast } from "@/core/scoring/forecast";
import { evaluateWithTrainingLoad, type ReadinessDay } from "@/core/scoring/readiness";
import { standardConfig } from "@/core/scoring/trainingLoad";
import { gatedRecovery, minBaselineNights, personalSleepCentre } from "@/core/scoring/recovery";
import { allNighterConfig, awakeAllNight, creditedSleepMin, hypnogramMetrics, heldNeedHours, ledger, minNeedNights, minUsualRestorativeNights, personalizedNeedHours, rest, restorativeScore, usualRestorativeNights } from "@/core/scoring/sleep";
import { percentile, toStrainScale } from "@/core/scoring/strain";
import { foldDaytimeBaseline, gateStillMedian, noStillGate } from "@/core/scoring/stressBase";
import type { BaselineState } from "@/core/scoring/types";
import { bankUntil, energyBank } from "@/core/algorithms/energyBank";
import { currentVo2max, fitnessLevel } from "@/core/algorithms/fitnessLevel";
import { healthMonitor, healthMonitorConfig, illnessRaised, type HealthMonitorDay, type VitalKey } from "@/core/algorithms/healthMonitor";
import { healthspan, healthspanConfig, STRENGTH_TYPES, type HealthspanDay } from "@/core/algorithms/healthspan";
import type { OutcomeDay } from "@/core/algorithms/journalImpact";
import type { ReportDay } from "@/core/algorithms/reports";
import { sleepPlan } from "@/core/algorithms/sleepPlanner";
import { nightCovered, sleepRegularityIndex, sriConsistency, sriDisplay } from "@/core/algorithms/sleepRegularity";
import { strainTarget } from "@/core/algorithms/strainTarget";
import { hardOrLateWorkout, isLate, seenLoad, typicalSession } from "@/core/scoring/load";
import { stepsMissing, stress, stressConfig } from "@/core/algorithms/stress";
import { type Data, r1, round, type Segment, type Session, touching } from "./data";
import type {
  BaselineSummary,
  EnergyBankRow,
  FitnessRow,
  HealthMonitorRow,
  HealthspanRow,
  PipelineOptions,
  RecoveryRow,
  RestingSource,
  SleepPlannerRow,
  SleepRow,
  Stage1Activity,
  Stage1Day,
  StrainTargetRow,
  StressRow,
  TrainingLoadRow,
} from "./types";

/** A day's stage-1 results as stage 2 reads them back, with the recovery it showed last run. */
export type Cached = { s1: Stage1Day; activities: Stage1Activity[]; sessionRhr: number | null; recovery: RecoveryRow | null };

/** What stage 2 reads once, besides `Data`. */
export type Inputs = {
  cached: Map<string, Cached>;
  /** Per-minute series, loaded a batch of days at a time by stage 2 (only the day being scored is ever asked for). */
  stillHr: Pick<Map<string, (number | null)[]>, "get">;
  loadSeries: Pick<Map<string, (number | null)[]>, "get">;
  /** Steps per minute. */
  stepSeries: Pick<Map<string, (number | null)[]>, "get">;
  segments: Map<string, Segment[]>;
  /** Brief awakenings per sleep session id (version 35); a staged session without an entry had none. */
  awakenings: Map<string, number>;
  tagOn: (day: string, tag: string) => boolean;
};

/** A night's two resting-HR readings, kept apart so each series has its own history (version 35). */
type RestingPair = { sleepHr: number | null; dailyRhr: number | null };

/** State folded over the days before the current one (baselines before today's fold). */
export type Fold = ReturnType<typeof newFold>;
export const newFold = () => ({
  hrvB: null as BaselineState | null,
  rhrB: null as BaselineState | null,
  /** Fitbit's non-REM heart rate, its own baseline (version 35): never folded with Google's daily resting HR. */
  sleepHrB: null as BaselineState | null,
  respB: null as BaselineState | null,
  skinB: null as BaselineState | null,
  nights: [] as { day: string; hours: number }[],
  /** Tonight's sleep need as last set by the planner (version 40): it rises at once and falls slowly (heldNeedHours). */
  need: null as number | null,
  /** Wake days whose night was spent awake (version 25's awakeAllNight): they cover their SRI period (version 44). */
  awakeDays: new Set<string>(),
  ledgerSeries: [] as [string, number | null][],
  readinessRows: [] as (ReadinessDay & RestingPair)[],
  monitorRows: [] as (HealthMonitorDay & RestingPair)[],
  hsRows: [] as HealthspanDay[],
  outcomes: [] as OutcomeDay[],
  recoveries: [] as number[],
  /** The day of each score in `recoveries`. */
  recoveryDays: [] as string[],
  /** Each prior night's sleepPerf (0–1; Sleep Performance, else efficiency), oldest first, for the personal sleep
   * centre. Pushed whether or not Recovery could score that night. */
  sleepPerfs: [] as number[],
  /** Each staged main sleep's restorative component (0–100), oldest first, for unstaged nights (version 31). */
  restoratives: [] as number[],
  /** The illness hold's run of illness-ward nights and how many of it were held (version 30). */
  hold: noHold,
  /** Each prior day's median still-minute HR (stress().stillMedianHr), oldest first; null when gated out. */
  stillMedians: [] as (number | null)[],
  /** The current run of days gated out of the stress baseline (version 50). */
  stillGate: noStillGate,
  reportRows: [] as ReportDay[],
  wakeNights: [] as { day: string; wakeMin: number; efficiency: number | null }[],
});

/** One day's inputs. */
export type Day = ReturnType<typeof dayOf>;
export function dayOf(data: Data, inputs: Inputs, day: string, opts: PipelineOptions) {
  const cache = inputs.cached.get(day)!;
  const mainSession = data.mainOf.get(day);
  // A night joined from pieces (version 53) reads every piece's stages, with each gap between them awake.
  const ids = mainSession?.parts?.map((p) => p.id) ?? (mainSession ? [mainSession.id] : []);
  const segments = ids.flatMap((id) => inputs.segments.get(id) ?? []);
  const parts = mainSession?.parts ?? [];
  const gaps = parts.slice(1).flatMap((p, i) =>
    p.startTs > parts[i].endTs ? [{ sessionId: mainSession!.id, startTs: parts[i].endTs, endTs: p.startTs, stage: "awake" as const }] : [],
  );
  const main = mainSession
    ? nightOf(mainSession, segments.length ? [...segments, ...gaps] : undefined, ids.reduce((a, id) => a + (inputs.awakenings.get(id) ?? 0), 0))
    : null;
  return {
    day,
    start: data.dayStart(day),
    end: data.dayStart(addDays(day, 1)),
    dm: data.metrics.get(day),
    cache,
    s1: cache.s1,
    worn: cache.s1.hrCount > 0,
    mainSession,
    /** The person woke by another clock than the profile's (a traveller, version 74): Google's day isn't this one. */
    otherClock: mainSession?.utcOffsetS != null && mainSession.utcOffsetS !== utcOffsetS(mainSession.endTs, opts.timeZone),
    main,
    naps: (data.sessionsByDay.get(day) ?? [])
      .filter((s) => s !== mainSession && !s.isMain && !data.joinedIds.has(s.id))
      .map((s) => ({ id: s.id, start: s.startTs, end: s.endTs, asleepMin: s.asleepMin ?? 0 })),
    // Whole years for the planner's in-bed cap; the sleep need floor (version 42), healthspan and fitness
    // take the fraction.
    age: { whole: wholeYears(opts.profile.birthDate, day), years: fractionalYears(opts.profile.birthDate, day) },
  };
}

const summarize = (s: BaselineState | null): BaselineSummary =>
  s && { mean: s.baseline, sd: sigma(s), status: s.status, nValid: s.nValid };

const partsOf = (s: Session) => (s.parts ? { parts: s.parts.map((p) => ({ id: p.id, start: p.startTs, end: p.endTs })) } : {});

function nightOf(main: Session, segments: Segment[] | undefined, awakenings: number): NonNullable<SleepRow["main"]> {
  const staged = main.stagesStatus === "SUCCEEDED" && !!segments?.length;
  const inBedS = Math.max(0, main.endTs - main.startTs);
  if (staged) {
    const h = hypnogramMetrics({
      start: main.startTs,
      end: main.endTs,
      stages: segments!.map((g) => ({ start: g.startTs, end: g.endTs, stage: g.stage })),
    });
    return {
      id: main.id,
      start: main.startTs,
      end: main.endTs,
      processed: main.processed,
      staged,
      inBedMin: h.tibS / 60,
      asleepMin: h.tstS / 60,
      awakeMin: (h.tibS - h.tstS) / 60,
      deepMin: h.deepMin,
      remMin: h.remMin,
      lightMin: h.lightMin,
      efficiency: h.efficiency,
      wakeEvents: h.disturbances,
      disturbances: awakenings,
      ...partsOf(main),
    };
  }
  const asleepMin = main.asleepMin ?? 0;
  return {
    id: main.id,
    start: main.startTs,
    end: main.endTs,
    processed: main.processed,
    staged,
    inBedMin: inBedS / 60,
    asleepMin,
    awakeMin: main.awakeMin ?? Math.max(0, inBedS / 60 - asleepMin),
    deepMin: main.deepMin,
    remMin: main.remMin,
    lightMin: main.lightMin,
    efficiency: inBedS > 0 ? Math.min(1, (asleepMin * 60) / inBedS) : 0,
    wakeEvents: null,
    disturbances: null,
    ...partsOf(main),
  };
}

// ── Sleep ────────────────────────────────────────────────────────────────────

export function scoreSleep(data: Data, inputs: Inputs, f: Fold, d: Day, tz: Zone): SleepRow {
  const { day, main, naps, mainSession } = d;
  const recentNights = f.nights.slice(-28).map((n) => n.hours);
  // This morning's need is the one last night's plan used (version 40); before any plan, the median of earlier nights.
  const needHours = f.need ?? personalizedNeedHours(recentNights, d.age.years);
  // Before the SRI: tonight's period is covered by a night spent awake too (version 44).
  const awake = !mainSession && wasAwakeAllNight(data, f, d);
  if (awake) f.awakeDays.add(day);
  const sri = sleepRegularity(data, f, day, tz);
  const consistency = sriConsistency(sri);
  // A night without stages takes your usual restorative component, the median of recent staged nights (version 31);
  // scoring deep and REM as 0 cost 9–16 points.
  const staged = main != null && main.deepMin != null && main.remMin != null;
  const recentRestorative = f.restoratives.slice(-usualRestorativeNights).sort((a, b) => a - b);
  const usualRestorative = recentRestorative.length >= minUsualRestorativeNights ? percentile(recentRestorative, 50) : null;
  const performance =
    main && main.asleepMin > 0
      ? rest(main.asleepMin * 60, main.efficiency, staged ? main.deepMin! * 60 : null, staged ? main.remMin! * 60 : null, needHours, consistency, { usualRestorative, ageYears: d.age.years })
      : null;
  if (main && staged && main.asleepMin > 0) f.restoratives.push(restorativeScore(main.deepMin! * 60, main.remMin! * 60, main.asleepMin * 60, d.age.years));
  const restorative: SleepRow["restorative"] = performance == null ? null : staged ? "measured" : usualRestorative != null ? "usual" : "omitted";
  // A piece joined to a night (version 53) is already in that night's asleep minutes.
  const yesterdayNaps = (data.sessionsByDay.get(addDays(day, -1)) ?? []).filter((s) => !s.isMain && !data.joinedIds.has(s.id));
  const creditedMin = creditedSleepMin(main?.asleepMin ?? null, yesterdayNaps.reduce((a, s) => a + (s.asleepMin ?? 0), 0), { awakeAllNight: awake });
  f.ledgerSeries.push([day, creditedMin]);
  const debtMin = ledger(f.ledgerSeries, needHours).magnitudeMin;
  const reason: ReasonCode | null = !mainSession
    ? awake
      ? "no_sleep"
      : "band_not_worn"
    : !mainSession.processed
      ? "awaiting_sleep_sync"
      : performance == null
        ? "no_data"
        : null;
  return {
    reason,
    main,
    naps,
    performance,
    needHours,
    needNights: Math.min(recentNights.length, 28),
    restorative,
    awakeAllNight: awake,
    creditedMin,
    debtMin,
    sri,
    consistency: sri == null ? null : sriDisplay(sri),
  };
}

/**
 * Whether last night was spent awake (version 25): no sleep session of any kind touched 00:00–06:00 and the night's
 * core shows the band worn, HR above resting and steps. Resting HR is the usable RHR baseline (the day's own may come
 * from the awake night itself), else the day's.
 */
function wasAwakeAllNight(data: Data, f: Fold, d: Day): boolean {
  const from = d.start;
  const to = d.start + allNighterConfig.nightMinutes * 60;
  const sessions = [...(data.sessionsByDay.get(addDays(d.day, -1)) ?? []), ...(data.sessionsByDay.get(d.day) ?? [])];
  return awakeAllNight({
    night: d.s1.night,
    restingHr: f.rhrB && isUsable(f.rhrB) ? f.rhrB.baseline : d.s1.restingHr,
    sessionOverlapsNight: sessions.some((s) => s.startTs < to && s.endTs > from),
  });
}

/** SRI over the 7 nights ending on D: noon-to-noon periods, so tonight's sleep never counts toward today. */
function sleepRegularity(data: Data, f: Fold, day: string, tz: Zone): number | null {
  const noon = (d: string) => localMidnight(d, tz) + 12 * 3600;
  const sessions = [];
  for (let k = -7; k <= 0; k++) {
    for (const s of data.sessionsByDay.get(addDays(day, k)) ?? []) sessions.push({ start: s.startTs, end: s.endTs });
  }
  // A period is covered when we know how its night went: a main sleep overlaps it, or its night (wake day D − 6 + k)
  // was spent awake (version 44; it was 720+ minutes with heart rate, which night-only wearers never reach).
  const mains: { start: number; end: number }[] = [];
  for (let k = -7; k <= 1; k++) {
    const m = data.mainOf.get(addDays(day, k));
    if (m) mains.push({ start: m.startTs, end: m.endTs });
  }
  const noons = Array.from({ length: 8 }, (_, k) => noon(addDays(day, k - 7)));
  const covered = Array.from({ length: 7 }, (_, k) => nightCovered(noons[k], noons[k + 1], mains, f.awakeDays.has(addDays(day, k - 6))));
  return sleepRegularityIndex(sessions, noons[0], covered, noons);
}

// ── Resting HR: which reading, against which baseline (version 35) ──

/**
 * The night's resting HR and the baseline to compare it with. Fitbit's non-REM heart rate (about 6 bpm under Google's
 * daily resting HR on the owner's nights) has its own baseline and is used once that baseline is trusted (14 nights),
 * or as soon as it is usable when Google's has no usable baseline either. Otherwise Google's daily value against the
 * resting-HR baseline. One value, one baseline: the two series never mix.
 * Version 39 (audit R10): Pulse's session estimate (the lowest 5 minutes of sleep, 8.6 ± 1.7 bpm under Google's value
 * on the owner's nights) no longer stands in for a missing Google value. Such a night uses the sleeping HR if its
 * baseline is usable, else no resting-HR term (Recovery's missing-input scale keeps it calm).
 */
export function restingPair(f: Pick<Fold, "rhrB" | "sleepHrB">, d: Pick<Day, "dm">) {
  const sleepHr = d.dm?.nonRemHrBpm ?? null;
  const dailyRhr = d.dm?.rhrBpm ?? null;
  const sB = f.sleepHrB;
  const sleepUsable = sleepHr != null && !!sB && isUsable(sB);
  const dailyUsable = !!f.rhrB && isUsable(f.rhrB);
  if (sleepUsable && (isTrusted(sB!) || !dailyUsable || dailyRhr == null)) {
    return { rhr: sleepHr, baseline: sB, source: "sleep" as RestingSource, sleepHr, dailyRhr };
  }
  if (dailyRhr != null) return { rhr: dailyRhr, baseline: f.rhrB, source: "daily" as RestingSource, sleepHr, dailyRhr };
  return { rhr: null, baseline: f.rhrB, source: null, sleepHr, dailyRhr };
}

/** A history of nights with `rhr` set to the series tonight is scored on (never a mix of the two). */
const onSeries = <R extends RestingPair & { rhr?: number | null }>(rows: R[], source: RestingSource | null | undefined): R[] =>
  rows.map((r) => ({ ...r, rhr: source === "sleep" ? r.sleepHr : r.dailyRhr }));

// ── Recovery (forecast filled in by forecastOf, once tonight's plan exists) ──

export function scoreRecovery(f: Fold, d: Day, sleep: SleepRow): RecoveryRow {
  const { dm, mainSession, main } = d;
  const { hrvB, respB, skinB } = f;
  const hrv = dm?.hrvMs ?? null;
  // Version 35: Fitbit's non-REM heart rate against its own baseline once established, else Google's daily resting HR
  // (Pulse's sleep-session estimate on days Google has none) against the resting-HR baseline.
  const pair = restingPair(f, d);
  const { rhr, baseline: rhrB } = pair;
  const resp = dm?.respBpm ?? null;
  const skinTempDev = skinDeviation(d, skinB);
  // The spread of the same baseline the deviation is from (version 63).
  const skinTempSd = dm?.tempBaselineC != null ? dm.tempSdC : skinB && isUsable(skinB) ? zSigma(skinB) : null;
  // A session with no sleep in it is a sync artefact, not a night at 0 (version 75; it cost 41 points).
  const sleepPerf = sleep.performance != null ? sleep.performance / 100 : main && main.asleepMin > 0 ? main.efficiency : null;
  // Your usual night from the prior nights only (0.85 until 7 exist); today's joins after scoring.
  const sleepCentre = personalSleepCentre(f.sleepPerfs);
  // Version 30: the second and later nights of an illness-ward run are held out of the baselines (folded in stage 2)
  // and the sleep centre, so a sickness isn't absorbed into "normal".
  const { hold: heldBaseline, ...hold } = nextHold(f.hold, illnessWardZ(hrv, rhr, hrvB, rhrB));
  f.hold = hold;
  if (sleepPerf != null && !heldBaseline) f.sleepPerfs.push(sleepPerf);
  const stale = (
    [
      ["hrv", hrvB],
      ["rhr", rhrB],
      ["resp", respB],
      ["skinTemp", skinB],
    ] as const
  )
    // Google's skin-temperature baseline never goes stale here: it comes with the night.
    .filter(([k, b]) => b?.status === "stale" && !(k === "skinTemp" && dm?.tempBaselineC != null))
    .map(([k]) => k);
  const rhrUsable = rhrB && isUsable(rhrB) ? rhrB : null;
  const respUsable = respB && isUsable(respB) ? respB : null;
  let reason: ReasonCode | null = null;
  let nightsLeft: number | undefined;
  let value: number | null = null;
  let withoutSleep: number | null = null;
  let drivers: ChargeDriver[] = [];
  // A night spent awake has no HRV to score, not a band left off (version 25).
  if (!mainSession) reason = sleep.awakeAllNight ? "no_hrv_last_night" : "band_not_worn";
  else if (!mainSession.processed) reason = "awaiting_sleep_sync";
  else if (mainSession.stagesStatus !== "SUCCEEDED" || hrv == null) reason = "no_hrv_last_night";
  else {
    const g = hrvB
      ? gatedRecovery({ hrv, rhr, resp, hrvBaseline: hrvB, rhrBaseline: rhrUsable, respBaseline: respUsable, sleepPerf, sleepCentre, skinTempDev, skinTempSd })
      : { recovery: null };
    if (g.recovery == null) {
      reason = "calibrating";
      nightsLeft = Math.max(1, minBaselineNights - (hrvB?.nValid ?? 0));
    } else {
      value = g.recovery;
      // The same Recovery from its body signals only, for the Energy Bank's start (version 20): it adds sleep
      // performance itself, so sleep counts once. Sleep is left out on purpose, so only a missing body signal pulls
      // it toward the middle (version 37).
      withoutSleep = gatedRecovery({ hrv, rhr, resp, hrvBaseline: hrvB!, rhrBaseline: rhrUsable, respBaseline: respUsable, sleepPerf: null, skinTempDev, skinTempSd, omit: ["sleep"] }).recovery;
      drivers = chargeDrivers({ hrv, rhr, resp, hrvBaseline: hrvB!, rhrBaseline: rhrUsable, respBaseline: respUsable, sleepPerf, sleepCentre, skinTempDev, skinTempSd });
    }
  }
  const terms =
    value == null
      ? []
      : [
          "hrv",
          ...(rhrUsable && rhr != null ? ["rhr"] : []),
          ...(respUsable && resp != null ? ["resp"] : []),
          ...(sleepPerf != null ? ["sleep"] : []),
          ...(skinTempDev != null ? ["skinTemp"] : []),
        ];
  const prev = d.cache.recovery;
  const updated = value != null && prev?.value != null && (prev.updated || terms.some((t) => !prev.terms.includes(t)));
  const hrvZ = hrv != null && hrvB && isUsable(hrvB) ? deviation(hrv, hrvB).z : null;
  if (value != null) {
    f.recoveries.push(value);
    f.recoveryDays.push(d.day);
  }
  return {
    value,
    heldBaseline,
    withoutSleep,
    reason,
    ...(nightsLeft !== undefined && { nightsLeft }),
    provisional: value != null && !isTrusted(hrvB!),
    stale,
    terms,
    updated,
    inputs: { hrv, rhr, rhrSource: pair.source, sleepHr: pair.sleepHr, dailyRhr: pair.dailyRhr, resp, sleepPerf, sleepCentre, skinTempDev },
    baselines: { hrv: summarize(hrvB), rhr: summarize(rhrB), resp: summarize(respB), skinTemp: summarize(skinB) },
    hrvZ,
    drivers,
    forecast: null,
    forecastNightsLeft: Math.max(0, 14 - recentRecoveries(f, d.day).length),
  };
}

/** Last night's skin temperature against Google's baseline (its 30-night median), else Pulse's own causal one. */
function skinDeviation(d: Day, skinB: BaselineState | null): number | null {
  const t = d.dm?.nightlyTempC;
  if (t == null) return null;
  if (d.dm?.tempBaselineC != null) return t - d.dm.tempBaselineC;
  return skinB && isUsable(skinB) ? t - skinB.baseline : null;
}

// ── Training load and readiness (the ratio runs through yesterday: today is still going) ──

export function scoreTrainingLoad(data: Data, f: Fold, d: Day, rec: RecoveryRow): TrainingLoadRow {
  const { hrv, rhr, resp } = rec.inputs;
  // Linear TRIMP, not Effort, on days that were seen: a day worn only in bed has no load (unknown), not a rest day's 0
  // (version 46). Each column holds its own series only: a night that scored the sleeping HR never fills the daily
  // column (version 39).
  const load = seenLoad(d.s1.trimp, d.worn, awakeWornMin(data, d));
  f.readinessRows.push({ day: d.day, hrv, rhr, resp, load, sleepHr: rec.inputs.sleepHr ?? null, dailyRhr: rec.inputs.dailyRhr ?? null });
  // The resting-HR signal compares tonight with the same series' history (version 35). The ratio, monotony and the
  // load signal read the days before today (version 46): this morning's load is only the night's, so the band changed
  // after the workout. CTL/ATL run through today (the chart shows complete days only).
  const { readiness, trainingLoad } = evaluateWithTrainingLoad(onSeries(f.readinessRows, rec.inputs.rhrSource), d.day, standardConfig, "yesterday");
  return {
    load,
    acwr: readiness.acwr,
    lightLoad: readiness.lightLoad,
    monotony: readiness.monotony,
    level: readiness.level,
    state: trainingLoad.state,
    contiguousDays: trainingLoad.contiguousDays,
    ctl: trainingLoad.ctl,
    atl: trainingLoad.atl,
    tsb: trainingLoad.tsb,
  };
}

// ── Strain Target: prior days' load (TRIMP) and Recovery, and the ratio through yesterday ──

export function scoreStrainTarget(f: Fold, rec: RecoveryRow, tl: TrainingLoadRow, hm: HealthMonitorRow): StrainTargetRow {
  if (rec.value == null) return { reason: rec.reason!, ...(rec.nightsLeft !== undefined && { nightsLeft: rec.nightsLeft }) };
  // scoreRecovery and scoreTrainingLoad have already added today's row; the target uses the days before it.
  const t = strainTarget({
    priorLoad: f.readinessRows.slice(0, -1).map((r) => r.load ?? null),
    priorRecovery: f.recoveries.slice(0, -1),
    recovery: rec.value,
    acwr: tl.acwr,
    // The Health Monitor already says to take it easy (version 67).
    unwell: hm.reason === null && (hm.illness.level === "alreadyUnwell" || illnessRaised(hm.illness)),
  });
  return t ? { reason: null, ...t } : { reason: "calibrating" };
}

// ── Today's load against your typical session (Sleep Planner, forecast) ──────

/** Today's load so far (TRIMP): a worn day with too little heart rate is 0, an unworn day null. */
const todayLoad = (d: Day) => d.s1.trimp ?? (d.worn ? 0 : null);

/** Typical training session over the 28 days before today, as Strain Target computes it; null without loads. */
function priorTypicalSession(f: Fold): number | null {
  // scoreTrainingLoad has already added today's row.
  const loads = f.readinessRows.slice(0, -1).slice(-28).flatMap((r) => (r.load != null ? [r.load] : []));
  return typicalSession(loads);
}

// ── Sleep Planner (tonight) ──────────────────────────────────────────────────

export function scorePlanner(f: Fold, d: Day, sleep: SleepRow, tz: Zone) {
  const { day, main } = d;
  if (main) {
    // By the clock the person woke by: a wake at 07:03 stays 07:03 after a move, and the morning before a flight too.
    const own = d.mainSession?.utcOffsetS;
    const wakeMin = own == null || own === utcOffsetS(main.end, tz) ? localMinutes(main.end, tz) : Math.round((((main.end + own) % 86_400) + 86_400) % 86_400 / 60) % 1440;
    f.wakeNights.push({ day, wakeMin, efficiency: main.efficiency });
    f.nights.push({ day, hours: main.asleepMin / 60 });
  }
  // Rises at once with your nights, falls at most needFallPerNightMin a night (version 40, audit S4). Only a learned
  // need is held: last evening's came from at least minNeedNights nights (the 7.5 h default before that isn't yours).
  // The age floor tapers since version 42 (at most 1 h a year, under the fall rate), so the hold follows it down.
  const raw = personalizedNeedHours(f.nights.slice(-28).map((n) => n.hours), d.age.years);
  const learned = f.nights.length - (main ? 1 : 0) >= minNeedNights;
  const tonightNeed = (f.need = heldNeedHours(raw, learned ? f.need : null));
  const plan = sleepPlan({
    baselineNeedHours: tonightNeed,
    todayLoad: todayLoad(d),
    typicalSession: priorTypicalSession(f),
    debtMin: sleep.debtMin,
    napMin: d.naps.reduce((a, n) => a + n.asleepMin, 0),
    nights: f.wakeNights,
    wakeDay: addDays(day, 1),
    age: d.age.whole,
  });
  const row: SleepPlannerRow =
    f.wakeNights.length < minNeedNights
      ? { reason: "calibrating", nightsLeft: minNeedNights - f.wakeNights.length, needMin: plan.needMin }
      : { reason: null, wakeDay: addDays(day, 1), nights: Math.min(f.wakeNights.length, 14), ...plan };
  return { row, plan, tonightNeed };
}

/** Days a score stays in the forecast (version 75): after months without the band it still leaned on the old ones. */
const forecastDays = 90;
const recentRecoveries = (f: Fold, day: string) => f.recoveries.slice(f.recoveryDays.findIndex((d) => d > addDays(day, -forecastDays)));

/**
 * Tomorrow's Recovery forecast; needs 14 scored days. Since version 38 it takes no plan: the sleep nudge comes from your
 * recent nights' Sleep Performance, not the Sleep Planner's advice (audit R9).
 */
export const forecastOf = (f: Fold, d: Day, rec: RecoveryRow) =>
  rec.value != null && recentRecoveries(f, d.day).length >= 14
    ? recoveryForecast({
        recentCharge: recentRecoveries(f, d.day),
        illnessHeld: rec.heldBaseline,
        todayLoad: todayLoad(d),
        typicalSession: priorTypicalSession(f),
        sleepPerfs: f.sleepPerfs,
      })
    : null;

// ── Stress (baseline from earlier days' median still HR) ─────────────────────

export function scoreStress(f: Fold, d: Day, inputs: Inputs, rec: RecoveryRow) {
  const { start, end } = d;
  const baseline = foldDaytimeBaseline(f.stillMedians);
  // Without its minute steps a day's walking looks like sitting still, so none of its minutes is scored or folded
  // (version 64). Not worn is its own reason.
  // Until last night's sleep syncs, its minutes look still, awake and step-free, so the long-run rule (version 71) waits for it.
  // On another clock Google's daily total covers other hours and can't be compared (version 74): the long-run rule decides.
  const missing = !!d.s1.hrCount && stepsMissing(inputs.stepSeries.get(d.day) ?? [], d.otherClock ? null : d.dm?.steps, d.main ? inputs.stillHr.get(d.day) : []);
  const still = missing ? [] : (inputs.stillHr.get(d.day) ?? []);
  const st = stress({
    start,
    end,
    hr: still.flatMap((bpm, m) => (bpm == null ? [] : [{ ts: start + m * 60, bpm }])),
    steps: [],
    excluded: [],
    baseline,
  });
  // An abnormal day (illness, a hangover) stays out of the baseline (version 21), unless a run of them is a new
  // normal: then they fold (version 50). A night on Recovery's illness hold doesn't count towards the run.
  const g = gateStillMedian(f.stillMedians, st.stillMedianHr, f.stillGate, rec.heldBaseline);
  for (const b of g.backfill) f.stillMedians[b.index] = b.value;
  f.stillMedians.push(g.fold);
  f.stillGate = g.gate;
  const last = st.minutes.findLastIndex((v) => v != null);
  const row: StressRow = {
    provisional: st.provisional || baseline.nValid < stressConfig.provisionalDays,
    average: st.average,
    lowMin: st.lowMin,
    mediumMin: st.mediumMin,
    highMin: st.highMin,
    latest: last < 0 ? null : { ts: start + last * 60, value: st.minutes[last]! },
    longestHigh: longestRun(st.minutes, (v) => v != null && v >= 2, start),
    referenceHr: st.referenceHr,
    ...(missing && { stepsMissing: true as const }),
  };
  return { row, minutes: st.minutes, series: st.minutes.map((v) => (v == null ? null : round(v, 2))) };
}

function longestRun(xs: (number | null)[], hit: (v: number | null) => boolean, start: number) {
  let best: { start: number; minutes: number } | null = null;
  let runStart = -1;
  for (let m = 0; m <= xs.length; m++) {
    if (m < xs.length && hit(xs[m])) {
      if (runStart < 0) runStart = m;
    } else if (runStart >= 0) {
      if (!best || m - runStart > best.minutes) best = { start: start + runStart * 60, minutes: m - runStart };
      runStart = -1;
    }
  }
  return best;
}

// ── Energy Bank ──────────────────────────────────────────────────────────────

/** A day's per-minute series for its Energy Bank: Stage 1's load and Stage 2's stress, from local midnight. */
export type BankMinutes = { load: (number | null)[]; stress: (number | null)[]; steps: (number | null)[]; stepsMissing?: boolean };

/**
 * Day D's bank, from D's wake to the next main sleep (version 54): `next` is D+1 with its minutes, once its stress is
 * scored, so a bedtime after midnight or a night shift is in D's bank. The grid starts at D's midnight and runs on
 * into D+1's minutes.
 */
export function scoreEnergyBank(
  data: Data,
  d: Day,
  rec: RecoveryRow,
  sleep: SleepRow,
  own: BankMinutes,
  next?: { d: Day; minutes: BankMinutes },
): { row: EnergyBankRow; curve: (number | null)[] | null } {
  const { day, start, end, main, s1 } = d;
  if (rec.value == null || rec.withoutSleep == null || !main) return { row: { value: null, reason: rec.reason ?? "no_data", provisional: false }, curve: null };
  const until = bankUntil({
    wake: main.end,
    dayEnd: end,
    nextSleepStart: data.mainOf.get(addDays(day, 1))?.startTs ?? null,
    lastHrTs: s1.lastHrTs ?? null,
    live: next?.d.day === data.last,
    next: next && { lastHrTs: next.d.s1.lastHrTs ?? null, lastStepTs: next.d.s1.lastStepTs ?? null },
  });
  // D's minutes padded to the day's length, then D+1's, so minute m is start + 60 m on both days.
  const n = Math.round((end - start) / 60);
  const pad = (xs: (number | null)[]) => Array.from({ length: n }, (_, m) => xs[m] ?? null);
  const past = until > end && next;
  const load = past ? [...pad(own.load), ...next.minutes.load] : own.load;
  const stressMinutes = past ? [...pad(own.stress), ...next.minutes.stress] : own.stress;
  const steps = past ? [...pad(own.steps), ...next.minutes.steps] : own.steps;
  const napIntervals = [...d.naps, ...(past ? next.d.naps : [])]
    .filter((x) => x.start >= main.end && x.start < until)
    .map((x) => ({ start: x.start, end: x.end, asleepMin: data.sessions.find((s) => s.id === x.id)?.asleepMin }));
  const exs = [...(data.exercisesByDay.get(day) ?? []), ...(past ? (data.exercisesByDay.get(next.d.day) ?? []).filter((e) => e.startTs < until) : [])];
  const eb = energyBank({
    start,
    wake: main.end,
    until,
    // Sleep counts once: Recovery's body signals plus sleep performance (version 20).
    recoveryWithoutSleep: rec.withoutSleep,
    sleepPerformance: sleep.performance ?? (main.asleepMin > 0 ? main.efficiency * 100 : rec.withoutSleep),
    load,
    stress: stressMinutes,
    steps,
    // The missing steps' number is known, only not their minutes: left out, the bank read 9 points high (version 64).
    ...(own.stepsMissing && { unplacedSteps: { count: Math.max(0, (d.dm?.steps ?? 0) - own.steps.reduce<number>((a, v) => a + (v ?? 0), 0)), end } }),
    naps: napIntervals,
    workouts: exs.map((e) => ({ start: e.startTs, end: e.endTs, label: e.name ?? "Workout" })),
  });
  // ponytail: `charged` is nominal, before the engine's 0–100 clamp; exact unless the bank hits a bound.
  const { charged } = eb;
  const drained = eb.current - eb.startLevel - charged;
  return {
    row: {
      value: eb.current,
      reason: null,
      provisional: rec.provisional,
      startLevel: eb.startLevel,
      wake: main.end,
      until,
      charged,
      drained,
      topDrains: eb.topDrains,
      naps: napIntervals.map(({ start, end }) => ({ start, end })),
      ...((own.stepsMissing || (past && next.minutes.stepsMissing)) && { stepsMissing: true as const }),
    },
    curve: eb.curve.map(r1),
  };
}

// ── Health Monitor (nightly rows, oldest first) ──────────────────────────────

/**
 * Whether yesterday's training explains last night (version 23): far beyond your typical session, or a workout ending
 * shortly before last night's sleep. `readinessRows` already holds today (training load is scored first).
 */
function yesterdayHardOrLate(data: Data, inputs: Inputs, f: Fold, d: Day): boolean {
  const yesterday = addDays(d.day, -1);
  const rows = f.readinessRows;
  const i = rows.findLastIndex((r) => r.day === yesterday);
  if (i < 0) return false;
  const workoutsOn = (day: string) => {
    const zones = new Map((inputs.cached.get(day)?.activities ?? []).map((a) => [a.id, a.hrCount ? a.zoneSeconds.reduce((x, y) => x + y, 0) / 60 : null]));
    return (data.exercisesByDay.get(day) ?? []).map((e) => ({ start: e.startTs, end: e.endTs, zoneMin: zones.get(e.id) ?? null }));
  };
  let lateDaysBefore = 0;
  for (let k = 1; k <= 28; k++) {
    if (isLate(workoutsOn(addDays(yesterday, -k)), data.mainOf.get(addDays(yesterday, 1 - k))?.startTs ?? null)) lateDaysBefore++;
  }
  return hardOrLateWorkout({
    load: rows[i].load ?? null,
    priorLoads: rows.slice(Math.max(0, i - 28), i).flatMap((r) => (r.load != null ? [r.load] : [])),
    workouts: workoutsOn(yesterday),
    bedtime: d.mainSession?.startTs ?? null,
    lateDaysBefore,
  });
}

/** Nights after a day tagged travel that it explains. */
const travelNights = 4;

export function scoreHealthMonitor(data: Data, f: Fold, d: Day, inputs: Inputs, rec: RecoveryRow): HealthMonitorRow {
  const { hrv, rhr, resp, skinTempDev } = rec.inputs;
  const spo2 = d.dm?.spo2Pct ?? null;
  f.monitorRows.push({ day: d.day, rhr, hrv, resp, spo2, skinTempDev, sleepHr: rec.inputs.sleepHr ?? null, dailyRhr: rec.inputs.dailyRhr ?? null });
  const sleeping = rec.inputs.rhrSource === "sleep";
  const ranges = googleRanges(d);
  // Google's resting-HR range describes its daily value, not the sleeping heart rate.
  if (sleeping) delete ranges.restingHr;
  const hasVitals = rhr != null || hrv != null || resp != null || d.dm?.spo2Pct != null || skinTempDev != null;
  const yesterday = addDays(d.day, -1);
  return !hasVitals
    ? { reason: d.mainSession ? "no_data" : "band_not_worn" }
    : {
        reason: null,
        stale: rec.stale,
        ...healthMonitor(onSeries(f.monitorRows, rec.inputs.rhrSource), {
          alcohol: inputs.tagOn(yesterday, "alcohol"),
          sauna: inputs.tagOn(yesterday, "sauna"),
          // Jet lag lasts (version 75): with one night covered, nights 2–4 read as illness with "no travel logged".
          travelPhaseJump: Array.from({ length: travelNights }, (_, k) => addDays(d.day, -1 - k)).some((x) => inputs.tagOn(x, "travel")),
          alreadyUnwell: inputs.tagOn(yesterday, "illness"),
          hardOrLateWorkout: yesterdayHardOrLate(data, inputs, f, d),
        }, ranges),
      };
}

/**
 * Google's ranges for last night: resting HR and HRV from its personal-range roll-ups, skin temperature as
 * ± 2 of its 30-night SD around the baseline (the deviation's zero). A vital without one keeps Pulse's.
 */
function googleRanges(d: Day): Partial<Record<VitalKey, { low: number; high: number }>> {
  const m = d.dm;
  const out: Partial<Record<VitalKey, { low: number; high: number }>> = {};
  if (m?.rhrRangeLow != null && m.rhrRangeHigh != null) out.restingHr = { low: m.rhrRangeLow, high: m.rhrRangeHigh };
  if (m?.hrvRangeLow != null && m.hrvRangeHigh != null) out.hrv = { low: m.hrvRangeLow, high: m.hrvRangeHigh };
  if (m?.tempBaselineC != null && m.tempSdC != null && m.tempSdC > 0) {
    const half = healthMonitorConfig.googleTempSdMultiple * m.tempSdC;
    out.skinTempDev = { low: -half, high: half };
  }
  return out;
}

// ── Healthspan ───────────────────────────────────────────────────────────────

/** Minutes of awake wear a day needs before its zone minutes count for Pulse Age (version 19; strength since 56 doesn't). */
export const healthspanWornAwakeMin = 600;

/**
 * Minutes with heart rate that day outside sleep sessions. A band worn only for sleep has a few minutes or none, so
 * its "0 exercise" is not measured.
 */
export function awakeWornMin(data: Data, d: Day): number {
  const asleep = touching(data.sessions, d.start, d.end).reduce((a, s) => a + (Math.min(s.endTs, d.end) - Math.max(s.startTs, d.start)) / 60, 0);
  return Math.max(0, d.s1.hrMinutesAm + d.s1.hrMinutesPm - asleep);
}

export function scoreHealthspan(data: Data, f: Fold, d: Day, sleep: SleepRow, opts: PipelineOptions): HealthspanRow {
  const { day, dm, s1 } = d;
  const strengthMin = (data.exercisesByDay.get(day) ?? [])
    .filter((e) => STRENGTH_TYPES.test(e.type))
    .reduce((a, e) => a + (e.endTs - e.startTs) / 60, 0);
  // Zone and strength minutes are measured only on a day mostly worn while awake (version 19). Any heart rate used to
  // do, so a night-only day read as "no exercise" and added up to 2 years.
  const active = awakeWornMin(data, d) >= healthspanWornAwakeMin;
  const past = day !== data.days.at(-1);
  // Steps need the whole day (version 77): with the band off by day they are what little it saw, and read as inactivity (up to
  // 3.8 years). A past day without any heart rate keeps its steps: they came from a phone, which counted the whole day.
  const fromPhone = past && s1.hrMinutesAm + s1.hrMinutesPm === 0 && (dm?.steps ?? 0) > 0;
  f.hsRows.push({
    day,
    // With the naps since the night before, as sleep debt counts them (version 77; it was the main sleep alone).
    sleepHours: sleep.creditedMin != null ? sleep.creditedMin / 60 : null,
    sri: sleep.sri,
    // Time in Pulse's own zones (heart-rate reserve, as Strain and the zone charts count them): zones 1-3, zones 4-5.
    zone13Min: active ? (s1.zoneSeconds[0] + s1.zoneSeconds[1] + s1.zoneSeconds[2]) / 60 : null,
    zone45Min: active ? (s1.zoneSeconds[3] + s1.zoneSeconds[4]) / 60 : null,
    // Strength comes from the logs, not the band (version 56): a day without a logged workout is 0 whatever the wear.
    // It had been 0 only on an active day while a logged one always counted, so leaving out lightly worn rest days
    // inflated the weekly mean (30 min/week read 50 at half wear). Today, still in progress, stays unknown until it
    // is active or has a log, so the morning isn't a zero day before tonight's session.
    strengthMin: strengthMin > 0 ? strengthMin : active || past ? 0 : null,
    steps: active || fromPhone ? (dm?.steps ?? null) : null,
    vo2maxRun: dm?.vo2maxRun ?? null,
    vo2maxDaily: dm?.vo2maxDaily ?? null,
    restingHr: dm?.rhrBpm ?? null,
    weightKg: dm?.weightKg ?? null,
    bodyFatPct: dm?.bodyFatPct ?? null,
  });
  const hs = healthspan(f.hsRows, { age: d.age.years, sex: opts.profile.sex, heightCm: opts.profile.heightCm ?? null }, day);
  if (hs) return { reason: null, age: d.age.years, ...hs };
  const from = addDays(day, -(healthspanConfig.ageWindowDays - 1));
  const recent = f.hsRows.filter((r) => r.day >= from);
  return {
    reason: "calibrating",
    dataDays: recent.filter((r) => Object.entries(r).some(([k, v]) => k !== "day" && v != null)).length,
    activityDays: recent.filter((r) => r.zone13Min != null).length,
  };
}

// ── Fitness level: the latest run VO2max, giving way to the latest daily value over 90 days (version 75) ──

export function scoreFitness(f: Fold, d: Day, opts: PipelineOptions): FitnessRow {
  const age = d.age.years;
  const reading = (key: "vo2maxRun" | "vo2maxDaily") => {
    const r = f.hsRows.findLast((x) => x[key] != null);
    return r ? { value: r[key]!, day: r.day, age: (localMidnight(d.day, "UTC") - localMidnight(r.day, "UTC")) / 86_400 } : null;
  };
  const pick = currentVo2max(reading("vo2maxRun"), reading("vo2maxDaily"));
  const level = pick && fitnessLevel(pick.value, age, opts.profile.sex);
  if (!pick || !level) return { reason: "no_data" };
  return { reason: null, vo2max: pick.value, source: pick.source, sourceDay: pick.day, age, ...level };
}

// ── Journal outcomes and the reports' day rows ───────────────────────────────

export function recordOutcomes(f: Fold, d: Day, rec: RecoveryRow, sleep: SleepRow, tl: TrainingLoadRow) {
  const { day, main, s1, dm } = d;
  f.outcomes.push({ day, recovery: rec.value, hrvZ: rec.hrvZ, sleepPerf: sleep.performance });
  f.reportRows.push({
    day,
    recovery: rec.value,
    strain: s1.effort == null ? null : toStrainScale(s1.effort),
    sleepPerf: sleep.performance,
    sleepHours: main ? main.asleepMin / 60 : null,
    hrv: rec.inputs.hrv,
    // One series for every day: Recovery's own resting HR moves from Google's daily value to the sleeping HR (version 57).
    rhr: dm?.rhrBpm ?? null,
    acwr: tl.acwr,
    lightLoad: tl.lightLoad,
    sleepConsistency: sleep.consistency,
  });
}
