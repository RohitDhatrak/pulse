// Version 72 (audit R8): the forecast's band holds about 8 mornings in 10 on simulated people, whatever their Recovery is
// like. Recovery scores are drawn directly (a logistic of a normal z, as Recovery makes them), with day-to-day persistence.
import { describe, expect, it } from "vitest";
import { bandZ, forecast, minBandPoints } from "./forecast";

function rng(seed: number) {
  let a = seed >>> 0;
  const u = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return () => Math.sqrt(-2 * Math.log(Math.max(u(), 1e-12))) * Math.cos(2 * Math.PI * u());
}
/** Recoveries whose z has this mean, spread and lag-1 correlation. */
function scores(seed: number, n: number, { phi = 0.3, sd = 0.75, mean = 0 }): number[] {
  const g = rng(seed);
  let x = g();
  return Array.from({ length: n }, () => {
    x = phi * x + Math.sqrt(1 - phi * phi) * g();
    return 100 / (1 + Math.exp(-1.6 * (mean + sd * x + 0.2)));
  });
}
function coverage(p: Parameters<typeof scores>[2], from = 14, to = 120) {
  let hit = 0;
  let n = 0;
  let width = 0;
  for (let k = 0; k < 60; k++) {
    const s = scores(9000 + k, to + 1, p);
    for (let i = from; i < to; i++) {
      const f = forecast({ recentCharge: s.slice(0, i), todayLoad: null })!;
      n++;
      width += f.band;
      if (s[i] >= f.low && s[i] <= f.high) hit++;
    }
  }
  return { share: hit / n, band: width / n };
}

describe("the forecast band (version 72)", () => {
  it.each([
    ["independent days", { phi: 0 }],
    ["typical", {}],
    ["slow-moving", { phi: 0.8 }],
    ["wide swings", { sd: 1.1 }],
    ["steady", { sd: 0.5 }],
    ["a low run", { mean: -0.4 }],
  ])("%s: holds 74 to 92 %% of mornings", (_, p) => {
    const c = coverage(p);
    expect(c.share).toBeGreaterThanOrEqual(0.74);
    expect(c.share).toBeLessThanOrEqual(0.92);
  });

  it("in the first two weeks of forecasts too", () => {
    expect(coverage({}, 14, 28).share).toBeGreaterThanOrEqual(0.74);
  });

  it("is never under the floor, and grows with your own spread", () => {
    const flat = forecast({ recentCharge: Array(60).fill(58), todayLoad: null })!;
    expect(flat.band).toBeGreaterThanOrEqual(minBandPoints);
    const wide = forecast({ recentCharge: Array.from({ length: 60 }, (_, i) => (i % 2 ? 20 : 90)), todayLoad: null })!;
    expect(wide.band).toBeGreaterThan(flat.band);
    expect(bandZ).toBeGreaterThan(1.28);
  });
});
