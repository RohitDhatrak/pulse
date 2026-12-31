// The audit's P4 setup (docs/algorithms/journal-impact.md § Habits in runs): a habit with no effect, on 30 % of days and in
// runs, beside 8 independent tags, while Recovery carries over from day to day.
import { afterEach, describe, expect, it } from "vitest";
import { journalImpact, journalImpactConfig, mulberry32 } from "./journalImpact";

const DAY_MS = 86_400_000;
const day = (i: number) => new Date(Date.parse("2026-07-01T00:00:00Z") + i * DAY_MS).toISOString().slice(0, 10);
const N = 90;

/** Share of users whose habit reads as a clear effect on Recovery. `effect`: its true points. */
function clearShare(users: number, lag1: number, run: number, effect = 0) {
  let clear = 0;
  for (let u = 0; u < users; u++) {
    const r = mulberry32(1000 * u + 7);
    const g = () => Math.sqrt(-2 * Math.log(1 - r())) * Math.cos(2 * Math.PI * r());
    const leave = 1 / run;
    const enter = (0.3 * leave) / 0.7;
    let on = r() < 0.3;
    let x = g();
    const entries = [];
    const outcomes = [];
    for (let i = 0; i < N; i++) {
      on = on ? r() >= leave : r() < enter;
      const tags: Record<string, boolean> = {};
      if (r() < 0.85) {
        tags.habit = on;
        for (let k = 0; k < 8; k++) tags[`t${k}`] = r() < 0.3;
      }
      entries.push({ day: day(i), tags });
      x = lag1 * x + Math.sqrt(1 - lag1 ** 2) * g();
      outcomes.push({ day: day(i + 1), recovery: 60 + 18 * x + (on ? effect : 0), hrvZ: x + 0.5 * g(), sleepPerf: 85 + 6 * g() });
    }
    const label = journalImpact(entries, outcomes, day(N)).find((t) => t.tag === "habit")?.effects.recovery.label;
    if (label === (effect < 0 ? "negative" : "positive") || (effect === 0 && label === "negative")) clear++;
  }
  return clear / users;
}

const { maxLag1 } = journalImpactConfig;
afterEach(() => void (journalImpactConfig.maxLag1 = maxLag1));
const version2 = <T>(f: () => T) => {
  journalImpactConfig.maxLag1 = 0; // no correction
  const v = f();
  journalImpactConfig.maxLag1 = maxLag1;
  return v;
};

describe("journal impact when Recovery carries over (version 3 of the method)", () => {
  it("a habit in week-long runs with no effect is rarely clear", () => {
    const now = [0.4, 0.6].map((lag) => clearShare(300, lag, 7));
    const before = [0.4, 0.6].map((lag) => version2(() => clearShare(300, lag, 7)));
    console.info("clear with no effect, runs of 7, lag 0.4 / 0.6:", { before, now });
    expect(before[1]).toBeGreaterThan(0.06);
    expect(now[0]).toBeLessThan(0.03);
    expect(now[1]).toBeLessThan(0.04);
  });

  it("a real effect on scattered days is found about as often as before", () => {
    const now = clearShare(300, 0.4, 1.43, -15); // 1 / 0.7: independent days
    const before = version2(() => clearShare(300, 0.4, 1.43, -15));
    console.info("a real −15 found, independent days, lag 0.4:", { before, now });
    expect(now).toBeGreaterThan(before - 0.05);
  });

  it("independent days read as before", () => {
    expect(Math.abs(clearShare(300, 0, 1.43) - version2(() => clearShare(300, 0, 1.43)))).toBeLessThan(0.015);
  });
});
