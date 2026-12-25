// Ports RecoveryScorer.kt (Charge: z-scores against personal baselines through a logistic) and the
// daily-aggregate gate from WatchRecovery.kt. Fitbit nightly HRV is a daily aggregate, so Recovery waits
// for minBaselineNights accepted prior nights.
import { foldHistory, hrvCfg, isUsable, restingHRCfg, zSpread } from "./baselines";
import { forCharge } from "./confidence";
import type { BaselineState, ScoreConfidence } from "./types";

export const wHRV = 0.55;
export const wRHR = 0.2;
export const wResp = 0.05;
export const wSleep = 0.15;
export const wSkinTemp = 0.05;
/**
 * Skin temperature (SCORING_VERSION 63) costs nothing within one SD of your own nights, then a growing penalty beyond it,
 * up to `skinTempMaxZ`. It was 1 z per °C, but nights move about 0.25 °C, so it never cost more than a point. The SD is
 * Google's 30-night one, else Pulse's baseline spread, else `skinTempDefaultSd`; never under `skinTempMinSd` °C, so a
 * very steady stretch doesn't make 0.1 °C count.
 */
export const skinTempDefaultSd = 0.3;
export const skinTempMinSd = 0.2;
export const skinTempMaxZ = 4;
export function skinTempZ(dev: number, sd?: number | null): number {
  const z = Math.abs(dev) / Math.max(sd ?? skinTempDefaultSd, skinTempMinSd) - 1;
  return z <= 0 ? 0 : -Math.min(z, skinTempMaxZ);
}
export const wRecoveryIndex = 0.05;
export const recoveryIndexScaleBpmPerHr = 2.0;
export const wActivityBalance = 0.05;
export const logisticK = 1.6;
/** Z = 0 maps to ~58%. */
export const logisticZ0 = -0.2;
export const populationMean = 58.0;
export const bandRedMax = 34.0;
export const bandYellowMax = 67.0;
/** noop's fixed sleep centre; since SCORING_VERSION 17 only the cold-start centre (personalSleepCentre). */
export const sleepPerfCenter = 0.85;
export const sleepPerfScale = 0.12;
/** Prior nights behind the personal sleep centre, and how many it needs (fewer → sleepPerfCenter). */
export const sleepCentreWindow = 28;
export const minSleepCentreNights = 7;

/**
 * Your usual sleep performance: the mean of the last `sleepCentreWindow` prior values (0–1), or the fixed 0.85 with
 * fewer than `minSleepCentreNights`. A centre only: the scale stays the fixed 0.12, because your own night-to-night
 * spread is small (about ±3 points) and dividing by it would swing Recovery ±5–7 points on ordinary nights.
 * See docs/algorithms/recovery-sleep-term.md.
 */
export function personalSleepCentre(prior: number[]): number {
  const recent = prior.slice(-sleepCentreWindow);
  if (recent.length < minSleepCentreNights) return sleepPerfCenter;
  return recent.reduce((a, b) => a + b, 0) / recent.length;
}

// Parasympathetic-saturation guard: detected and reported, deliberately NOT applied to the score.
export const satEnterZ = 0.5;
export const satFullZ = 1.5;
export const satMaxDampFraction = 0.5;

/**
 * Missing inputs (SCORING_VERSION 37). The composite averages its terms, and averaging partly independent signals cancels
 * noise, so a night with fewer terms swung more: on healthy simulated nights HRV alone read 30 % red days against 20 %
 * with every input, and a day-to-day swing of 29.5 against 22.6. The composite is now scaled by SD(full set) ÷ SD(terms
 * present), capped at 1, so a fewer-input night is as calm as a full one and never more extreme. The spreads and
 * correlations are each term's on healthy simulated nights (docs/algorithms/recovery-missing-inputs.md).
 */
export const termSd = { hrv: 1, rhr: 1, resp: 0.6, sleep: 0.4, skin: 0.35 } as const;
export type RecoveryTerm = keyof typeof termSd;
/** Pairwise correlations of the terms on healthy nights; pairs not listed are 0. */
export const termCorr: Partial<Record<`${RecoveryTerm}:${RecoveryTerm}`, number>> = { "hrv:rhr": 0.35, "hrv:sleep": 0.2, "rhr:sleep": 0.15 };
const termWeight: Record<RecoveryTerm, number> = { hrv: wHRV, rhr: wRHR, resp: wResp, sleep: wSleep, skin: wSkinTemp };
const RECOVERY_TERMS = Object.keys(termSd) as RecoveryTerm[];
const corr = (a: RecoveryTerm, b: RecoveryTerm) => (a === b ? 1 : (termCorr[`${a}:${b}`] ?? termCorr[`${b}:${a}`] ?? 0));

