import { describe, expect, it } from "vitest";
import type { ChargeDriver } from "@/core/scoring/drivers";
import type { DayRow } from "./common";
import { contributors, insightOf } from "./recovery";

const row = (value: number | null, inputs: object, rhr: { mean: number; sd: number }) =>
  ({
    metrics: { rhrBpm: 66, nonRemHrBpm: 58 },
    recovery: { value, drivers: [], stale: [], inputs, baselines: { rhr: { ...rhr, status: "trusted", nValid: 30 } } },
  }) as unknown as DayRow;
const rhrOf = (r: DayRow) => contributors(r, true).find((c) => c.key === "rhr")!;

describe("the resting heart rate row", () => {
  const sleeping = { rhr: 58, rhrSource: "sleep", sleepHr: 58, dailyRhr: 66 };

  it.each([72, null])("shows one series: label, value and baseline (Recovery %s)", (value) => {
    expect(rhrOf(row(value, sleeping, { mean: 57, sd: 2 }))).toMatchObject({
      label: "Sleeping heart rate",
      metric: { value: 58 },
      baseline: { mean: 57, sd: 2 },
    });
  });

  it("a night on Google's daily value keeps it, scored or not", () => {
    const daily = { rhr: 66, rhrSource: "daily", sleepHr: null, dailyRhr: 66 };
    for (const value of [72, null]) expect(rhrOf(row(value, daily, { mean: 65, sd: 2 }))).toMatchObject({ label: "Resting heart rate", metric: { value: 66 } });
  });
});

describe("insightOf", () => {
  it("a signal worth a point is not named as a cause (audit issue 56)", () => {
    const d = (label: ChargeDriver["label"], deltaPoints: number) => ({ label, deltaPoints }) as ChargeDriver;
    expect(insightOf([d("HEART_RATE_VARIABILITY", 1), d("RESTING_HEART_RATE", -1)])).toBe(insightOf([]));
    expect(insightOf([d("HEART_RATE_VARIABILITY", 9), d("RESTING_HEART_RATE", -1)])).not.toBe(insightOf([]));
    expect(insightOf([d("HEART_RATE_VARIABILITY", 9), d("RESTING_HEART_RATE", -1)])).toBe(insightOf([d("HEART_RATE_VARIABILITY", 9)]));
  });
});
