// Version 65: walking below zone 1 counts towards Strain. Every combination of pace and heart rate, then whole days.
import { describe, expect, it } from "vitest";
import { edwardsZones, strain, strainDetail, toStrainScale, walkConfig, walkWeight, zoneWeight } from "./strain";
import type { HrSample } from "./types";

const REST = 60;
const MAX = 180;
const bpmAt = (pct: number) => REST + (pct / 100) * (MAX - REST);
type Bout = { min: number; pct: number; steps: number };
/** A day of bouts over 16 h of sitting at 10 % of reserve, one reading every 10 s. */
function day(bouts: Bout[]) {
  const mins: { pct: number; steps: number }[] = Array.from({ length: 960 }, () => ({ pct: 10, steps: 0 }));
  let m = 100;
  for (const b of bouts) for (let i = 0; i < b.min; i++) mins[m++] = b;
  const hr: HrSample[] = mins.flatMap((x, i) => Array.from({ length: 6 }, (_, k) => ({ ts: i * 60 + k * 10, bpm: bpmAt(x.pct) })));
  return { hr, stepsAt: (ts: number) => mins[Math.floor(ts / 60)]?.steps ?? 0 };
}
const S = (bouts: Bout[], walk = true) => {
  const d = day(bouts);
  return toStrainScale(strain(d.hr, MAX, REST, undefined, undefined, null, walk ? d.stepsAt : undefined)!);
};

describe("walkWeight", () => {
  it("rises with pace and heart rate, never falls, and stays at or under half of zone 1", () => {
    for (let steps = 0; steps <= 220; steps += 5) {
      for (let pct = -20; pct <= 110; pct++) {
        const w = walkWeight(steps, pct);
        expect(w).toBeGreaterThanOrEqual(0);
        expect(w).toBeLessThanOrEqual(walkConfig.maxWeight);
        const total = (s: number, p: number) => Math.max(walkWeight(s, p), zoneWeight(bpmAt(p), REST, MAX - REST));
        expect(total(steps + 5, pct)).toBeGreaterThanOrEqual(total(steps, pct));
        expect(total(steps, pct + 1)).toBeGreaterThanOrEqual(total(steps, pct));
      }
    }
  });

  it("is 0 when slow, at or under resting, in a zone already, or without steps", () => {
    for (const [steps, pct] of [[80, 30], [40, 39], [0, 30], [110, 0], [110, -10], [110, edwardsZones.at(-1)![0]], [170, 75], [NaN, 30]]) expect(walkWeight(steps, pct)).toBe(0);
  });
});

describe("whole days", () => {
  it("a day of brisk walking under zone 1 is no longer 0, and more walking is more Strain", () => {
    const walks = [10, 30, 70, 120].map((min) => S([{ min, pct: 28, steps: 110 }]));
    expect(S([{ min: 70, pct: 28, steps: 110 }], false)).toBe(0);
    expect(walks[0]).toBeGreaterThan(2);
    for (let i = 1; i < walks.length; i++) expect(walks[i]).toBeGreaterThan(walks[i - 1]);
    expect(walks[3]).toBeLessThan(10); // still a light day
    expect(walks[2]).toBeLessThan(S([{ min: 70, pct: 42, steps: 110 }]));
  });

  it("a few beats either side of the line no longer decide the day (39 % against 41 % of reserve: 0 against 8.6)", () => {
    const [under, over] = [39, 41].map((pct) => S([{ min: 40, pct, steps: 110 }]));
    expect(over - under).toBeLessThan(2);
    expect(S([{ min: 40, pct: 41, steps: 110 }], false) - S([{ min: 40, pct: 39, steps: 110 }], false)).toBeGreaterThan(7);
  });

  it("a stroll, sitting, and steps counted while sitting still stay near 0", () => {
    expect(S([{ min: 60, pct: 20, steps: 60 }])).toBe(0);
    expect(S([])).toBe(0);
    expect(S([{ min: 30, pct: 2, steps: 110 }])).toBeLessThan(1.5);
  });

  it("running, cycling and lifting are unchanged", () => {
    for (const b of [{ min: 45, pct: 72, steps: 165 }, { min: 60, pct: 65, steps: 0 }, { min: 45, pct: 45, steps: 5 }]) expect(S([b])).toBe(S([b], false));
    // A runner's warm-up walk adds almost nothing on the log scale.
    const run: Bout[] = [{ min: 45, pct: 72, steps: 165 }, { min: 10, pct: 30, steps: 110 }];
    expect(S(run) - S(run, false)).toBeLessThan(0.1);
  });

  it("the load behind it moves with it, for training load", () => {
    const d = day([{ min: 60, pct: 30, steps: 120 }]);
    expect(strainDetail(d.hr, MAX, REST, undefined, undefined, null, d.stepsAt)!.trimp).toBeCloseTo(60 * 0.5 * 0.75, 1);
  });
});
