// Pace of Aging on simulated people (SCORING_VERSION 28 and 55; docs/algorithms/healthspan.md § Why version 28, 55). 60 people
// per case, 250 days: the first 220 fully worn, the last 30 worn ≥ 10 h awake only on the days named (the rest
// night-only: activity null). Habits: zones 1–3 150 and zones 4–5 30 min a week over 4 workouts, 8,500 steps,
// unless a case changes them for the last 30 days. Deterministic.
import { describe, expect, it } from "vitest";
import { healthspan, type HealthspanDay } from "./healthspan";

const DAY = 86_400_000;
const iso = (e: number) => new Date(e * DAY).toISOString().slice(0, 10);
type Rng = { rnd: () => number; g: () => number };
function rng(seed: number): Rng {
  let x = seed;
  const rnd = () => ((x = (x * 1103515245 + 12345) % 2147483648), x / 2147483648);
  return { rnd, g: () => Math.sqrt(-2 * Math.log(Math.max(rnd(), 1e-12))) * Math.cos(2 * Math.PI * rnd()) };
}
type Habits = { z13: number; z45: number; steps: number };
const ACTIVE: Habits = { z13: 150, z45: 30, steps: 8500 };
const HALF: Habits = { z13: 75, z45: 15, steps: 6500 };
const SEDENTARY: Habits = { z13: 0, z45: 0, steps: 4000 };

function dayOf(e: number, h: Habits, r: Rng, worn: boolean): HealthspanDay {
  const workout = h.z13 > 0 && [0, 2, 4, 5].includes(((e % 7) + 7) % 7);
  return {
    day: iso(e),
    sleepHours: 7.1 + 0.7 * r.g(),
    sri: 80,
    restingHr: 60 + 2.5 * r.g(),
    vo2maxDaily: 45,
    steps: worn ? Math.max(500, h.steps * Math.exp(0.35 * r.g() - 0.06)) : null,
    zone13Min: worn ? (workout ? (h.z13 / 4) * (0.7 + 0.6 * r.rnd()) : 0) : null,
    zone45Min: worn ? (workout ? (h.z45 / 4) * (0.5 + r.rnd()) : 0) : null,
    strengthMin: worn ? 0 : null,
  };
}

const T0 = 20_000;
type Worn = (i: number, r: Rng) => boolean;
/** Paces of 60 people who change from `before` to `after` for the last 30 days, worn there on the days `worn` picks. */
function paces(before: Habits, after: Habits, worn: Worn, seed: number, edit?: (d: HealthspanDay, i: number) => HealthspanDay): number[] {
  return Array.from({ length: 60 }, (_, p) => {
    const r = rng(seed + p * 17);
    const mask = Array.from({ length: 30 }, (_, i) => worn(i, r));
    const days = Array.from({ length: 250 }, (_, i) => dayOf(T0 + i, i < 220 ? before : after, r, i < 220 || mask[i - 220])).map(
      (d, i) => (edit ? edit(d, i) : d),
    );
    return healthspan(days, { age: 40, sex: "male", heightCm: 178 }, iso(T0 + 249))!.paceOfAging;
  });
}
const outside = (ps: number[]) => ps.filter((x) => x < 0.9 || x > 1.1).length / ps.length;
const randomDays = (n: number): Worn => {
  let chosen = new Set<number>();
  return (i, r) => {
    if (i === 0) {
      chosen = new Set();
      while (chosen.size < n) chosen.add(Math.floor(r.rnd() * 30));
    }
    return chosen.has(i);
  };
};

describe("steady habits: a sparsely worn month doesn't swing Pace (version 27: 37–78 % outside 0.9–1.1)", () => {
  it.each([1, 8, 12])("%i random worn days in the last 30: at least 95 % inside 0.9–1.1", (n) => {
    expect(outside(paces(ACTIVE, ACTIVE, randomDays(n), 1000 + n))).toBeLessThanOrEqual(0.05);
  });

  it.each([14, 16, 20])("%i random worn days: at most 25 % outside (version 27: 28–43 %)", (n) => {
    expect(outside(paces(ACTIVE, ACTIVE, randomDays(n), 2000 + n))).toBeLessThanOrEqual(0.25);
  });

  it("fully worn, and weekends off: at most 5 % outside", () => {
    expect(outside(paces(ACTIVE, ACTIVE, () => true, 3000))).toBeLessThanOrEqual(0.05);
    expect(outside(paces(ACTIVE, ACTIVE, (i) => i % 7 < 5, 3100))).toBeLessThanOrEqual(0.05);
  });
});

