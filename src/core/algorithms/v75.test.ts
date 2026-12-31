// SCORING_VERSION 75: the October audit's remaining items (docs/algorithms/*, "version 75").
import { describe, expect, it } from "vitest";
import { illnessFromDays, type IllnessDay } from "../scoring/illness";
import { energyBank, type EnergyBankInput } from "./energyBank";
import { currentVo2max, fitnessLevel } from "./fitnessLevel";
import { healthspan, type HealthspanDay } from "./healthspan";
import { journalImpact } from "./journalImpact";
import { sleepRegularityIndex } from "./sleepRegularity";
import { strainTarget } from "./strainTarget";

const iso = (i: number) => new Date(Date.UTC(2026, 0, 1 + i)).toISOString().slice(0, 10);

describe("Energy Bank", () => {
  const wake = 1_790_000_000 - (1_790_000_000 % 60);
  const bank = (over: Partial<EnergyBankInput>) =>
    energyBank({ start: wake, wake, until: wake + 10 * 3600, recoveryWithoutSleep: 60, sleepPerformance: 80, load: Array(600).fill(0), stress: Array(600).fill(null), naps: [], ...over });

  it("a nap recharges its minutes asleep, 90 at most", () => {
    const nap = (min: number, asleepMin: number | null) => bank({ naps: [{ start: wake + 3600, end: wake + 3600 + min * 60, asleepMin }] }).charged;
    expect(nap(60, 40)).toBeCloseTo(10, 6);
    expect(nap(60, null)).toBeCloseTo(15, 6);
    expect(nap(240, 200)).toBeCloseTo(22.5, 6);
  });

  it("the minutes after a workout are its own, and stress that comes and goes is one drain", () => {
    const load = Array.from({ length: 600 }, (_, m) => (m >= 60 && m < 115 ? 2 : 0));
    const stress = Array.from({ length: 600 }, (_, m) => (m >= 200 && m < 400 && m % 20 < 3 ? 2.5 : null));
    const drains = bank({ load, stress, workouts: [{ start: wake + 60 * 60, end: wake + 100 * 60, label: "Run" }] }).topDrains;
    expect(drains.map((d) => d.label).sort()).toEqual(["Run", "Stress"]);
  });
});

describe("illness baseline for part-time wearers", () => {
  it("is trusted from 60 nights when the 30 before hold too few values", () => {
    const days = (every: number) => Array.from({ length: 80 }, (_, i): IllnessDay => ({ day: iso(i), ...(i % every === 0 ? { rhr: 55 + (i % 3), hrv: 60 + (i % 5), resp: 14, skinTempDev: 0 } : { rhr: null, hrv: null, resp: null, skinTempDev: null }) }));
    expect(illnessFromDays(days(3)).baselineTrusted).toBe(true);
    expect(illnessFromDays(days(7)).baselineTrusted).toBe(false);
  });
});

describe("VO2 max source", () => {
  const run = (age: number) => ({ value: 52, day: "run", age });
  const daily = (age: number) => ({ value: 41, day: "daily", age });

  it("a run gives way to the daily estimate without a jump, and nothing older than 90 days counts", () => {
    const at = (age: number) => currentVo2max(run(age), daily(0))!;
    expect(at(14)).toMatchObject({ value: 52, source: "run" });
    expect(at(52)).toMatchObject({ value: 46.5, source: "blend" });
    let last = 52;
    for (let age = 0; age <= 95; age++) {
      expect(Math.abs(at(age).value - last)).toBeLessThan(0.2);
      last = at(age).value;
    }
    expect(at(90)).toMatchObject({ value: 41, source: "daily" });
    expect(currentVo2max(null, daily(90))).toBeNull();
    expect(currentVo2max(run(40), null)).toMatchObject({ value: 52, source: "run" });
  });

  it("a value that isn't a number has no level", () => {
    for (const [v, age] of [[NaN, 30], [40, NaN], [0, 30], [Infinity, 30]]) expect(fitnessLevel(v, age, "male")).toBeNull();
  });
});

describe("Healthspan's lean mass", () => {
  const days = (extra: Partial<HealthspanDay>) =>
    Array.from({ length: 60 }, (_, i): HealthspanDay => ({ day: iso(i), sleepMin: 440, sri: 80, steps: 8000, zone13Min: 20, zone45Min: 5, restingHr: 60, ...extra }) as HealthspanDay);
  const lean = (extra: Partial<HealthspanDay>, heightCm = 178) => {
    const c = healthspan(days(extra), { age: 40, sex: "male", heightCm }, iso(59))!.contributions.find((x) => x.key === "leanMass")!;
    return !c.estimated;
  };

  it("leaves out a wrong unit", () => {
    expect(lean({ weightKg: 78, bodyFatPct: 20 })).toBe(true);
    expect(lean({ weightKg: 78, bodyFatPct: 0.2 })).toBe(false);
    expect(lean({ weightKg: 78, bodyFatPct: 20 }, 1.78)).toBe(false);
    expect(lean({ weightKg: 172, bodyFatPct: 5 })).toBe(false); // pounds
  });
});

describe("Strain Target after a break", () => {
  const rule = (priorLoad: number[]) => strainTarget({ priorLoad, priorRecovery: priorLoad.map(() => 60), recovery: 60, acwr: 1 } as Parameters<typeof strainTarget>[0])!.acwrRule;
  const weeks = (rest: number) => [...Array.from({ length: 56 }, (_, i) => (i % 7 === 0 ? 120 : 5)), 120, ...Array(rest).fill(5)];

  it("someone who trains once a week isn't returning in the week, but is after 11 days", () => {
    expect([5, 6, 10, 11].map((n) => rule(weeks(n)))).toEqual([null, null, null, "returning"]);
  });

  it("someone who trains every other day is returning after 5", () => {
    const l = Array.from({ length: 57 }, (_, i) => (i % 2 === 0 ? 120 : 5));
    expect([rule([...l, 5, 5, 5, 5]), rule([...l, 5, 5, 5, 5, 5])]).toEqual([null, "returning"]);
  });
});

describe("sleep regularity when the clocks change", () => {
  it("the same clock times score 100, an hour shifted on one night does not", () => {
    // Noon to noon; the clocks go forward an hour in day 3.
    const noon = Date.UTC(2026, 2, 5, 12) / 1000;
    const starts = Array.from({ length: 8 }, (_, d) => noon + d * 86_400 - (d > 3 ? 3600 : 0));
    const covered = Array(7).fill(true);
    const clock = starts.slice(0, 7).map((s, d) => ({ start: s + 11 * 3600, end: starts[d + 1] - 5 * 3600 }));
    expect(sleepRegularityIndex(clock, noon, covered, starts)).toBeCloseTo(100, 6);
    expect(sleepRegularityIndex(clock, noon, covered)!).toBeLessThan(98.5); // absolute days, as before
  });
});

describe("journal impact", () => {
  it("an illness on the last day leaves the day before out", () => {
    const entries = Array.from({ length: 30 }, (_, i) => ({ day: iso(i), tags: { alcohol: i % 3 === 0 } }));
    const outcomes = Array.from({ length: 31 }, (_, i) => ({ day: iso(i), recovery: 50 + (i % 7), hrvZ: 0, sleepPerf: 85 }));
    const n = (e: typeof entries | { day: string; tags: Record<string, boolean> }[]) => {
      const t = journalImpact(e, outcomes, iso(30)).find((x) => x.tag === "alcohol")!;
      return t.nYes + t.nNo;
    };
    expect(n([...entries, { day: iso(30), tags: { illness: true } }])).toBe(n(entries) - 1);
  });
});
