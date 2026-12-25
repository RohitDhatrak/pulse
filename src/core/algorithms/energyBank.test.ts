import { describe, expect, it } from "vitest";
import { recovery } from "../scoring/recovery";
import { people, rng, scoreDay, warmUp, type Scenario } from "./__sim__/days";
import { bankUntil, energyBank, energyBankConfig, energyStart, minuteLoad, stepsToTotal, type EnergyBankInput } from "./energyBank";

const start = 1_790_000_000 - (1_790_000_000 % 86_400);
const N = 1440;
const ts = (h: number, min = 0) => start + (h * 60 + min) * 60;
const fill = <T>(v: T, f: (m: number) => T | undefined = () => undefined): T[] => Array.from({ length: N }, (_, m) => f(m) ?? v);
/** Medium stress all day (neither drains nor recharges), no load: only the basal drain. */
const day = (over: Partial<EnergyBankInput> = {}): EnergyBankInput => ({
  start,
  wake: ts(7),
  until: ts(23),
  recoveryWithoutSleep: 70,
  sleepPerformance: 80,
  load: fill<number | null>(0),
  stress: fill<number | null>(1.5),
  naps: [],
  ...over,
});
const inHour = (h: number) => (m: number) => m >= h * 60 && m < (h + 1) * 60;

describe("energyBank", () => {
  it("starts at wake at 0.6·Recovery without its sleep term + 0.4·sleep performance", () => {
    const r = energyBank(day());
    expect(r.startLevel).toBeCloseTo(0.6 * 70 + 0.4 * 80, 10);
    expect(r.curve[7 * 60 - 1]).toBeNull();
    expect(r.curve[7 * 60]).toBeCloseTo(74 - energyBankConfig.k0, 10);
    expect(r.curve[23 * 60]).toBeNull();
    expect(r.current).toBeCloseTo(74 - 16 * 60 * energyBankConfig.k0, 8);
  });

  it("a rest day drains less than a workout day", () => {
    const rest = energyBank(day());
    const load = fill<number | null>(0, (m) => (inHour(18)(m) ? 3 : undefined));
    const workout = energyBank(day({ load, workouts: [{ start: ts(18), end: ts(19), label: "Tempo run" }] }));
    expect(workout.current).toBeLessThan(rest.current);
    expect(rest.current - workout.current).toBeCloseTo(60 * 3 * energyBankConfig.k1, 8);
    expect(workout.topDrains[0]).toMatchObject({ label: "Tempo run", kind: "workout", start: ts(18), end: ts(19) });
  });

  it("high stress drains and calm still minutes recharge", () => {
    const base = energyBank(day()).current;
    expect(energyBank(day({ stress: fill<number | null>(1.5, (m) => (inHour(10)(m) ? 2.5 : undefined)) })).current).toBeLessThan(base);
    expect(energyBank(day({ stress: fill<number | null>(1.5, (m) => (inHour(10)(m) ? 0.3 : undefined)) })).current).toBeGreaterThan(base);
    // Unscored minutes (null) only carry the basal drain.
    expect(energyBank(day({ stress: fill<number | null>(null) })).current).toBeCloseTo(base, 10);
  });

  it("a nap raises the curve", () => {
    const nap = { start: ts(14), end: ts(14, 30) };
    const without = energyBank(day());
    const withNap = energyBank(day({ naps: [nap] }));
    expect(withNap.current).toBeGreaterThan(without.current);
    expect(withNap.curve[14 * 60 + 29]!).toBeGreaterThan(withNap.curve[14 * 60 - 1]!);
  });

  it("never leaves [0, 100]", () => {
    const drained = energyBank(day({ load: fill<number | null>(5), stress: fill<number | null>(3) }));
    expect(drained.current).toBeLessThan(0.1); // it approaches 0 (version 61: drains shrink below 20)
    const full = energyBank(day({ recoveryWithoutSleep: 100, sleepPerformance: 100, naps: [{ start: ts(7), end: ts(23) }] }));
    expect(full.current).toBe(100);
    for (const r of [drained, full]) for (const v of r.curve) if (v != null) expect(v >= 0 && v <= 100).toBe(true);
  });

  it("stops at `until` and reports the level there", () => {
    const r = energyBank(day({ until: ts(12) }));
    expect(r.curve[12 * 60 - 1]).toBe(r.current);
    expect(r.curve[12 * 60]).toBeNull();
  });

  it("lists at most three drains, largest first, joining close minutes into one episode", () => {
    const load = fill<number | null>(0, (m) =>
      // Activity 09:00–09:09 and 09:13–09:19 (one episode), a 3-min walk at 15:00, a workout at 18:00.
      (m >= 540 && m < 550) || (m >= 553 && m < 560) ? 1 : m >= 900 && m < 903 ? 1 : inHour(18)(m) ? 4 : undefined,
    );
    const stress = fill<number | null>(1.5, (m) => (m >= 600 && m < 640 ? 2.5 : undefined));
    const r = energyBank(day({ load, stress, workouts: [{ start: ts(18), end: ts(19), label: "Intervals" }] }));
    expect(r.topDrains.map((d) => d.label)).toEqual(["Intervals", "Stress", "Activity"]);
    expect(r.topDrains[2]).toMatchObject({ start: ts(9), end: ts(9, 20) });
    expect(r.topDrains[2].amount).toBeCloseTo(17 * energyBankConfig.k1, 10);
  });
});

