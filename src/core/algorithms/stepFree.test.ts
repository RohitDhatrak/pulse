// Version 71: without a daily total, a long still run with no step says the minute steps are missing.
import { describe, expect, it } from "vitest";
import { stepsMissing, stressConfig } from "./stress";

const N = stressConfig.stepFreeStillMin;
const still = (n: number) => Array<number | null>(n).fill(72);

describe("stepsMissing without a daily total", () => {
  it.each([null, undefined, 0])("total %s: missing from the limit on, not before", (total) => {
    expect(stepsMissing([], total, still(N - 1))).toBe(false);
    expect(stepsMissing([], total, still(N))).toBe(true);
  });

  it("one step starts the run again; asleep, unworn and exercise minutes neither count nor break it", () => {
    const steps = Array(2 * N).fill(0);
    steps[N - 10] = 12;
    expect(stepsMissing(steps, null, still(2 * N - 11))).toBe(false);
    expect(stepsMissing([], null, [...still(N - 1), ...Array(500).fill(null)])).toBe(false);
    expect(stepsMissing([], null, [...still(N / 2), ...Array(500).fill(null), ...still(N / 2)])).toBe(true);
  });

  it("with a daily total, only the total decides", () => {
    expect(stepsMissing([], 200, still(900))).toBe(false); // under 300 short
    expect(stepsMissing([5000], 5000, still(900))).toBe(false);
    expect(stepsMissing([1000], 5000, [])).toBe(true);
  });
});
