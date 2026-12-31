// Own algorithm (docs/algorithms/energy-bank.md): a 0–100 reserve that starts at wake from Recovery's body signals
// and sleep performance, drains per minute with time awake, Edwards-weighted HR load and high stress, and
// recharges in calm still minutes and naps. Since SCORING_VERSION 20 the start uses Recovery without its own sleep
// term, so last night's sleep counts once (it counted 0.69 per point instead of 0.4).
import { zoneWeight } from "../scoring/strain";
import { stressConfig, type Interval } from "./stress";

export const energyBankConfig = {
  /** Start-of-day weights (spec): Recovery from its body signals only, and sleep performance. */
  wRecovery: 0.6,
  wSleep: 0.4,
  /** Basal drain per awake minute (*tunable*; not in the plan's spec, see the doc). */
  k0: 0.025,
  /** Drain per step in a minute below zone 1 (*tunable*): everyday walking costs energy its heart rate doesn't show. */
  kStep: 0.0015,
  /** The most a day's minute steps are scaled down to match its daily total (version 70). */
  minStepScale: 0.7,
  /** Drain per minute per Edwards zone weight, 1–5 (*tunable*). */
  k1: 0.12,
  /** Drain per minute at stress ≥ stressConfig.highFrom (*tunable*). */
  k2: 0.08,
  /** Recharge per calm still minute, stress < stressConfig.mediumFrom (*tunable*). */
  k3: 0.01,
  /** Recharge per minute asleep in a nap, spread over the nap (*tunable*; the whole session counted before version 75). */
  k4: 0.25,
  /** Nap minutes asleep that recharge in one bank (version 75): a 3-hour sick afternoon in bed gave +45 points. */
  maxNapAsleepMin: 90,
  /** Below this level every drain shrinks in proportion, so a low bank keeps falling but never sits at 0 (*tunable*). */
  lowFrom: 20,
  /** Drain minutes this close together join one episode (*tunable*). */
  episodeGapMin: 5,
  /** The same for stress, whose high minutes come and go (version 75): a calm day's "top drain" was a 1-point fragment. */
  stressGapMin: 60,
  /** Heart-rate load this soon after a workout is that workout's (version 75), not a separate "Activity". */
  workoutTailMin: 30,
  /** The longest a bank runs after wake without a next sleep (version 54). */
  maxHoursAwake: 24,
  /** Past midnight with no sleep synced yet, the live bank runs this long after the last step (version 54). */
  awakeAfterStepMin: 30,
};

/**
 * When a day's bank stops (version 54): the next main sleep's start, across midnight too, at most `maxHoursAwake`
 * after wake. Without one, the day's last heart rate (or its end), as before. While the next day is the live one and
 * its sleep hasn't synced, the bank runs on past midnight as long as you are moving: to `awakeAfterStepMin` after the
 * last step, and no further than the latest heart rate, so a night already being slept isn't drained as awake.
 * Before version 54 the bank stopped at midnight: an after-midnight bedtime's last hours, and a night shift, were in
 * no bank. docs/algorithms/energy-bank.md § Why version 54.
 */
export function bankUntil(a: {
  wake: number;
  dayEnd: number;
  nextSleepStart: number | null;
  lastHrTs: number | null;
  live: boolean;
  next?: { lastHrTs: number | null; lastStepTs: number | null };
}): number {
  const cap = a.wake + energyBankConfig.maxHoursAwake * 3600;
  if (a.nextSleepStart != null && a.nextSleepStart > a.wake) return Math.min(a.nextSleepStart, cap);
  const today = a.lastHrTs != null ? Math.min(a.dayEnd, a.lastHrTs + 60) : a.dayEnd;
  const n = a.next;
  if (!a.live || n?.lastHrTs == null || n.lastStepTs == null) return today;
  return Math.max(today, Math.min(n.lastHrTs + 60, n.lastStepTs + energyBankConfig.awakeAfterStepMin * 60, cap));
}

/**
 * A day's minute steps scaled down to its daily total (version 70). The minutes keep the larger of band and phone, which
 * are slightly out of step, so they add up to more: 17 % on the owner's days, 35 % at most. Never scaled up (missing steps
 * are `unplacedSteps`), and by at most `minStepScale`: beyond that the total is still catching up with the minutes.
 */
export function stepsToTotal(steps: (number | null)[], total: number | null | undefined): (number | null)[] {
  const sum = steps.reduce<number>((a, v) => a + (v ?? 0), 0);
  if (total == null || sum <= total) return steps;
  const k = Math.max(energyBankConfig.minStepScale, total / sum);
  return steps.map((v) => (v == null ? null : v * k));
}

/** Edwards zone weight (0–5) of each minute's mean HR, or null without HR. */
export const minuteLoad = (meanHr: (number | null)[], restingHR: number, maxHR: number): (number | null)[] =>
  meanHr.map((bpm) => (bpm == null ? null : zoneWeight(bpm, restingHR, maxHR - restingHR)));