describe("version 61: what the day held, not only its hours", () => {
  const walk = (perMin: number, from: number, to: number) => fill<number | null>(0, (m) => (m >= from * 60 && m < to * 60 ? perMin : undefined));

  it("everyday steps drain 0.15 a hundred, as Activity; in zone minutes the heart rate already has them", () => {
    const base = energyBank(day()).current;
    const r = energyBank(day({ steps: walk(100, 9, 10) })); // 6,000 steps
    expect(base - r.current).toBeCloseTo(9, 8);
    expect(r.topDrains).toMatchObject([{ label: "Activity", kind: "activity", start: ts(9), end: ts(10) }]);
    const load = fill<number | null>(0, (m) => (inHour(9)(m) ? 1 : undefined));
    expect(energyBank(day({ load, steps: walk(100, 9, 10) })).current).toBeCloseTo(energyBank(day({ load })).current, 10);
    // Steps while asleep (before wake) and in a nap don't count.
    expect(energyBank(day({ steps: walk(100, 5, 7) })).current).toBeCloseTo(base, 10);
  });

  it("a day awake costs 24 points, and an hour of hard training about as much again", () => {
    expect(74 - energyBank(day()).current).toBeCloseTo(24, 8); // version 60: 38.4
    const load = fill<number | null>(0, (m) => (inHour(18)(m) ? 3 : undefined));
    expect(energyBank(day()).current - energyBank(day({ load })).current).toBeCloseTo(21.6, 8); // version 60: 14.4
  });

  it("a low start keeps falling without sitting at 0 for the evening", () => {
    const sick = day({ recoveryWithoutSleep: 20, sleepPerformance: 60, stress: fill<number | null>(1.5, (m) => (m >= 600 && m < 900 ? 2.5 : undefined)) });
    const r = energyBank(sick);
    const levels = r.curve.filter((v): v is number => v != null);
    for (let i = 1; i < levels.length; i++) expect(levels[i]).toBeLessThan(levels[i - 1]);
    expect(r.current).toBeGreaterThan(1);
    expect(r.current).toBeLessThan(10);
  });

  it("the listed drains add up to what the level lost, even near empty", () => {
    const load = fill<number | null>(0, (m) => (inHour(18)(m) ? 5 : undefined));
    const r = energyBank(day({ recoveryWithoutSleep: 30, sleepPerformance: 60, load, workouts: [{ start: ts(18), end: ts(19), label: "Run" }] }));
    expect(r.topDrains[0].amount).toBeLessThanOrEqual(r.curve[18 * 60 - 1]! - r.curve[19 * 60 - 1]!);
  });
});

