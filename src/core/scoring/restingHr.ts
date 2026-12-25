// Ports SleepStager.sessionRestingHR (SleepStager.kt L3242): the lowest gated 5-minute mean HR inside a
// sleep. Recovery's RHR term and its 2 bpm floor were tuned on this construct.
import type { HrSample } from "./types";

/** A bin must hold at least this many samples to win the floor. */
export const rhrMinBinSamples = 5;
/** A bin mean below this is a dropout artefact and cannot win. */
export const rhrMinPlausibleBpm = 25.0;
/** pulse addition, not noop: minutes with at least one HR sample needed before the night has a resting HR. */
export const minHrMinutes = 30;

/**
 * Resting HR (bpm, integer) for a sleep window [start, end], or null. Bins are [t, t + 300) except the
 * final one, which closes on `end`. If no bin passes the gates, falls back to the lowest bin mean.
 */
export function sessionRestingHR(start: number, end: number, hr: HrSample[], minMinutes = minHrMinutes): number | null {
  const seg = hr.filter((s) => s.ts >= start && s.ts <= end);
  if (seg.length === 0) return null;
  if (new Set(seg.map((s) => Math.floor(s.ts / 60))).size < minMinutes) return null;

  const windowS = 5 * 60;
  const gatedMeans: number[] = [];
  const allMeans: number[] = [];
  let t = start;
  do {
    const isFinal = t + windowS >= end;
    const win = seg.filter((s) => s.ts >= t && (isFinal || s.ts < t + windowS));
    if (win.length > 0) {
      const mean = win.reduce((a, s) => a + s.bpm, 0) / win.length;
      allMeans.push(mean);
      if (win.length >= rhrMinBinSamples && mean >= rhrMinPlausibleBpm) gatedMeans.push(mean);
    }
    t += windowS;
  } while (t < end);

  if (gatedMeans.length > 0) return Math.round(Math.min(...gatedMeans));
  if (allMeans.length > 0) return Math.round(Math.min(...allMeans));
  return Math.round(seg.reduce((a, s) => a + s.bpm, 0) / seg.length);
}

/** Resting HR for Strain's zones on a day without Google's daily value (SCORING_VERSION 66). */
export const restingFallbackConfig = {
  /** Google's last value stands in for this many days (it moves under 1 bpm a day on the owner's data). */
  carryDays: 30,
  /**
   * Else Pulse's sleep estimate plus this many bpm (*tunable*): the lowest 5 minutes of sleep sit under Google's daily
   * value, by 11.8 on average on the owner's nights (9 to 14 on most) and 8.6 in an earlier check.
   */
  sessionGapBpm: 10,
};

export type DailyRestingSource = "daily" | "carried" | "session" | "default";

/**
 * The resting HR a day's zones start from: Google's value for the day, else its last one, else the sleep estimate moved
 * to the same level, else the default. Before version 66 the raw sleep estimate stood in and lowered every zone: Effort
 * read about 40 % higher. `carried` is the last earlier value within `carryDays`.
 */
export function dailyRestingHr(daily: number | null, carried: number | null, session: number | null, fallback: number): { value: number; source: DailyRestingSource } {
  if (daily != null) return { value: daily, source: "daily" };
  if (carried != null) return { value: carried, source: "carried" };
  if (session != null) return { value: session + restingFallbackConfig.sessionGapBpm, source: "session" };
  return { value: fallback, source: "default" };
}