// These people change mostly their activity, which is worth fewer years since versions 76 (zones 1–3 follow Garcia 2023) and 77
// (steps and zone time count half each). Until version 75 every Pace was over 1.5, and over 1.15 for half as active.
describe("real changes still show", () => {
  it.each([
    ["fully worn", 1.5, () => true],
    ["weekends off", 1.4, (i: number) => i % 7 < 5],
    ["15 alternate days worn", 1.2, (i: number) => i % 2 === 0],
  ] as const)("becoming sedentary, %s: every Pace over %d", (_, least, worn) => {
    expect(Math.min(...paces(ACTIVE, SEDENTARY, worn, 4000))).toBeGreaterThan(least);
  });

  it("half as active, fully worn: every Pace over 1; sedentary to active: every Pace under 0.5", () => {
    expect(Math.min(...paces(ACTIVE, HALF, () => true, 5000))).toBeGreaterThan(1);
    expect(Math.max(...paces(SEDENTARY, ACTIVE, () => true, 6000))).toBeLessThan(0.5);
  });
});

// Version 62. Weeks that vary, for people whose exercise is irregular; mulberry32, as the generator above repeats too soon
// for hundreds of histories.
describe("unchanged but irregular habits: Pace stays near 1.0 (version 61: 44–68 % outside 0.9–1.1)", () => {
  function gen(seed: number): Rng {
    let x = seed;
    const rnd = () => {
      x = (x + 0x6d2b79f5) | 0;
      let t = Math.imul(x ^ (x >>> 15), 1 | x);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    return { rnd, g: () => Math.sqrt(-2 * Math.log(Math.max(rnd(), 1e-12))) * Math.cos(2 * Math.PI * rnd()) };
  }
  type Person = { zone13: number; zone45: number; perWeek: number; steps: number; weekSd: number };
  const LIGHT: Person = { zone13: 35, zone45: 0, perWeek: 2, steps: 5500, weekSd: 0.5 };
  const REGULAR: Person = { zone13: 40, zone45: 8, perWeek: 4, steps: 8500, weekSd: 0.3 };
  const history = (p: Person, r: Rng, edit: (d: HealthspanDay, i: number) => HealthspanDay): HealthspanDay[] => {
    let week = 1;
    return Array.from({ length: 200 }, (_, i) => {
      if (i % 7 === 0) week = Math.max(0, 1 + p.weekSd * r.g());
      const w = r.rnd() < (p.perWeek / 7) * week;
      const day = {
        day: iso(T0 + i),
        sleepHours: 7.2 + 0.8 * r.g(),
        sri: 78 + 5 * r.g(),
        restingHr: 62 + 2.5 * r.g(),
        vo2maxDaily: 42,
        steps: Math.max(500, p.steps * Math.exp(0.35 * r.g() - 0.06)),
        zone13Min: w ? p.zone13 * (0.6 + 0.8 * r.rnd()) : 4 * r.rnd(),
        zone45Min: w ? p.zone45 * (0.4 + 1.2 * r.rnd()) : 0,
        strengthMin: 0,
      };
      return edit(day, i);
    });
  };
  const run = (p: Person, seed: number, edit: (d: HealthspanDay, i: number) => HealthspanDay = (d) => d) =>
    Array.from({ length: 200 }, (_, k) => healthspan(history(p, gen(seed + k * 7919), edit), { age: 35, sex: "male", heightCm: 170 }, iso(T0 + 199))!.paceOfAging);
  const med = (xs: number[]) => [...xs].sort((a, b) => a - b)[xs.length >> 1];

  it("a light and a regular exerciser: at most 15 % outside 0.9–1.1", () => {
    expect(outside(run(LIGHT, 1))).toBeLessThanOrEqual(0.15);
    expect(outside(run(REGULAR, 2))).toBeLessThanOrEqual(0.15);
  });

  it("starting three runs a week, and stopping exercise, still show after 30 days", () => {
    const start = run(LIGHT, 3, (d, i) =>
      i >= 170 && [0, 2, 5].includes(i % 7) ? { ...d, zone13Min: d.zone13Min! + 20, zone45Min: d.zone45Min! + 15, steps: d.steps! + 4500 } : d,
    );
    expect(med(start)).toBeLessThan(0.85);
    expect(start.filter((x) => x < 0.9).length / start.length).toBeGreaterThan(0.75);
    const stop = run(REGULAR, 4, (d, i) => (i >= 170 ? { ...d, zone13Min: 2, zone45Min: 0, steps: Math.min(d.steps!, 4500) } : d));
    expect(Math.min(...stop)).toBeGreaterThan(1.4); // over 1.5 until version 75
  });
});

describe("daily VO2max stops for the last 30 days, fitness unchanged (version 55; v54: P50 0.74 / 1.26)", () => {
  it.each([53, 37])("one run of %i on day 150 (daily 45): every Pace within 0.9–1.1", (reading) => {
    const gap = (d: HealthspanDay, i: number): HealthspanDay => ({
      ...d,
      vo2maxDaily: i >= 220 ? null : d.vo2maxDaily,
      vo2maxRun: i === 150 ? reading : null,
    });
    expect(outside(paces(ACTIVE, ACTIVE, () => true, 7000, gap))).toBe(0);
  });
});