describe("steps known only from the day's total (version 64)", () => {
  it("cost what they would by minute, in no drain episode", () => {
    const base = energyBank(day());
    const r = energyBank(day({ unplacedSteps: { count: 4000, end: start + N * 60 } }));
    expect(base.current - r.current).toBeCloseTo(4000 * energyBankConfig.kStep, 8);
    expect(r.topDrains).toEqual([]);
  });

  it("go only to minutes from wake to the end without steps, zone load or a nap", () => {
    const steps = fill<number | null>(null, (m) => (inHour(9)(m) ? 20 : undefined));
    const load = fill<number | null>(0, (m) => (inHour(18)(m) ? 2 : undefined));
    const naps = [{ start: ts(14), end: ts(15) }];
    const base = energyBank(day({ steps, load, naps }));
    const r = energyBank(day({ steps, load, naps, unplacedSteps: { count: 2000, end: ts(20) } }));
    const lost = (h: number) => base.curve[h * 60 - 1]! - r.curve[h * 60 - 1]!;
    expect(lost(10)).toBeCloseTo(lost(9), 8);
    expect(lost(15)).toBeCloseTo(lost(14), 8);
    expect(lost(19)).toBeCloseTo(lost(18), 8);
    expect(lost(20)).toBeCloseTo(2000 * energyBankConfig.kStep, 8);
    expect(lost(23)).toBeCloseTo(lost(20), 8);
  });

  it("no minute to put them on: nothing breaks", () => {
    expect(energyBank(day({ load: fill<number | null>(1), unplacedSteps: { count: 500, end: ts(23) } })).current).toBe(energyBank(day({ load: fill<number | null>(1) })).current);
  });
});

describe("generated days (stress.md): active days spend their energy on activity", () => {
  const med = (xs: number[]) => [...xs].sort((a, b) => a - b)[xs.length >> 1];
  const ps = people().slice(0, 6).map((P, i) => ({ P, w: warmUp(P, 100 + i, 3) }));
  const run = (s: Scenario) =>
    ps.flatMap(({ P, w }, i) => [0, 1, 2].map((j) => scoreDay(P, s, w.nextDay + j, w.history, rng(7000 + i * 10 + j)))).map((x) => {
      let [awake, prev] = [0, x.eb.startLevel];
      for (const v of x.eb.curve) if (v != null) [awake, prev] = [awake + energyBankConfig.k0 * Math.min(1, prev / energyBankConfig.lowFrom), v];
      return { start: x.eb.startLevel, end: x.eb.current, awake: awake / (x.eb.startLevel - x.eb.current), atZero: x.eb.curve.filter((v) => v != null && v < 1).length };
    });

  it("time awake is under half of a training day's drain; every day ends below its start and none sits at 0 for hours", () => {
    const [calm, rest, runDay, double, ill] = (["calm_desk", "rest_day", "logged_run", "double_training", "illness"] as const).map(run);
    expect(med(runDay.map((x) => x.awake))).toBeLessThan(0.5); // version 60: 0.76
    expect(med(double.map((x) => x.awake))).toBeLessThan(0.4); // version 60: 0.58
    expect(med(calm.map((x) => x.end))).toBeGreaterThan(med(runDay.map((x) => x.end)) + 10);
    expect(med(calm.map((x) => x.end))).toBeLessThanOrEqual(45); // a day without exercise; mixed days end at 15 to 40
    for (const x of [...calm, ...rest, ...runDay, ...double, ...ill]) {
      expect(x.end).toBeLessThan(x.start);
      expect(x.atZero).toBeLessThan(60); // version 60: up to 491 minutes on a sick day
    }
  });
});

describe("minuteLoad", () => {
  it("gives the Edwards zone weight by %HRR", () => {
    // RHR 60, HRmax 160: 40 % HRR is 100 bpm, 90 % is 150.
    expect(minuteLoad([null, 99, 100, 125, 150, 170], 60, 160)).toEqual([null, 0, 1, 2, 5, 5]);
  });
});

// ── Sleep counts once (SCORING_VERSION 20; docs/algorithms/energy-bank.md § Why) ──────────────────────────────────────
describe("energyStart", () => {
  it("is 0.6 · Recovery without its sleep term + 0.4 · sleep performance, within 0–100, and is what energyBank() starts at", () => {
    expect(energyStart(70, 80)).toBeCloseTo(74, 12);
    expect(energyStart(0, 0)).toBe(0);
    expect(energyStart(100, 100)).toBe(100);
    expect(energyStart(150, 150)).toBe(100);
    expect(energyStart(-20, 0)).toBe(0);
    expect(energyBank(day({ recoveryWithoutSleep: 55, sleepPerformance: 91 })).startLevel).toBe(energyStart(55, 91));
  });
});

