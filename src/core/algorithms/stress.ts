// Own algorithm (docs/algorithms/stress.md): the Stress Monitor. Each still, awake minute's mean HR is
// z-scored against a personal daytime baseline folded as noop's DaytimeBaselines does (foldDaytimeBaseline),
// then mapped onto 0–3 with our own logistic. Minutes with steps nearby, workouts and sleep are excluded rather
// than guessed. Since SCORING_VERSION 13 the baseline folds each day's *median* still-minute HR (your usual still
// level, not your calmest hour), a minute at it reads 0.4, and "high" needs 2 minutes in a row: simulated calm desk
// days read about half as many high minutes while a real 30-minute episode is still caught. Since SCORING_VERSION 21:
// exertion (≥ 40 % of heart-rate reserve) and the 30 minutes after it are not stress, and each minute's reference
// follows a slow rise over hours (heat, caffeine, illness) above your usual level, so only episodes stand out.
// Since SCORING_VERSION 36: sustained light movement (housework, a stroll, errands) below the exertion line also blocks
// its still minutes and the heart rate easing off after it, for as long as it is still falling (at most 30 minutes).
// Since SCORING_VERSION 64: a day whose per-minute steps are incomplete is not scored (stepsMissing).
import { isUsable, sigma } from "../scoring/baselines";
import {
  daytimeHRAggregatePercentile,
  isWakingHourOfDay,
  quantile,
} from "../scoring/stressBase";
import type { BaselineState, HrSample } from "../scoring/types";

export const stressConfig = {
  /** Logistic slope (*tunable*). */
  k: 1.5,
  /** z at the curve's midpoint (*tunable*): ln(6.5) / 1.5 ≈ 1.25, so a minute at your usual still level reads 0.4. */
  z0: Math.log(6.5) / 1.5,
  /** A minute is still when it and the minutes this far either side have 0 steps (spec). */
  stillWindowMin: 2,
  /** Low is below this (spec). */
  mediumFrom: 1,
  /** High is at or above this (spec). */
  highFrom: 2,
  /** A minute counts as high only inside a run of at least this many consecutive scored high minutes. */
  minHighRunMin: 2,
  /** Waking still minutes needed for a day's median still HR. */
  minMedianMinutes: 60,
  /** A waking hour joins the day's aggregate with at least this many still minutes with HR (*tunable*). */
  minHourStillMinutes: 15,
  /** Version 21: a minute at or above this share of heart-rate reserve is exertion, not stress (*tunable*). */
  exertionShare: 0.4,
  /** Minutes after an exertion run or a logged workout that are not scored: the heart-rate recovery tail. */
  exertionTailMin: 30,
  /** An exertion run this long (1-minute gaps allowed) starts a tail. */
  exertionRunMin: 10,
  /**
   * Version 36: a movement bout is a window of movementWindowMin minutes with at least movementStepMin minutes of steps,
   * whose stepping minutes average at least resting + movementShare × reserve (*tunable*). Below the exertion line, so
   * light activity's cool-down read as stress: 26 % of the owner's high minutes came within 40 minutes of movement.
   */
  movementShare: 0.15,
  movementWindowMin: 15,
  movementStepMin: 8,
  /**
   * After a bout, minutes stay blocked while the heart rate is still falling: from tailCheckMin minutes on, the slope of
   * the last tailCheckMin minutes must be at most −tailFallPerMin bpm a minute (*tunable*). A stress response that holds
   * the heart rate up after moving stops the tail and is scored. Capped at exertionTailMin.
   */
  tailCheckMin: 10,
  tailFallPerMin: 0.1,
  /** Version 21: the trailing window (minutes) whose still-minute median can lift the reference (*tunable*). */
  rollWindowMin: 300,
  /** The median must exceed the reference by more than this many σ before it lifts it. */
  rollAllowanceSigma: 1,
  /** Still minutes the window needs before it counts. */
  rollMinStill: 30,
  /** σ in bpm while the personal baseline is not usable: noop's fixed σ (+15 bpm squashes to 2.0). */
  // Puts baseline + 15 bpm at stress 2.0 on our curve (z ≈ 1.96), noop's fixed-σ intent.
  fallbackSigmaBpm: 15 / 1.96,
  /**
   * Version 69: Stress stays provisional until its baseline has this many days. It dropped the label once a baseline was
   * usable (4 days), while starting the owner's history later still moved high stress by 25 to 35 minutes a day.
   */
  provisionalDays: 28,
  /** Version 64: a day's minute steps are missing when they sum to under this share of its daily total (*tunable*)… */
  stepsShareMin: 0.9,
  /** …and to at least this many steps less, so a sync still catching up in the morning doesn't count (*tunable*). */
  stepsShortMin: 300,
  /**
   * Version 71: with no daily total to compare with, steps are missing after this many still, worn, awake minutes without
   * one step (*tunable*). The owner's longest on 69 good days was 204; 11 of 12 days with a gap had 309 to 1,006.
   */
  stepFreeStillMin: 240,
};

