// Own algorithm (docs/algorithms/health-monitor.md): last night's five vitals against personal ranges
// (Google's where the caller has them, else baseline mean ± 2.5σ from the Winsorized EWMA baselines), plus noop's
// illness signal as the combined flag. SpO2 is one-sided and, since SCORING_VERSION 22, judged against your own normal:
// low at 2 points below it (or its 2.5σ range, if narrower) or below a 92 % safety floor. The old fixed 95 % floor
// flagged most ordinary nights for anyone whose healthy nightly average is 94–96 %.
import { foldHistory, hrvCfg, isUsable, respCfg, restingHRCfg, skinTempCfg, zSigma } from "../scoring/baselines";
import { illnessFromDays, minCorroboratingSignals, raiseThreshold, type IllnessContext, type IllnessDay, type IllnessResult } from "../scoring/illness";
import type { MetricCfg } from "../scoring/types";

export const healthMonitorConfig = {
  /**
   * Range half-width in σ for Pulse's own ranges (SCORING_VERSION 16; was 2): healthy nights flagged about 1 in 32
   * instead of 1 in 10, full illness still caught. Google's ranges are used as given. See health-monitor.md § Why.
   */
  rangeSigmas: 2.5,
  /**
   * Skin temperature with Google's baseline: ± this many of Google's 30-night SD (`temp_sd_c`), built in the pipeline.
   * Kept at 2 with Google's other ranges, which version 16 leaves as they are until real data shows their width.
   */
  googleTempSdMultiple: 2,
  /**
   * SpO2 below this is low whatever your normal, from the first night (version 22; was a 95 % floor). Catches a slow
   * decline the baseline would follow. A nightly average of 91 is low at sea level; at altitude it can be normal.
   */
  spo2SafetyFloorPct: 92,
  /** SpO2 this many points below your normal is low however variable your nights are (version 22). */
  spo2MaxDropPct: 2,
  /** Home names SpO2 only below the safety floor or at least this many points below your normal (version 22). */
  spo2HomeDropPct: 3,
  /** SpO2 baseline (*tunable*): plausible 70–100 %, floor spread 0.5 points. */
  spo2Cfg: { minVal: 70, maxVal: 100, floorSpread: 0.5, halfLifeB: 14, halfLifeS: 21 } as MetricCfg,
  /** Skin-temperature deviation baseline, °C (*tunable*): ±5 °C plausible, skin_temp's floor spread. */
  skinTempDevCfg: { ...skinTempCfg, minVal: -5, maxVal: 5 } as MetricCfg,
};

export type VitalKey = "restingHr" | "hrv" | "resp" | "spo2" | "skinTempDev";
export type VitalStatus = "in_range" | "high" | "low" | "no_data";

/** One night, oldest first; the last row is the night being shown. */
export interface HealthMonitorDay extends IllnessDay {
  /** Nightly SpO2, %. */
  spo2?: number | null;
}

export interface VitalReading {
  key: VitalKey;
  value: number | null;
  /** null while the baseline is not usable and no range was given. */
  range: { low: number; high: number } | null;
  /** Where the range came from: Google's own, or Pulse's baseline. */
  rangeSource?: "google" | "pulse";
  /** no_data when the value or a usable baseline is missing. */
  status: VitalStatus;
  /** SpO2 only: your normal (the baseline centre), for "below your usual" (version 22). */
  usual?: number;
}

/** Whether a low SpO2 belongs on Home: below the safety floor, or at least spo2HomeDropPct below your normal. */
export function spo2NeedsHome(r: VitalReading): boolean {
  const c = healthMonitorConfig;
  if (r.key !== "spo2" || r.status !== "low" || r.value == null) return false;
  return r.value < c.spo2SafetyFloorPct || (r.usual != null && r.value <= r.usual - c.spo2HomeDropPct);
}

export interface HealthMonitorResult {
  vitals: VitalReading[];
  /** "N of 5 in range". */
  inRange: number;
  /** Vitals that are high or low. */
  flagged: number;
  illness: IllnessResult & { baselineTrusted: boolean };
}

/** The illness flag: raised, or a logged illness that the numbers agree with. */
export const illnessRaised = (i: Pick<IllnessResult, "level" | "score" | "signalCount"> & { baselineTrusted?: boolean }) =>
  i.level === "raised" || (i.level === "alreadyUnwell" && i.baselineTrusted !== false && i.score >= raiseThreshold && i.signalCount >= minCorroboratingSignals);

const vitals: [VitalKey, (d: HealthMonitorDay) => number | null | undefined, MetricCfg][] = [
  ["restingHr", (d) => d.rhr, restingHRCfg],
  ["hrv", (d) => d.hrv, hrvCfg],
  ["resp", (d) => d.resp, respCfg],
  ["spo2", (d) => d.spo2, healthMonitorConfig.spo2Cfg],
  ["skinTempDev", (d) => d.skinTempDev, healthMonitorConfig.skinTempDevCfg],
];

/**
 * @param days nightly rows oldest first; the newest is shown, the rest are its history. Use the same causal
 *   `skinTempDev` (°C from the skin-temperature baseline) that Recovery uses.
 * @param journal same-day confounders for the illness signal.
 * @param ranges the latest night's ranges from Google; a vital given one uses it instead of its baseline.
 */
export function healthMonitor(
  days: HealthMonitorDay[],
  journal: Omit<IllnessContext, "baselineTrusted"> = {},
  ranges: Partial<Record<VitalKey, { low: number; high: number }>> = {},
): HealthMonitorResult {
  const c = healthMonitorConfig;
  const latest = days.at(-1);
  const prior = days.slice(0, -1);
  const readings = vitals.map(([key, pick, cfg]): VitalReading => {
    const value = latest ? (pick(latest) ?? null) : null;
    const given = ranges[key];
    if (given) {
      const status: VitalStatus = value == null ? "no_data" : value < given.low ? "low" : value > given.high ? "high" : "in_range";
      return { key, value, range: given, rangeSource: "google", status };
    }
    const state = foldHistory(prior.map((d) => pick(d) ?? null), cfg);
    if (!isUsable(state)) {
      // SpO2 under the safety floor is low even before a baseline exists.
      if (key === "spo2" && value != null && value < c.spo2SafetyFloorPct) {
        return { key, value, range: { low: c.spo2SafetyFloorPct, high: 100 }, rangeSource: "pulse", status: "low" };
      }
      return { key, value, range: null, status: "no_data" };
    }
    if (key === "spo2") {
      // One-sided: never high. Low at your normal minus the smaller of 2.5σ and 2 points, but never below the floor.
      const low = Math.max(c.spo2SafetyFloorPct, state.baseline - Math.min(c.rangeSigmas * zSigma(state), c.spo2MaxDropPct));
      const status: VitalStatus = value == null ? "no_data" : value < low ? "low" : "in_range";
      return { key, value, range: { low, high: 100 }, rangeSource: "pulse", status, usual: state.baseline };
    }
    const low = state.baseline - c.rangeSigmas * zSigma(state);
    const high = state.baseline + c.rangeSigmas * zSigma(state);
    const status: VitalStatus = value == null ? "no_data" : value < low ? "low" : value > high ? "high" : "in_range";
    return { key, value, range: { low, high }, rangeSource: "pulse", status };
  });
  return {
    vitals: readings,
    inRange: readings.filter((r) => r.status === "in_range").length,
    flagged: readings.filter((r) => r.status === "high" || r.status === "low").length,
    illness: illnessFromDays(days, journal),
  };
}