describe("the start counts last night's sleep once, composed with the real recovery()", () => {
  // Baselines in z units: HRV, resting HR and breathing each mean 0, spread 1; usual sleep performance 0.88.
  const B = { hrvBaseline: { mean: 0, spread: 1 }, rhrBaseline: { mean: 0, spread: 1 }, respBaseline: { mean: 0, spread: 1 } };
  type Night = { hrvZ?: number; rhrZ?: number; sp?: number; centre?: number };
  const args = (n: Night) => ({ hrv: n.hrvZ ?? 0, rhr: n.rhrZ ?? 0, resp: 0, ...B, sleepCentre: n.centre ?? 0.88, skinTempDev: 0 });
  /** Version 20, as the pipeline composes it: Recovery with no sleep term (left out on purpose, version 37), then energyStart. */
  const now = (n: Night) => energyStart(recovery({ ...args(n), sleepPerf: null, omit: ["sleep"] })!, (n.sp ?? 0.88) * 100);
  /** Version 19: the shown Recovery (with its sleep term) and sleep performance again. */
  const v19 = (n: Night) => 0.6 * recovery({ ...args(n), sleepPerf: n.sp ?? 0.88 })! + 0.4 * (n.sp ?? 0.88) * 100;
  /** The fix list's rejected design: the shown Recovery alone. */
  const recoveryAlone = (n: Night) => recovery({ ...args(n), sleepPerf: n.sp ?? 0.88 })!;
  const perPoint = (f: (n: Night) => number, hrvZ: number) => (f({ hrvZ, sp: 0.89 }) - f({ hrvZ, sp: 0.87 })) / 2;

  it("one sleep performance point moves the start by exactly 0.4 at any HRV (version 19: 0.69, varying with HRV)", () => {
    for (const z of [-2, -1, 0, 1, 2]) expect(perPoint(now, z)).toBeCloseTo(0.4, 10);
    expect(perPoint(v19, 0)).toBeCloseTo(0.69, 2);
    expect(perPoint(v19, 2)).toBeLessThan(perPoint(v19, 0) - 0.05); // the logistic squashes the second count
  });

  it("a bad night (88 → 60) costs exactly 11.2 at every HRV level; Recovery alone ranges 8.7–13.9", () => {
    const costs = [-2, -1, 0, 1, 2].map((hrvZ) => now({ hrvZ }) - now({ hrvZ, sp: 0.6 }));
    for (const c of costs) expect(c).toBeCloseTo(11.2, 10);
    expect(v19({}) - v19({ sp: 0.6 })).toBeCloseTo(19.5, 1);
    const alone = [-2, -1, 0, 1, 2].map((hrvZ) => recoveryAlone({ hrvZ }) - recoveryAlone({ hrvZ, sp: 0.6 }));
    expect(Math.max(...alone) - Math.min(...alone)).toBeGreaterThan(4);
  });

  it("an HRV dip with normal sleep costs about what it did; Recovery alone would make it far larger", () => {
    const dip = { hrvZ: -2, rhrZ: 2 };
    const cost = now({}) - now(dip);
    const before = v19({}) - v19(dip);
    expect(Math.abs(cost - before)).toBeLessThan(3);
    expect(recoveryAlone({}) - recoveryAlone(dip)).toBeGreaterThan(cost + 10);
  });

  it("a chronic poor sleeper starts lower than a good sleeper (Recovery's relative sleep term alone can't show it)", () => {
    const poor = { sp: 0.78, centre: 0.78 };
    expect(now({}) - now(poor)).toBeCloseTo(4, 10);
    expect(recoveryAlone({}) - recoveryAlone(poor)).toBeCloseTo(0, 10);
  });

  it("20,000 simulated nights: the same scale as before, and sleep's share of the variation falls to the intended weight", () => {
    let x = 5;
    const rnd = () => ((x = (x * 1103515245 + 12345) % 2147483648), x / 2147483648);
    const g = () => Math.sqrt(-2 * Math.log(Math.max(rnd(), 1e-12))) * Math.cos(2 * Math.PI * rnd());
    const rows: { sp: number; a: number; b: number }[] = [];
    for (let i = 0; i < 20000; i++) {
      // Usual 88 ± 4, 5 % bad nights near 62; HRV a little lower after bad sleep.
      const sp = rnd() < 0.05 ? 62 + 6 * g() : 88 + 4 * g();
      const hrvZ = 0.25 * ((sp - 88) / 6) + Math.sqrt(1 - 0.0625) * g();
      const night = { hrvZ, rhrZ: -0.5 * hrvZ + 0.85 * g(), sp: sp / 100 };
      rows.push({ sp, a: now(night), b: v19(night) });
    }
    const mean = (xs: number[]) => xs.reduce((s, v) => s + v, 0) / xs.length;
    const r2 = (y: number[], z: number[]) => {
      const my = mean(y), mz = mean(z);
      let sy = 0, sz = 0, syz = 0;
      for (let i = 0; i < y.length; i++) { syz += (y[i] - my) * (z[i] - mz); sy += (y[i] - my) ** 2; sz += (z[i] - mz) ** 2; }
      return (syz * syz) / (sy * sz);
    };
    const sp = rows.map((r) => r.sp);
    expect(Math.abs(mean(rows.map((r) => r.a)) - mean(rows.map((r) => r.b)))).toBeLessThan(1);
    const before = r2(rows.map((r) => r.b), sp);
    const after = r2(rows.map((r) => r.a), sp);
    // 0.33 → 0.21 on these nights.
    expect(before).toBeGreaterThan(0.3);
    expect(after).toBeLessThan(0.25);
    expect(after).toBeLessThan(before * 0.75);
  });
});