/**
 * Version 64: whether a day's per-minute steps are incomplete. A missing minute reads as "no steps", so walking would be
 * scored as sitting still with a raised heart rate. Without a daily total (or with 0) there is nothing to compare with, so
 * since version 71 a long run of still minutes (`stillHr`: worn, awake, no exercise) without one step decides.
 */
export function stepsMissing(minuteSteps: (number | null)[], dailyTotal: number | null | undefined, stillHr: (number | null)[] = []): boolean {
  if (!dailyTotal) {
    let run = 0;
    for (let m = 0; m < stillHr.length; m++) {
      if (minuteSteps[m]) run = 0;
      else if (stillHr[m] != null && ++run >= stressConfig.stepFreeStillMin) return true;
    }
    return false;
  }
  const sum = minuteSteps.reduce<number>((a, v) => a + (v ?? 0), 0);
  return sum < stressConfig.stepsShareMin * dailyTotal && dailyTotal - sum >= stressConfig.stepsShortMin;
}

/** [start, end) in unix seconds. */
export interface Interval {
  start: number;
  end: number;
}

/** Mean HR of each minute [start + 60m, start + 60m + 60), or null without a sample. */
export function minuteMeanHr(hr: HrSample[], start: number, end: number): (number | null)[] {
  const n = Math.max(0, Math.round((end - start) / 60));
  const sum = new Float64Array(n);
  const count = new Uint32Array(n);
  for (const s of hr) {
    const m = Math.floor((s.ts - start) / 60);
    if (m < 0 || m >= n) continue;
    sum[m] += s.bpm;
    count[m]++;
  }
  return Array.from(sum, (v, m) => (count[m] ? v / count[m] : null));
}

/** 3 / (1 + e^(−k(z − z0))): on (0, 3). */
export const stressLevel = (z: number): number => 3 / (1 + Math.exp(-stressConfig.k * (z - stressConfig.z0)));

export interface StressInput {
  /** Local midnight that starts the day, unix seconds. Minute m starts at start + 60m. */
  start: number;
  /** Next local midnight, so DST days have 1,380 or 1,500 minutes. */
  end: number;
  hr: HrSample[];
  /** Steps per minute, indexed like the minute grid. Missing entries count as 0. */
  steps: ArrayLike<number | undefined>;
  /** Workouts and every sleep session (main and naps) touching the day. */
  excluded: Interval[];
  /** foldDaytimeBaseline over the prior days' `stillMedianHr` values, oldest first, today excluded. */
  baseline: BaselineState;
  /**
   * Version 21: exclude exertion and its recovery tail. Needs every minute's HR (moving minutes too), so the pipeline
   * passes it to the masking run in stage 1, whose still series stage 2 then scores.
   */
  exertion?: { restingHr: number; maxHr: number; workouts: Interval[] };
}

export interface StressResult {
  /** 0–3 per minute of the grid, or null when not scored (no HR, moving, workout or sleep). */
  minutes: (number | null)[];
  /** Mean of the scored minutes in each hour since `start`, or null. */
  hourly: (number | null)[];
  lowMin: number;
  mediumMin: number;
  highMin: number;
  /** Mean over scored minutes, or null with none. */
  average: number | null;
  /** True while the personal baseline is not usable and σ is the fixed fallback. */
  provisional: boolean;
  referenceHr: number | null;
  sigmaBpm: number;
  /**
   * Today's resting daytime HR: P10 of the waking hours' (06–22 local) still-minute mean HR, or null.
   * Fold it into later days' baselines.
   */
  dayAggregate: number | null;
  /** Median HR of today's still minutes in waking hours (06–22 local), or null under `minMedianMinutes`. */
  stillMedianHr: number | null;
}