/** The SD of the weighted average of `terms` on healthy nights: √(wᵀ C w) ÷ Σw. */
export function compositeSd(terms: RecoveryTerm[]): number {
  let v = 0;
  let sw = 0;
  for (const a of terms) {
    sw += termWeight[a];
    for (const b of terms) v += termWeight[a] * termWeight[b] * termSd[a] * termSd[b] * corr(a, b);
  }
  return sw > 0 ? Math.sqrt(v) / sw : 0;
}

/**
 * The factor a composite of `present` terms is scaled by: SD(full) ÷ SD(present), at most 1. The full set is every
 * term but those the caller leaves out on purpose (`omit`: the Energy Bank's start leaves sleep out).
 */
export function missingInputScale(present: RecoveryTerm[], omit: RecoveryTerm[] = []): number {
  const sp = compositeSd(present);
  if (sp <= 0) return 1;
  return Math.min(1, compositeSd(RECOVERY_TERMS.filter((t) => !omit.includes(t))) / sp);
}

/** Accepted (nValid) prior nights before a daily-aggregate HRV source is scored. */
export const minBaselineNights = 7;

export interface ParasympatheticSaturation {
  /** The HRV z the easing WOULD use. Never fed to the score. */
  easedHrvZ: number;
  active: boolean;
  dampFraction: number;
}

/** `hrvZ` and `rhrZ` as recovery() builds them: higher is better for both. */
export function parasympatheticSaturation(hrvZ: number, rhrZ: number | null): ParasympatheticSaturation {
  const inactive = { easedHrvZ: hrvZ, active: false, dampFraction: 0.0 };
  if (rhrZ == null) return inactive;
  const hrvLow = -hrvZ;
  const rhrLow = rhrZ;
  if (hrvLow < satEnterZ || rhrLow < satEnterZ) return inactive;
  const couplingStrength = Math.min(hrvLow, rhrLow);
  const s = Math.max(0.0, Math.min(1.0, (couplingStrength - satEnterZ) / (satFullZ - satEnterZ)));
  const dampFraction = satMaxDampFraction * s;
  return { easedHrvZ: hrvZ * (1.0 - dampFraction), active: dampFraction > 0.0, dampFraction };
}

export type RecoveryBand = "red" | "yellow" | "green";

export function band(score: number): RecoveryBand {
  if (score < bandRedMax) return "red";
  if (score < bandYellowMax) return "yellow";
  return "green";
}

/** Mean and spread in abs-dev units, as in BaselineState (driverBaseline applies the short-history shrink). */
export interface DriverBaseline {
  mean: number;
  spread: number;
}

export const driverBaseline = (s: BaselineState): DriverBaseline => ({ mean: s.baseline, spread: zSpread(s) });

/** (value − mean) / (1.253 × spread). */
export function zScore(value: number, mean: number, spread: number): number {
  return (value - mean) / Math.max(1.253 * spread, 1e-9);
}

export interface RecoveryArgs {
  /** RMSSD-like nightly HRV, ms. */
  hrv: number;
  /** Resting HR, bpm. null drops the term (noop takes a non-null value; the term also needs a baseline). */
  rhr: number | null;
  resp?: number | null;
  /** Required: null returns null. */
  hrvBaseline: DriverBaseline | null;
  rhrBaseline?: DriverBaseline | null;
  respBaseline?: DriverBaseline | null;
  /** Rest composite / 100, or efficiency, in [0, 1]. */
  sleepPerf?: number | null;
  /** Your usual sleep performance (personalSleepCentre); absent → noop's fixed sleepPerfCenter. */
  sleepCentre?: number | null;
  /** Raw ±°C from the personal skin-temp baseline; a symmetric penalty. */
  skinTempDev?: number | null;
  /** Your night-to-night SD of skin temperature, °C (skinTempZ); absent → skinTempDefaultSd. */
  skinTempSd?: number | null;
  hrvBaselineUsable?: boolean;
  /** Overnight resting-HR slope, bpm/hour (negative = declining = good). */
  recoveryIndexSlope?: number | null;
  effortBaseline?: DriverBaseline | null;
  /** Yesterday's Effort, 0–100. */
  priorDayEffort?: number | null;
  /**
   * Terms left out on purpose, so their absence isn't scaled for (version 37): the Energy Bank's start passes
   * `["sleep"]`, since it adds sleep itself.
   */
  omit?: RecoveryTerm[];
}

/**
 * Charge in [0, 100], or null on cold start or a missing HRV baseline. Missing terms drop and renormalize, and since
 * version 37 the composite is scaled back to the full set's spread (missingInputScale).
 */