export interface EnergyBankInput {
  /** Local midnight that starts the minute grid, unix seconds (the same grid as stress()). */
  start: number;
  /** The main sleep's end, unix seconds. The curve starts here. */
  wake: number;
  /** Last moment to compute, unix seconds: tonight's bedtime once known, else now, else the day's end. */
  until: number;
  /**
   * 0–100: Recovery from its body signals only (HRV, resting HR, breathing, skin temperature), its own sleep term
   * left out (`recovery()` with no `sleepPerf`), so last night's sleep counts once, through `sleepPerformance`.
   */
  recoveryWithoutSleep: number;
  /** 0–100. */
  sleepPerformance: number;
  /** Edwards zone weight per minute (minuteLoad). */
  load: (number | null)[];
  /** stress().minutes. */
  stress: (number | null)[];
  /** Steps per minute. Omitted: none. */
  steps?: (number | null)[];
  /**
   * Steps known from the day's total but not by minute (version 64): `count` spread evenly over the minutes from wake to
   * `end` (unix seconds) that have no steps, zone load or nap. Their drain is in no episode, since its time is unknown.
   */
  unplacedSteps?: { count: number; end: number };
  /** Naps after wake; `asleepMin` when known, else the whole nap counts as asleep. They recharge at k4 and nothing else applies. */
  naps: (Interval & { asleepMin?: number | null })[];
  /** Workouts, so HR load inside one is labelled with its name. */
  workouts?: (Interval & { label: string })[];
}

export interface Drain {
  /** The workout's label, "Activity" for HR load and steps outside workouts, or "Stress". */
  label: string;
  kind: "workout" | "activity" | "stress";
  /** Unix seconds, [start, end). */
  start: number;
  end: number;
  /** Energy points drained. */
  amount: number;
}

export interface EnergyBankResult {
  startLevel: number;
  /** Level at the end of each grid minute from wake to `until`; null outside that span. */
  curve: (number | null)[];
  /** The last computed level. */
  current: number;
  /** Points earned back: naps and calm still minutes (before the 0–100 clamp). */
  charged: number;
  /** The three biggest drain episodes, largest first. The basal drain is not listed. */
  topDrains: Drain[];
}

const clamp = (x: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, x));

/** The level at wake: 0.6 × Recovery's body signals + 0.4 × sleep performance, within 0–100. */
export function energyStart(recoveryWithoutSleep: number, sleepPerformance: number): number {
  const c = energyBankConfig;
  return clamp(c.wRecovery * recoveryWithoutSleep + c.wSleep * sleepPerformance, 0, 100);
}

export function energyBank(input: EnergyBankInput): EnergyBankResult {
  const c = energyBankConfig;
  const { start, load, stress } = input;
  const n = Math.max(load.length, stress.length);
  const minuteOf = (ts: number) => clamp(Math.floor((ts - start) / 60), 0, n);
  const inAny = <T extends Interval>(ts: number, xs: T[] = []) => xs.find((x) => ts < x.end && ts + 60 > x.start);
  const startLevel = energyStart(input.recoveryWithoutSleep, input.sleepPerformance);

  const curve: (number | null)[] = new Array(n).fill(null);
  const open = new Map<string, Drain>();
  const episodes: Drain[] = [];
  const drain = (label: string, kind: Drain["kind"], ts: number, amount: number) => {
    const ep = open.get(label);
    if (ep && ts - ep.end <= (kind === "stress" ? c.stressGapMin : c.episodeGapMin) * 60) {
      ep.end = ts + 60;
      ep.amount += amount;
      return;
    }
    const next = { label, kind, start: ts, end: ts + 60, amount };
    open.set(label, next);
    episodes.push(next);
  };

  let level = startLevel;
  let charged = 0;
  let napLeft = c.maxNapAsleepMin;
  const until = Math.min(n, Math.ceil((input.until - start) / 60));
  const lost = input.unplacedSteps;
  const empty = (m: number) => lost != null && start + m * 60 < lost.end && !load[m] && !input.steps?.[m] && !inAny(start + m * 60, input.naps);
  let gaps = 0;
  for (let m = minuteOf(input.wake); m < until; m++) if (empty(m)) gaps++;
  for (let m = minuteOf(input.wake); m < until; m++) {
    const ts = start + m * 60;
    const nap = inAny(ts, input.naps);
    if (nap) {
      const asleep = Math.min(napLeft, nap.asleepMin == null ? 1 : clamp(nap.asleepMin / Math.max(1, (nap.end - nap.start) / 60), 0, 1));
      napLeft -= asleep;
      charged += c.k4 * asleep;
      level += c.k4 * asleep;
    } else {
      const ease = Math.min(1, level / c.lowFrom);
      level -= c.k0 * ease;
      if (empty(m)) level -= ((c.kStep * lost!.count) / gaps) * ease;
      const w = load[m] ?? 0;
      // Steps count only below zone 1: above it, the heart rate already has them.
      const moved = (w > 0 ? c.k1 * w : c.kStep * (input.steps?.[m] ?? 0)) * ease;
      if (moved > 0) {
        const workout =
          inAny(ts, input.workouts) ?? (w > 0 ? input.workouts?.find((x) => ts >= x.end && ts < x.end + c.workoutTailMin * 60) : undefined);
        drain(workout ? workout.label : "Activity", workout ? "workout" : "activity", ts, moved);
        level -= moved;
      }
      const s = stress[m];
      if (s != null && s >= stressConfig.highFrom) {
        drain("Stress", "stress", ts, c.k2 * ease);
        level -= c.k2 * ease;
      } else if (s != null && s < stressConfig.mediumFrom) {
        level += c.k3;
        charged += c.k3;
      }
    }
    level = clamp(level, 0, 100);
    curve[m] = level;
  }

  const topDrains = episodes.sort((a, b) => b.amount - a.amount).slice(0, 3);
  return { startLevel, curve, current: level, charged, topDrains };
}