export function stress(input: StressInput): StressResult {
  const { start, end, hr, steps, excluded, baseline } = input;
  const c = stressConfig;
  const means = minuteMeanHr(hr, start, end);
  const n = means.length;
  const provisional = !isUsable(baseline);
  const sigmaBpm = provisional ? c.fallbackSigmaBpm : sigma(baseline);
  const blocked = new Uint8Array(n);
  for (const { start: s, end: e } of excluded) {
    // Minute m overlaps [s, e) when start + 60m < e and start + 60m + 60 > s.
    for (let m = Math.max(0, Math.floor((s - start) / 60)); m < Math.min(n, Math.ceil((e - start) / 60)); m++) blocked[m] = 1;
  }
  for (let m = 0; m < n; m++) {
    if (!steps[m]) continue;
    for (let j = Math.max(0, m - c.stillWindowMin); j <= Math.min(n - 1, m + c.stillWindowMin); j++) blocked[j] = 1;
  }
  if (input.exertion) blockExertion(blocked, means, input.exertion, start, steps);

  const still = means.map((bpm, m) => (bpm == null || blocked[m] ? null : bpm));

  // ponytail: hour = minutes since local midnight / 60, so on a DST day the hours after the change are off by one.
  const hourMeans: number[] = [];
  for (let h = 0; h * 60 < n; h++) {
    const xs = still.slice(h * 60, h * 60 + 60).filter((v): v is number => v != null);
    if (isWakingHourOfDay(h) && xs.length >= c.minHourStillMinutes) hourMeans.push(meanOf(xs)!);
  }
  const dayAggregate = hourMeans.length ? quantile(hourMeans.sort((a, b) => a - b), daytimeHRAggregatePercentile) : null;
  const waking = still.filter((v, m): v is number => v != null && isWakingHourOfDay(Math.floor(m / 60)));
  const stillMedianHr = waking.length >= c.minMedianMinutes ? quantile(waking.sort((a, b) => a - b), 0.5) : null;
  // A baseline with no accepted day holds a placeholder centre; use today's own median instead.
  const referenceHr = baseline.nValid > 0 ? baseline.baseline : stillMedianHr;

  const reference = referenceHr == null ? null : rollingReference(still, referenceHr, sigmaBpm);
  const minutes = demoteShortHighRuns(
    still.map((bpm, m) => (bpm == null || reference == null ? null : stressLevel((bpm - reference[m]) / sigmaBpm))),
  );
  const hourly: (number | null)[] = [];
  for (let h = 0; h * 60 < n; h++) hourly.push(meanOf(minutes.slice(h * 60, h * 60 + 60)));
  const scored = minutes.filter((v): v is number => v != null);
  return {
    minutes,
    hourly,
    lowMin: scored.filter((v) => v < c.mediumFrom).length,
    mediumMin: scored.filter((v) => v >= c.mediumFrom && v < c.highFrom).length,
    highMin: scored.filter((v) => v >= c.highFrom).length,
    average: meanOf(scored),
    provisional,
    referenceHr,
    sigmaBpm,
    dayAggregate,
    stillMedianHr,
  };
}

/**
 * Version 21: blocks exertion minutes (mean HR ≥ resting + exertionShare × reserve) and the exertionTailMin minutes
 * after each exertion run of at least exertionRunMin minutes (1-minute gaps allowed) and after each logged workout.
 * Exercise without steps (a ride, weights) read as stress, and so did the heart rate coming down after any workout.
 */
export function blockExertion(
  blocked: Uint8Array,
  means: (number | null)[],
  ex: { restingHr: number; maxHr: number; workouts: Interval[] },
  start: number,
  steps?: ArrayLike<number | undefined>,
) {
  const c = stressConfig;
  const n = means.length;
  const reserve = Math.max(1, ex.maxHr - ex.restingHr);
  if (steps) blockMovement(blocked, means, steps, ex.restingHr + c.movementShare * reserve);
  const threshold = ex.restingHr + c.exertionShare * reserve;
  const hot = means.map((v) => v != null && v >= threshold);
  const tailFrom: number[] = ex.workouts.map((w) => Math.ceil((w.end - start) / 60));
  for (let m = 0; m < n; ) {
    if (!hot[m]) {
      m++;
      continue;
    }
    let end = m;
    while (end < n && (hot[end] || (end + 1 < n && hot[end + 1]))) end++;
    for (let j = m; j < end; j++) blocked[j] = 1;
    if (end - m >= c.exertionRunMin) tailFrom.push(end);
    m = end + 1;
  }
  for (const t of tailFrom) for (let m = Math.max(0, t); m < Math.min(n, t + c.exertionTailMin); m++) blocked[m] = 1;
}

/**
 * Version 36: blocks each sustained movement bout (its still minutes too: standing, a pause between rooms) and the minutes
 * after it while the heart rate is still easing off. See stressConfig.movementShare and tailFallPerMin.
 */