describe("the bank runs from wake to the next sleep (SCORING_VERSION 54)", () => {
  const H = 3600;
  const wake = 7 * H;
  const dayEnd = 24 * H;
  const base = { wake, dayEnd, nextSleepStart: null, lastHrTs: 24 * H - 60, live: false };

  it("ends at the next sleep, before midnight or after it (version 53 stopped at midnight)", () => {
    expect(bankUntil({ ...base, nextSleepStart: 23 * H })).toBe(23 * H);
    expect(bankUntil({ ...base, nextSleepStart: 26.5 * H })).toBe(26.5 * H);
  });

  it("a night shift: from waking at 16:00 to sleep at 08:00 the next morning", () => {
    expect(bankUntil({ ...base, wake: 16 * H, nextSleepStart: 32 * H })).toBe(32 * H);
  });

  it(`at most ${energyBankConfig.maxHoursAwake} hours after wake`, () => {
    expect(bankUntil({ ...base, nextSleepStart: 40 * H })).toBe(wake + energyBankConfig.maxHoursAwake * H);
  });

  const grace = energyBankConfig.awakeAfterStepMin * 60;

  it("live, before the night's sleep has synced: on while moving, to the last step + 30 minutes and the latest heart rate", () => {
    // Heart rate to 02:00, last steps at 01:10: the bank runs to 01:40.
    expect(bankUntil({ ...base, live: true, next: { lastHrTs: 26 * H, lastStepTs: 25 * H + 600 } })).toBe(25 * H + 600 + grace);
    // Just moved: no further than the heart rate.
    expect(bankUntil({ ...base, live: true, next: { lastHrTs: 25 * H, lastStepTs: 25 * H } })).toBe(25 * H + 60);
    expect(bankUntil({ ...base, live: true, next: { lastHrTs: 40 * H, lastStepTs: 40 * H } })).toBe(wake + 24 * H);
  });

  it("live but asleep since before midnight (no steps after it): stops at the day's last heart rate, as before", () => {
    expect(bankUntil({ ...base, live: true, next: { lastHrTs: 29 * H, lastStepTs: null } })).toBe(24 * H);
  });

  it("a past night with no sleep (the band off) stops at the day's last heart rate, or its end, as before", () => {
    expect(bankUntil({ ...base, lastHrTs: 23 * H, next: { lastHrTs: 30 * H, lastStepTs: 30 * H } })).toBe(23 * H + 60);
    expect(bankUntil({ ...base, lastHrTs: null })).toBe(dayEnd);
  });
});

describe("stepsToTotal (SCORING_VERSION 70)", () => {
  const sum = (xs: (number | null)[]) => xs.reduce<number>((a, v) => a + (v ?? 0), 0);
  it("scales minutes that add up to more than the day's total down to it, keeping gaps and shape", () => {
    const out = stepsToTotal([100, null, 0, 50], 120);
    expect(out).toEqual([80, null, 0, 40]);
    expect(sum(out)).toBeCloseTo(120, 9);
  });
  it("never scales up, and leaves a day without a total alone", () => {
    for (const total of [150, 9000, null, undefined]) expect(stepsToTotal([100, 50], total)).toEqual([100, 50]);
  });
  it("stops at 0.7 while the total is still catching up with the minutes", () => {
    for (const total of [0, 10, 100]) expect(sum(stepsToTotal([1000, 1000], total))).toBeCloseTo(1400, 9);
    expect(stepsToTotal([], 0)).toEqual([]);
  });
});