export function recovery(a: RecoveryArgs): number | null {
  if (!(a.hrvBaselineUsable ?? true)) return null;
  const hrvB = a.hrvBaseline;
  if (!hrvB) return null;

  const terms: [z: number, w: number][] = [];
  const present: RecoveryTerm[] = ["hrv"];
  // Raw HRV z: the saturation easing is not applied here (instrument-first).
  terms.push([zScore(a.hrv, hrvB.mean, hrvB.spread), wHRV]);
  if (a.rhrBaseline && a.rhr != null) {
    terms.push([zScore(a.rhrBaseline.mean, a.rhr, a.rhrBaseline.spread), wRHR]);
    present.push("rhr");
  }
  if (a.resp != null && a.respBaseline) {
    terms.push([zScore(a.respBaseline.mean, a.resp, a.respBaseline.spread), wResp]);
    present.push("resp");
  }
  if (a.sleepPerf != null) {
    terms.push([(a.sleepPerf - (a.sleepCentre ?? sleepPerfCenter)) / sleepPerfScale, wSleep]);
    present.push("sleep");
  }
  if (a.skinTempDev != null) {
    terms.push([skinTempZ(a.skinTempDev, a.skinTempSd), wSkinTemp]);
    present.push("skin");
  }
  // noop's two extra terms (never passed by the pipeline) are averaged in but left out of the missing-input scale.
  if (a.recoveryIndexSlope != null) terms.push([-a.recoveryIndexSlope / recoveryIndexScaleBpmPerHr, wRecoveryIndex]);
  if (a.priorDayEffort != null && a.effortBaseline) {
    terms.push([zScore(a.effortBaseline.mean, a.priorDayEffort, a.effortBaseline.spread), wActivityBalance]);
  }

  const totalWeight = terms.reduce((s, [, w]) => s + w, 0);
  if (totalWeight <= 0.0) return null;
  const z = terms.reduce((s, [t, w]) => s + t * w, 0) / totalWeight;
  return logisticScore(z * missingInputScale(present, a.omit));
}

export function logisticScore(compositeZ: number): number {
  const score = 100.0 / (1.0 + Math.exp(-logisticK * (compositeZ - logisticZ0)));
  return Math.max(0.0, Math.min(100.0, score));
}

export interface RecoveryStateArgs
  extends Omit<RecoveryArgs, "hrvBaseline" | "rhrBaseline" | "respBaseline" | "effortBaseline" | "hrvBaselineUsable"> {
  hrvBaseline: BaselineState;
  rhrBaseline?: BaselineState | null;
  respBaseline?: BaselineState | null;
  effortBaseline?: BaselineState | null;
}

/** The BaselineState overload: gates on hrvBaseline usable, and treats an unusable RHR baseline as absent. */
export function recoveryFromStates(a: RecoveryStateArgs): number | null {
  return recovery({
    ...a,
    hrvBaseline: driverBaseline(a.hrvBaseline),
    rhrBaseline: a.rhrBaseline && isUsable(a.rhrBaseline) ? driverBaseline(a.rhrBaseline) : null,
    respBaseline: a.respBaseline ? driverBaseline(a.respBaseline) : null,
    effortBaseline: a.effortBaseline ? driverBaseline(a.effortBaseline) : null,
    hrvBaselineUsable: isUsable(a.hrvBaseline),
  });
}

export interface GatedRecoveryArgs extends Omit<RecoveryStateArgs, "hrv"> {
  hrv: number | null;
}

/**
 * WatchRecovery's honesty gate over the full term set: null + calibrating unless tonight's HRV exists, the
 * HRV baseline is usable, and it has accepted at least minBaselineNights nights.
 */
export function gatedRecovery(a: GatedRecoveryArgs): { recovery: number | null; confidence: ScoreConfidence } {
  const calibrating = { recovery: null, confidence: "calibrating" as const };
  const { hrv, hrvBaseline } = a;
  if (hrv == null || !isUsable(hrvBaseline) || hrvBaseline.nValid < minBaselineNights) return calibrating;
  const score = recoveryFromStates({ ...a, hrv });
  if (score == null) return calibrating;
  return { recovery: score, confidence: forCharge(hrv, hrvBaseline) };
}

/** WatchRecovery.compute: HRV + RHR only, baselines folded from raw histories (oldest first). */
export function watchRecovery(
  todayHrv: number | null,
  todayRhr: number | null,
  hrvHistory: number[],
  rhrHistory: number[],
): { recovery: number | null; confidence: ScoreConfidence } {
  return gatedRecovery({
    hrv: todayHrv,
    rhr: todayRhr,
    hrvBaseline: foldHistory(hrvHistory, hrvCfg),
    rhrBaseline: foldHistory(rhrHistory, restingHRCfg),
  });
}