export function blockMovement(blocked: Uint8Array, means: (number | null)[], steps: ArrayLike<number | undefined>, threshold: number) {
  const c = stressConfig;
  const n = means.length;
  const W = c.movementWindowMin;
  const moving = new Uint8Array(n);
  for (let w = 0; w + W <= n; w++) {
    let stepping = 0, sum = 0, count = 0, first = -1, last = -1;
    for (let m = w; m < w + W; m++) {
      if (!steps[m]) continue;
      stepping++;
      if (first < 0) first = m;
      last = m;
      if (means[m] != null) {
        sum += means[m]!;
        count++;
      }
    }
    // A band gap (no HR) neither counts towards the average nor breaks the window; a few HR minutes must remain.
    if (stepping >= c.movementStepMin && count >= 3 && sum / count >= threshold) for (let m = first; m <= last; m++) moving[m] = 1;
  }
  for (let m = 0; m < n; ) {
    if (!moving[m]) {
      m++;
      continue;
    }
    let end = m;
    while (end < n && moving[end]) end++;
    for (let j = m; j < end; j++) blocked[j] = 1;
    for (let k = 0; k < c.exertionTailMin && end + k < n; k++) {
      if (k >= c.tailCheckMin && slope(means, end + k - c.tailCheckMin, end + k) > -c.tailFallPerMin) break;
      blocked[end + k] = 1;
    }
    m = end + 1;
  }
}

/** Least-squares slope (bpm a minute) of the HR minutes in [from, to), or 0 with fewer than half of them present. */
function slope(means: (number | null)[], from: number, to: number): number {
  let n = 0, sx = 0, sy = 0, sxx = 0, sxy = 0;
  for (let m = from; m < to; m++) {
    const y = means[m];
    if (y == null) continue;
    n++;
    sx += m;
    sy += y;
    sxx += m * m;
    sxy += m * y;
  }
  const d = n * sxx - sx * sx;
  return n * 2 >= to - from && d > 0 ? (n * sxy - sx * sy) / d : 0;
}

/**
 * Version 21: each minute's reference. The baseline reference, lifted by however far the median of the previous
 * rollWindowMin minutes' still minutes sits above it beyond rollAllowanceSigma σ (once the window has rollMinStill of
 * them). A rise that lasts hours (heat, caffeine, illness) becomes the day's level; an episode of minutes to a couple
 * of hours stays above it. Trailing only, so a minute's score never changes as the day goes on.
 */
export function rollingReference(still: (number | null)[], reference: number, sigmaBpm: number): number[] {
  const c = stressConfig;
  const out = new Array<number>(still.length).fill(reference);
  const window: number[] = []; // sorted
  const insert = (v: number) => {
    let lo = 0, hi = window.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (window[mid] < v) lo = mid + 1;
      else hi = mid;
    }
    window.splice(lo, 0, v);
  };
  const remove = (v: number) => {
    let lo = 0, hi = window.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (window[mid] < v) lo = mid + 1;
      else hi = mid;
    }
    window.splice(lo, 1);
  };
  for (let m = 0; m < still.length; m++) {
    // The window is minutes [m − rollWindowMin, m): add m − 1, drop m − rollWindowMin − 1.
    if (m > 0 && still[m - 1] != null) insert(still[m - 1]!);
    const drop = m - c.rollWindowMin - 1;
    if (drop >= 0 && still[drop] != null) remove(still[drop]!);
    if (window.length < c.rollMinStill) continue;
    const median = window[Math.floor(window.length / 2)];
    out[m] = reference + Math.max(0, median - reference - c.rollAllowanceSigma * sigmaBpm);
  }
  return out;
}

/**
 * A high minute outside a run of at least `minHighRunMin` consecutive scored high minutes becomes medium
 * (`highFrom − 0.01`), so one-minute spikes don't count. An unscored minute breaks a run.
 */
export function demoteShortHighRuns(minutes: (number | null)[]): (number | null)[] {
  const { highFrom, minHighRunMin } = stressConfig;
  const out = minutes.slice();
  for (let m = 0; m < out.length; ) {
    if (out[m] == null || out[m]! < highFrom) {
      m++;
      continue;
    }
    let end = m;
    while (end < out.length && out[end] != null && out[end]! >= highFrom) end++;
    if (end - m < minHighRunMin) for (let j = m; j < end; j++) out[j] = highFrom - 0.01;
    m = end;
  }
  return out;
}

function meanOf(xs: (number | null)[]): number | null {
  let sum = 0;
  let count = 0;
  for (const x of xs) {
    if (x == null) continue;
    sum += x;
    count++;
  }
  return count ? sum / count : null;
}
