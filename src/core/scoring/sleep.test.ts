import { describe, expect, it } from "vitest";
import {
  allNighterConfig,
  awakeAllNight,
  creditedSleepMin,
  debtSeries,
  defaultSleepNeedHours,
  hypnogramMetrics,
  joinNight,
  nightJoinConfig,
  ledger,
  maxNeedHours,
  needQuantile,
  nightSummary,
  personalizedNeedHours,
  populationNeedFloorHours,
  rest,
  restFromTotals,
  restorativeTargetShare,
  restorativeScore,
  restorativeTargets,
  round1,
  sleepConsistency,
  minUsualRestorativeNights,
  usualRestorativeNights,
  wConsistency,
  wDuration,
  wEfficiency,
  wRestorative,
  DEBT_CARRY,
  DEBT_CREDIT_MAX_MIN,
  DEBT_TOLERANCE_MIN,
  heldNeedHours,
  needFallPerNightMin,
  shortSleepMargin,
} from "./sleep";

const H = 3600;
const EPS = 9;

describe("hypnogramMetrics", () => {
  it("AASM aggregates; an 'awake' segment counts as WASO", () => {
    const m = hypnogramMetrics({
      start: 0,
      end: 1200,
      stages: [
        { start: 900, end: 960, stage: "awake" },
        { start: 0, end: 60, stage: "wake" },
        { start: 60, end: 600, stage: "light" },
        { start: 600, end: 900, stage: "deep" },
        { start: 960, end: 1200, stage: "rem" },
      ],
    });
    expect(m).toMatchObject({ tibS: 1200, tstS: 1080, sptS: 1140, solS: 60, remLatencyS: 900, wasoS: 60, disturbances: 1 });
    expect(m.efficiency).toBeCloseTo(0.9, 12);
    expect([m.deepMin, m.remMin, m.lightMin]).toEqual([5, 4, 9]);
    expect(m.deepPct).toBeCloseTo((300 / 1080) * 100, 12);
    expect(m.lightPct).toBeCloseTo(50, 12);
  });

  it("a night with no sleep stages", () => {
    const m = hypnogramMetrics({ start: 0, end: 600, stages: [{ start: 0, end: 600, stage: "wake" }] });
    expect(m).toMatchObject({ tstS: 0, solS: 600, sptS: 0, remLatencyS: null, wasoS: 0, efficiency: 0, deepPct: 0 });
  });
});

describe("ChargeEffortRestScoringTest: Rest", () => {
  it("weight constants", () => {
    expect([wDuration, wEfficiency, wRestorative, wConsistency, defaultSleepNeedHours, restorativeTargetShare]).toEqual([
      0.5, 0.2, 0.2, 0.1, 7.5, 0.5,
    ]);
  });

  it("null when there is no asleep time", () => {
    expect(rest(0, 0.9, 0, 0)).toBeNull();
  });

  it("no consistency uses a neutral 50 at full weight", () => {
    expect(rest(8 * H, 0.92, 1.5 * H, 2 * H)).toBeCloseTo(100 * 0.5 + 92 * 0.2 + 87.5 * 0.2 + 50 * 0.1, EPS);
  });

  it("the consistency term is included", () => {
    expect(rest(8 * H, 0.92, 1.5 * H, 2 * H, null, 0.8)).toBeCloseTo(100 * 0.5 + 92 * 0.2 + 87.5 * 0.2 + 80 * 0.1, EPS);
  });

  it("a short night is held to 5 points above its share of the need (version 58; noop's case scored 69)", () => {
    expect(rest(4 * H, 0.95, H, H, 8)).toBe(50 + shortSleepMargin);
  });

  // Good nights in every other way: 97.6 % efficiency, 45 % restorative, consistency 80.
  const night = (h: number, need = 7.8) => rest(h * H, 0.976, 0.2 * h * H, 0.25 * h * H, need, 0.8)!;

  it("short nights at a 7.8 h need: 5 h is poor, 6 h sufficient, a full night unchanged", () => {
    expect([7.8, 6, 5, 4, 3, 2].map((h) => Math.round(night(h)))).toEqual([96, 82, 69, 56, 43, 31]);
  });

  it("nights at 95 % of the need or more never meet the limit, and more sleep never scores lower", () => {
    for (let h = 7.41; h <= 11; h += 0.1) {
      const plain = Math.round((0.5 * Math.min(100, (h / 7.8) * 100) + 0.2 * 97.6 + 0.2 * 90 + 0.1 * 80) * 100) / 100;
      expect(night(h)).toBe(plain);
    }
    for (let h = 0.5; h <= 11; h += 0.1) expect(night(h + 0.1)).toBeGreaterThanOrEqual(night(h));
  });

  it("the limit holds without stages too", () => {
    expect(rest(4 * H, 0.95, null, null, 8, 0.8)).toBe(55);
    expect(rest(4 * H, 0.95, null, null, 8, 0.8, { usualRestorative: 90 })).toBe(55);
  });

  it("a refined lower need raises duration; oversleep clamps at 100", () => {
    expect(rest(6 * H, 0.9, H, 1.5 * H, 6)!).toBeGreaterThan(rest(6 * H, 0.9, H, 1.5 * H)!);
    const share = (2 + 2.5) / 10;
    expect(rest(10 * H, 0.9, 2 * H, 2.5 * H)).toBeCloseTo(100 * 0.5 + 90 * 0.2 + (share / 0.5) * 100 * 0.2 + 50 * 0.1, EPS);
  });

  it("low deep share scales the restorative term down to half", () => {
    // 8 h, no deep, 4 h REM: share 0.5 → 100, deep factor 0.5 → 50.
    expect(rest(8 * H, 0.9, 0, 4 * H)).toBeCloseTo(100 * 0.5 + 90 * 0.2 + 50 * 0.2 + 50 * 0.1, EPS);
  });

  it("restFromTotals reads a night's stored minutes", () => {
    expect(restFromTotals({ totalSleepMin: 420, efficiency: 0.85, deepMin: 80, remMin: 90 })).toBe(
      rest(420 * 60, 0.85, 80 * 60, 90 * 60, null, null),
    );
    expect(restFromTotals({ totalSleepMin: null, efficiency: 0.85, deepMin: 80, remMin: 90 })).toBeNull();
    expect(restFromTotals({ totalSleepMin: 0, efficiency: 0.85, deepMin: null, remMin: null })).toBeNull();
  });
});

describe("RestNeedTest", () => {
  it("a chronic under-sleeper stays at the floor", () => {
    expect(personalizedNeedHours(Array(14).fill(5.5), 30)).toBeGreaterThanOrEqual(7);
  });
  it("a normal sleeper reflects unrestricted nights", () => {
    const need = personalizedNeedHours([7.2, 7.8, 8.1, 7.5, 8.4, 7.9, 8.0, 7.6, 8.2, 7.7], 35);
    expect(need).toBeGreaterThanOrEqual(7.8);
    expect(need).toBeLessThanOrEqual(9.5);
  });
  it("cold start returns the population default", () => {
    expect(personalizedNeedHours([7, 8, 6.5], 30)).toBeCloseTo(defaultSleepNeedHours, 3);
  });
  it("caps a long sleeper; minors get a higher floor; null age uses the adult floor", () => {
    expect(personalizedNeedHours(Array(10).fill(11), 40)).toBeLessThanOrEqual(9.5);
    expect(personalizedNeedHours(Array(10).fill(6), 15)).toBeGreaterThanOrEqual(8);
    expect(personalizedNeedHours(Array(10).fill(5), null)).toBeGreaterThanOrEqual(7);
  });
  it("zero and negative nights are ignored", () => {
    expect(personalizedNeedHours([0, -1, 7.5, 8, 7.8, 8.2, 7.6, 8.1, 7.9, 8.3, 0], 30)).toBeGreaterThanOrEqual(7.5);
  });
});

describe("plan scenarios: need (SCORING_VERSION 15: median, adult floor 7 h, 7.5 h before 7 nights)", () => {
  it("under 7 nights is 7.5 h (8 at 13–17, version 42); the clamp holds at 7–9.5 h", () => {
    expect(personalizedNeedHours([9.5, 9.5, 9.5, 9.5, 9.5, 9.5], 30)).toBe(7.5);
    expect(personalizedNeedHours([9.5, 9.5, 9.5], 16)).toBe(8);
    expect(personalizedNeedHours([9.5, 9.5, 9.5], 10)).toBe(9);
    expect(personalizedNeedHours(Array(7).fill(6), 30)).toBe(7);
    expect(personalizedNeedHours(Array(7).fill(12), 30)).toBe(maxNeedHours);
    // Median of 7..13 (step 1) is 10.
    expect(personalizedNeedHours([7, 8, 9, 10, 11, 12, 13], 30)).toBe(9.5);
    expect(personalizedNeedHours([6.5, 7, 7.5, 8, 8.5, 9, 9.25], 30)).toBe(8);
    // Median of 8.0..8.6 (step 0.1) is 8.3 (the upper quartile, version 14, was 8.45).
    expect(personalizedNeedHours([8.0, 8.1, 8.2, 8.3, 8.4, 8.5, 8.6], 30)).toBeCloseTo(8.3, 12);
  });

  it("the floor is each guideline range's lower bound: 9 h to 12, 8 h at 13–17, 7 h from 19 (and an unknown age)", () => {
    expect([10, 12, 13, 16, 17, 19, 30, 70, null, 0].map(populationNeedFloorHours)).toEqual([9, 9, 8, 8, 8, 7, 7, 7, 7, 7]);
  });

  it("version 42 (audit S7): it slides by exact age, with no step on a birthday (it was 9 h to 7 h at 18)", () => {
    expect(populationNeedFloorHours(12.5)).toBeCloseTo(8.5, 12);
    expect(populationNeedFloorHours(18)).toBeCloseTo(7.5, 12);
    expect(populationNeedFloorHours(17.5)).toBeCloseTo(7.75, 12);
    let worst = 0;
    for (let d = 11 * 365; d < 21 * 365; d++) worst = Math.max(worst, Math.abs(populationNeedFloorHours((d + 1) / 365) - populationNeedFloorHours(d / 365)));
    expect(worst).toBeLessThan(0.01); // 1 h a year at most: 0.16 min a day, under the held need's 0.5 min fall
    // Between the adult and child lower bounds, and under 18 never above the old 9 h.
    for (let a = 1; a <= 80; a += 0.25) {
      expect(populationNeedFloorHours(a)).toBeLessThanOrEqual(9);
      expect(populationNeedFloorHours(a)).toBeGreaterThanOrEqual(7);
    }
    expect(populationNeedFloorHours(16.9)).toBe(8);
  });

  it("the median interpolates on an even count, and ignores nights of 0 or less", () => {
    expect(personalizedNeedHours([7, 7.2, 7.4, 7.6, 7.8, 8.0, 8.2, 8.4], 30)).toBeCloseTo(7.7, 12);
    expect(personalizedNeedHours([0, -1, 7, 7.2, 7.4, 7.6, 7.8, 8.0, 8.2, 8.4, 0], 30)).toBeCloseTo(7.7, 12);
    expect(needQuantile).toBe(0.5);
  });
});

describe("sleepers over 45 nights (SCORING_VERSION 15 design check)", () => {
  /** Nights of `mean` ± `sd` hours asleep (deterministic), with need, score and debt as the pipeline computes them. */
  const simulate = (mean: number, sd: number, override: (d: number) => number | null = () => null, needOf = personalizedNeedHours) => {
    let x = 3;
    const rnd = () => ((x = (x * 1103515245 + 12345) % 2147483648), x / 2147483648);
    const g = () => Math.sqrt(-2 * Math.log(Math.max(rnd(), 1e-12))) * Math.cos(2 * Math.PI * rnd());
    const hours: number[] = [];
    const series: [string, number][] = [];
    return Array.from({ length: 45 }, (_, d) => {
      const h = override(d) ?? Math.max(4, mean + sd * g());
      const need = needOf(hours.slice(-28), 35);
      const score = rest(h * H, 0.88, 0.15 * h * H, 0.22 * h * H, need, 0.9)!;
      series.push([new Date(Date.UTC(2026, 8, 1 + d)).toISOString().slice(0, 10), h * 60]);
      const debt = ledger(series, need).magnitudeMin;
      hours.push(h);
      return { need, score, debt, durationScore: Math.min(100, (h / need) * 100) };
    });
  };
  const late = (xs: { debt: number }[]) => xs.slice(30).reduce((a, n) => a + n.debt, 0) / 15;
  /** Version 14's rule: the upper quartile, floored at 8 h (8 h before 7 nights). */
  const v14Need = (xs: number[]) => {
    const s = xs.filter((h) => h > 0).sort((a, b) => a - b);
    if (s.length < 7) return 8;
    const pos = 0.75 * (s.length - 1);
    const lo = Math.floor(pos);
    return Math.min(Math.max(s[lo] + (pos - lo) * (s[Math.min(lo + 1, s.length - 1)] - s[lo]), 8), 9.5);
  };

  it("a steady 7 h sleeper: need 7, no debt, full duration score (version 14: 73 min of debt every day)", () => {
    const nights = simulate(7, 0).slice(7);
    for (const n of nights) {
      expect(n.need).toBe(7);
      expect(n.debt).toBe(0);
      expect(n.durationScore).toBe(100);
    }
    // Version 14's 8 h need on this 7 h sleeper: 60 min short every night, 75 min under the version 60 ledger (149.9 under
    // version 40's, which counted the first half hour too).
    expect(late(simulate(7, 0, () => null, v14Need))).toBeCloseTo(74.9, 0);
  });

  it("healthy 7, 7.5 and 8 h sleepers who vary ±0.5 h carry at most 5 min of debt", () => {
    for (const h of [7, 7.5, 8]) expect(late(simulate(h, 0.5)), `${h} h`).toBeLessThanOrEqual(5);
  });

  it("a 6.5 h sleeper, below the recommended 7–9 h, still shows debt", () => {
    expect(late(simulate(6.5, 0.5))).toBeGreaterThanOrEqual(15); // measured 18.6
  });

  it("five nights 1.5 h short still build real debt", () => {
    const nights = simulate(7.5, 0.3, (d) => (d >= 35 && d < 40 ? 6 : null));
    expect(nights[39].debt).toBeGreaterThanOrEqual(90);
  });

  it("a sick week of long nights barely raises next month's need (the upper quartile raised it more)", () => {
    const sick = (d: number) => (d >= 20 && d < 25 ? 9.5 : null);
    const lift = (needOf: typeof personalizedNeedHours) => simulate(7.5, 0.3, sick, needOf)[30].need - simulate(7.5, 0.3, () => null, needOf)[30].need;
    const upperQuartile = (xs: number[], age: number | null) => {
      const s = xs.filter((h) => h > 0).sort((a, b) => a - b);
      if (s.length < 7) return 7.5;
      const pos = 0.75 * (s.length - 1);
      const lo = Math.floor(pos);
      return Math.min(Math.max(s[lo] + (pos - lo) * (s[Math.min(lo + 1, s.length - 1)] - s[lo]), populationNeedFloorHours(age)), 9.5);
    };
    expect(lift(personalizedNeedHours)).toBeLessThanOrEqual(0.3);
    expect(lift(upperQuartile)).toBeGreaterThan(lift(personalizedNeedHours));
  });
});

describe("the held need: rises at once, falls slowly (SCORING_VERSION 40, audit S4)", () => {
  it("falls at most needFallPerNightMin a night, rises at once, and starts from the raw need", () => {
    expect(needFallPerNightMin).toBe(0.5);
    expect(heldNeedHours(7.5, null)).toBe(7.5);
    expect(heldNeedHours(8.2, 8)).toBe(8.2); // up at once
    expect(heldNeedHours(7, 8)).toBeCloseTo(8 - 0.5 / 60, 12); // down by half a minute
    expect(heldNeedHours(7, 8, 30)).toBeCloseTo(7.75, 12); // 15 minutes a month
    expect(heldNeedHours(7, 7.004, 1)).toBe(7); // never below the raw need
  });

  it("an 8 h sleeper cut to 7 h keeps an 8 h-ish need for months (version 39: 7 h within about 15 nights)", () => {
    let held: number | null = null;
    const nights: number[] = Array(28).fill(8);
    const needs: number[] = [];
    for (let n = 0; n < 140; n++) {
      nights.push(7);
      held = heldNeedHours(personalizedNeedHours(nights.slice(-28), 35), held);
      needs.push(held);
    }
    expect(personalizedNeedHours(nights.slice(-28), 35)).toBe(7);
    // The median itself stays 8 h for the first 13 short nights; from the 14th the held need falls half a minute a night.
    expect(needs[12]).toBe(8);
    expect(needs[55]).toBeCloseTo(8 - (43 * 0.5) / 60, 9); // week 8: 7.64 h
    expect(needs[131]).toBeGreaterThan(7);
    expect(needs[132]).toBeCloseTo(7, 9); // absorbed after about four and a half months
  });
});

describe("SleepDebtTest", () => {
  it("on target nets to zero", () => {
    const l = ledger([["2026-06-01", 480], ["2026-06-02", 480], ["2026-06-03", 480]], 8);
    expect(l).toMatchObject({ nightCount: 3, isDebt: false, needMin: 480 });
    expect(l.balanceMin).toBeCloseTo(0, EPS);
  });

  it("debt carries at 60 % plus each night's shortfall beyond 30 minutes, and a surplus repays it (version 60)", () => {
    // 120 short → 90; 60 over → 0.6 × 90 − 60 = −6, under 10 so 0; 60 short → 30 (versions 40–59: 67.2).
    const l = ledger([["2026-06-01", 360], ["2026-06-02", 540], ["2026-06-03", 420]], 8);
    expect(l.balanceMin).toBeCloseTo(-30, EPS);
    expect(l.isDebt).toBe(true);
    expect(l.magnitudeMin).toBeCloseTo(30, EPS);
    expect(l.nights.map((n) => n.deltaMin)).toEqual([-120, 60, -60]);
  });

  it("skips no-data (null) nights", () => {
    const l = ledger([["2026-06-01", 480], ["2026-06-02", null], ["2026-06-04", 420]], 8);
    expect(l.nightCount).toBe(2);
    expect(l.balanceMin).toBeCloseTo(-30, EPS);
    expect(l.nights.map((n) => n.day)).toEqual(["2026-06-01", "2026-06-04"]);
  });

  it("counts a 0 as a night without sleep (SCORING_VERSION 25; noop skipped it like null)", () => {
    // 480 → 0; 0 → 450; 420 → 0.6 × 450 + 30 = 300 (versions 40–59: 480, 348).
    const l = ledger([["2026-06-01", 480], ["2026-06-02", null], ["2026-06-03", 0], ["2026-06-04", 420]], 8);
    expect(l.nightCount).toBe(3);
    expect(l.nights.map((n) => n.day)).toEqual(["2026-06-01", "2026-06-03", "2026-06-04"]);
    expect(l.balanceMin).toBeCloseTo(-300, EPS);
    expect(debtSeries([["2026-06-01", 480], ["2026-06-03", 0]], 8).at(-1)).toEqual(["2026-06-03", 450]);
  });

  it("the window cap keeps the most recent 14", () => {
    const series = Array.from({ length: 16 }, (_, i) => [`2026-06-${String(i + 1).padStart(2, "0")}`, 420] as [string, number]);
    const l = ledger(series, 8, 14);
    expect(l.nightCount).toBe(14);
    // 60 short every night: 30 × (1 − 0.6¹⁴) / 0.4 = 74.9 (versions 40–59: 149.9; version 39: 73.3).
    expect(l.balanceMin).toBeCloseTo(-74.9, EPS);
    expect(l.nights[0].day).toBe("2026-06-03");
    expect(l.nights.at(-1)!.day).toBe("2026-06-16");
  });

  it("empty ledger; the default need is 7.5 h (noop's 8 h case passed explicitly)", () => {
    expect(ledger([])).toMatchObject({ nightCount: 0, nights: [] });
    expect(ledger([]).balanceMin).toBeCloseTo(0, EPS);
    expect(ledger([["2026-06-01", null]]).nightCount).toBe(0);
    const l = ledger([["2026-06-01", 420]]);
    expect(l.needMin).toBe(defaultSleepNeedHours * 60);
    expect(l.balanceMin).toBeCloseTo(0, EPS); // 450 − 420 = 30 short: within the 30-minute tolerance (version 40)
    expect(ledger([["2026-06-01", 420]], 8).balanceMin).toBeCloseTo(-30, EPS); // 60 short: 30 beyond the tolerance
  });

  it("nap minutes add repayment credit", () => {
    const credited = creditedSleepMin(392, 48)!;
    expect(credited).toBe(440);
    expect(ledger([["2026-06-01", credited]], 8).balanceMin).toBeCloseTo(-10, EPS);
    expect(creditedSleepMin(null, 48)).toBeNull();
    expect(creditedSleepMin(0, 48)).toBeNull();
    expect(creditedSleepMin(392, -10)).toBe(392);
  });

  it("debt under ten minutes clears; exactly ten remains", () => {
    // 70 short → 40; then 0.6 × 40 = 24 less a surplus of 14.1 → 9.9 clears, of 14 → exactly 10 remains.
    expect(ledger([["2026-06-01", 410], ["2026-06-02", 494.1]], 8).balanceMin).toBeCloseTo(0, EPS);
    expect(ledger([["2026-06-01", 410], ["2026-06-02", 494]], 8).balanceMin).toBeCloseTo(-10, EPS);
  });

  it("the first 30 minutes short never count, only what is beyond them (version 60)", () => {
    expect(DEBT_TOLERANCE_MIN).toBe(30);
    expect(ledger([["2026-06-01", 450]], 8).balanceMin).toBeCloseTo(0, EPS); // 30 short
    expect(ledger([["2026-06-01", 449]], 8).balanceMin).toBeCloseTo(0, EPS); // 31 short: 1 counts (versions 40–59: 31)
    expect(ledger([["2026-06-01", 405]], 8).balanceMin).toBeCloseTo(-45, EPS); // 75 short
    // A within-tolerance night still lets the carried debt fade: 30 → 0.6 × 30 = 18.
    expect(ledger([["2026-06-01", 420], ["2026-06-02", 460]], 8).balanceMin).toBeCloseTo(-18, EPS);
    expect(DEBT_CARRY).toBe(0.6);
  });

  it("meeting need including the current debt clears it", () => {
    const l = ledger([["2026-06-01", 360], ["2026-06-02", 546]], 8);
    expect(l.balanceMin).toBeCloseTo(0, EPS);
    expect(l.isDebt).toBe(false);
  });

  it("extra sleep offsets up to an hour of later shortfall, fades, and never shows as debt (version 60)", () => {
    const nights = (...m: number[]) => m.map((x, i) => [`2026-06-0${i + 1}`, x] as [string, number]);
    // 45 over, then 75 short: 0.6 × −45 + 45 = 18, where the short night alone leaves 45.
    expect(ledger(nights(525, 405), 8).magnitudeMin).toBeCloseTo(18, EPS);
    // Credit stops at an hour: 3 h over is worth no more than 1 h over.
    expect(ledger(nights(660, 330), 8).magnitudeMin).toBeCloseTo(ledger(nights(540, 330), 8).magnitudeMin, EPS);
    expect(DEBT_CREDIT_MAX_MIN).toBe(60);
    // While there is credit the debt is 0, not its absolute value.
    expect(ledger(nights(600, 600), 8)).toMatchObject({ balanceMin: 0, magnitudeMin: 0, isDebt: false });
    expect(debtSeries(nights(600, 600), 8).map(([, d]) => d)).toEqual([0, 0]);
    // It fades by 0.6 a night: after five nights on target an hour of credit is gone.
    expect(ledger(nights(540, 480, 480, 480, 480, 480, 405), 8).magnitudeMin).toBeCloseTo(45, EPS);
  });

  it("imported debt is verbatim but does not seed the local fallback", () => {
    const values = debtSeries([["2026-06-01", 420], ["2026-06-02", 480]], 8, new Map([["2026-06-01", 61.25]]));
    expect(values[0][1]).toBe(61.25);
    expect(round1(values[1][1])).toBeCloseTo(18, EPS); // 30, then 0.6 × 30 + 0
  });

  it("debtSeries rounds like the ledger", () => {
    const series: [string, number][] = [["2026-06-01", 420], ["2026-06-02", 410]];
    expect(debtSeries(series, 8).at(-1)![1]).toBeCloseTo(58, EPS); // 30, then 0.6 × 30 + 40
    expect(debtSeries(series, 8).at(-1)![1]).toBe(ledger(series, 8).magnitudeMin);
  });

  it("an imported-only gap does not consume one of the 14 usable nights", () => {
    const usable = Array.from({ length: 14 }, (_, i) => [`2026-06-${String(i + 1).padStart(2, "0")}`, 420] as [string, number | null]);
    const series = [...usable.slice(0, 13), ["2026-06-14-imported-only", null] as [string, number | null], ...usable.slice(13)];
    const values = debtSeries(series, 8, new Map([["2026-06-14-imported-only", 91.25]]));
    expect(values).toHaveLength(15);
    expect(values[13][1]).toBe(91.25);
    expect(values.at(-1)![1]).toBeCloseTo(ledger(usable, 8, 14).magnitudeMin, EPS);
  });

  it("debtSeries recomputes each day from its trailing usable window", () => {
    const series = Array.from({ length: 16 }, (_, i) => [`2026-06-${String(i + 1).padStart(2, "0")}`, 391 + i] as [string, number]);
    const values = debtSeries(series, 8, new Map(), 14);
    expect(values).toHaveLength(16);
    values.forEach(([day, debt], i) => {
      expect(day).toBe(series[i][0]);
      expect(debt).toBeCloseTo(ledger(series.slice(0, i + 1), 8, 14).magnitudeMin, EPS);
    });
  });

  it("round1 rounds half-ties away from zero", () => {
    expect(round1(-0.05)).toBeCloseTo(-0.1, EPS);
    expect(round1(0.05)).toBeCloseTo(0.1, EPS);
    expect(round1(-0.04)).toBeCloseTo(0, EPS);
    expect(round1(-0.25)).toBeCloseTo(-0.3, EPS);
  });
});

describe("sleepConsistency (1 − CV)", () => {
  it("is 1 − population CV of nightly hours, clamped, null under 3 nights", () => {
    const sd = Math.sqrt(2 / 3);
    expect(sleepConsistency([7, 8, 9])).toBeCloseTo(1 - sd / 8, 12);
    expect(sleepConsistency([8, 8, 8])).toBe(1);
    expect(sleepConsistency([8, 0, 8])).toBeNull();
    expect(sleepConsistency([1, 1, 20])).toBe(0);
  });
});

describe("a night spent awake (SCORING_VERSION 25)", () => {
  const night = { hrMinutes: 340, medianHr: 70, steps: 400 };
  const awake = (over: Partial<typeof night> = {}, restingHr: number | null = 58, sessionOverlapsNight = false) =>
    awakeAllNight({ night: { ...night, ...over }, restingHr, sessionOverlapsNight });

  it("needs the band worn, HR above resting and steps, each at its edge", () => {
    expect(allNighterConfig).toMatchObject({ nightMinutes: 360, wornMin: 300, hrAboveRest: 5, minSteps: 100 });
    expect(awake()).toBe(true);
    expect(awake({ hrMinutes: 300 })).toBe(true);
    expect(awake({ hrMinutes: 299 })).toBe(false);
    expect(awake({ medianHr: 63 })).toBe(true);
    expect(awake({ medianHr: 62.9 })).toBe(false);
    expect(awake({ steps: 100 })).toBe(true);
    expect(awake({ steps: 99 })).toBe(false);
  });

  it("any sleep session touching 00:00–06:00 rules it out, and so do missing inputs", () => {
    expect(awake({}, 58, true)).toBe(false);
    expect(awake({}, null)).toBe(false);
    expect(awake({ medianHr: null as unknown as number })).toBe(false);
    expect(awakeAllNight({ night: null, restingHr: 58, sessionOverlapsNight: false })).toBe(false);
  });

  it("nightSummary reads only the first 360 minutes: worn minutes, their median HR, and steps", () => {
    const hr = [...Array(100).fill(null), ...Array(130).fill(60), ...Array(130).fill(80), ...Array(1080).fill(150)];
    const steps = [...Array(359).fill(1), 50, ...Array(1080).fill(500)];
    expect(nightSummary(hr, steps)).toEqual({ hrMinutes: 260, medianHr: 70, steps: 409 });
    expect(nightSummary([], [])).toEqual({ hrMinutes: 0, medianHr: null, steps: 0 });
  });

  it("credits a night spent awake as 0 plus yesterday's naps; otherwise no main sleep is still no data", () => {
    expect(creditedSleepMin(null, 45, { awakeAllNight: true })).toBe(45);
    expect(creditedSleepMin(null, 0, { awakeAllNight: true })).toBe(0);
    expect(creditedSleepMin(null, 45)).toBeNull();
    expect(creditedSleepMin(0, 45)).toBeNull();
    expect(creditedSleepMin(420, 30, { awakeAllNight: true })).toBe(450);
  });

  it("debt is now monotonic in sleep: an all-nighter costs more than a 1 h night (version 24: it cost nothing)", () => {
    const after = (slept: number | null) => ledger([["2026-06-01", 450], ["2026-06-02", slept]], 7.5).magnitudeMin;
    expect(after(60)).toBeCloseTo(360, EPS); // the 390-minute shortfall less the tolerance
    expect(after(0)).toBeCloseTo(420, EPS);
    expect(after(null)).toBe(0);
    const curve = Array.from({ length: 9 }, (_, h) => after(h * 60));
    for (let h = 1; h < curve.length; h++) expect(curve[h]).toBeLessThanOrEqual(curve[h - 1]);
  });
});

describe("a night without stages (SCORING_VERSION 31)", () => {
  const H = 3600;
  // The audit's night: 7 h asleep, 90 % efficiency, need 7.5 h, consistency 0.8; staged with 1 h deep and 1.6 h REM.
  const dur = (7 / 7.5) * 100;
  const staged = rest(7 * H, 0.9, 1.0 * H, 1.6 * H, 7.5, 0.8)!;

  it("restorativeScore is the same component rest() always used", () => {
    expect(restorativeScore(1.0 * H, 1.6 * H, 7 * H)).toBeCloseTo((2.6 / 7 / 0.5) * 100 * 1, 10);
    expect(staged).toBeCloseTo(Math.round((0.5 * dur + 0.2 * 90 + 0.2 * restorativeScore(H, 1.6 * H, 7 * H) + 0.1 * 80) * 100) / 100, 10);
    expect(staged).toBeCloseTo(87.5, 0);
  });

  it("with your usual restorative component it scores as that, by hand; with your own usual it matches the staged night", () => {
    expect(rest(7 * H, 0.9, null, null, 7.5, 0.8, { usualRestorative: 70 })).toBeCloseTo(Math.round((0.5 * dur + 0.2 * 90 + 0.2 * 70 + 0.1 * 80) * 100) / 100, 10);
    expect(rest(7 * H, 0.9, null, null, 7.5, 0.8, { usualRestorative: restorativeScore(H, 1.6 * H, 7 * H) })).toBeCloseTo(staged, 6);
    // Version 30 scored deep and REM as 0: about 15 points lower.
    expect(staged - rest(7 * H, 0.9, 0, 0, 7.5, 0.8)!).toBeGreaterThan(14);
  });

  it("with no usual it leaves the restorative part out and renormalises the other three", () => {
    expect(rest(7 * H, 0.9, null, null, 7.5, 0.8)).toBeCloseTo(Math.round(((0.5 * dur + 0.2 * 90 + 0.1 * 80) / 0.8) * 100) / 100, 10);
    expect(rest(7 * H, 0.9, H, null, 7.5, 0.8)).toBe(rest(7 * H, 0.9, null, null, 7.5, 0.8)); // either one missing
  });

  it("a known 0 is measured, not missing: deep 0 and REM 0 still score 0 restorative", () => {
    expect(rest(7 * H, 0.9, 0, 0, 7.5, 0.8, { usualRestorative: 70 })).toBeCloseTo(Math.round((0.5 * dur + 0.2 * 90 + 0.1 * 80) * 100) / 100, 10);
  });

  it("the usual is the median of the last 28 staged nights, from 5 of them", () => {
    expect(usualRestorativeNights).toBe(28);
    expect(minUsualRestorativeNights).toBe(5);
  });
});

describe("restorative targets by age (SCORING_VERSION 43, audit S8)", () => {
  /** Version 42's component: 50 % deep + REM and 13 % deep at every age. */
  const v42 = (deep: number, rem: number, asleep: number) =>
    Math.min(100, ((deep + rem) / asleep / 0.5) * 100) * (0.5 + 0.5 * Math.min(1, Math.max(0, deep / asleep / 0.13)));

  it("13 % deep and 50 % deep + REM to 40 (and an unknown age), sliding to 9.1 % and 42 % at 60, flat after", () => {
    for (const a of [null, 0, 12, 18, 35, 40]) expect(restorativeTargets(a)).toEqual({ deep: 0.13, restorative: restorativeTargetShare });
    expect(restorativeTargets(50).deep).toBeCloseTo(0.1105, 12);
    expect(restorativeTargets(50).restorative).toBeCloseTo(0.46, 12);
    for (const a of [60, 70, 95]) {
      expect(restorativeTargets(a).deep).toBeCloseTo(0.091, 12);
      expect(restorativeTargets(a).restorative).toBeCloseTo(0.42, 12);
    }
  });

  it("changes smoothly with age: no step on a birthday", () => {
    let worst = 0;
    for (let d = 35 * 365; d < 65 * 365; d++) worst = Math.max(worst, Math.abs(restorativeTargets((d + 1) / 365).deep - restorativeTargets(d / 365).deep));
    expect(worst).toBeLessThan(1e-5);
  });

  it("under 40 the component is version 42's to the bit", () => {
    for (const [deep, rem] of [[1, 1.6], [0.2, 1], [0.6, 1.2], [1.5, 2.5], [0, 0]]) {
      for (const age of [null, 22, 36, 40]) expect(restorativeScore(deep * H, rem * H, 7 * H, age)).toBe(v42(deep * H, rem * H, 7 * H));
    }
  });

  it("the audit's 70-year-old (7 % deep, 19 % REM): 40 → 55 restorative, about 3 points of Sleep Performance", () => {
    const deep = 0.07 * 7.2 * H, rem = 0.19 * 7.2 * H, asleep = 7.2 * H;
    expect(v42(deep, rem, asleep)).toBeCloseTo(40, 0);
    expect(restorativeScore(deep, rem, asleep, 70)).toBeCloseTo(((0.26 / 0.42) * 100) * (0.5 + 0.5 * (0.07 / 0.091)), 9); // 54.8
    const now = rest(asleep, 0.85, deep, rem, 7.2, 0.8, { ageYears: 70 })!;
    const before = rest(asleep, 0.85, deep, rem, 7.2, 0.8)!;
    expect(now - before).toBeCloseTo(0.2 * (restorativeScore(deep, rem, asleep, 70) - v42(deep, rem, asleep)), 1);
  });

  it("little deep sleep still costs up to half at any age: 2 % deep at 70 keeps a deep factor of 0.61", () => {
    const deep = 0.02 * 7 * H, rem = 0.2 * 7 * H;
    const factor = restorativeScore(deep, rem, 7 * H, 70) / Math.min(100, (0.22 / 0.42) * 100);
    expect(factor).toBeLessThanOrEqual(0.62);
    expect(restorativeScore(deep, rem, 7 * H, 70)).toBeLessThan(35);
  });
});

describe("one night from its pieces (SCORING_VERSION 53)", () => {
  // The owner's nights (IST, from Health Connect), on a 2026 day: hh:mm → seconds.
  const t = (hm: string, day = 0) => day * 86400 + Number(hm.slice(0, 2)) * 3600 + Number(hm.slice(3)) * 60;
  const s = (id: string, from: string, to: string, fromDay = 0) => ({ id, startTs: t(from, fromDay), endTs: t(to, from > to ? fromDay + 1 : fromDay) });
  const ids = (xs: { id: string }[]) => xs.map((x) => x.id);
  const G = nightJoinConfig.maxGapMin;

  it("Mar 19: back to sleep 22 minutes after waking is the same night", () => {
    expect(ids(joinNight(s("main", "01:04", "07:50"), [s("b", "08:12", "09:12")]))).toEqual(["main", "b"]);
  });

  it("Jul 29: three pieces chained by 20 and 7 minutes, two of them before the main", () => {
    const main = s("main", "07:19", "09:34");
    expect(ids(joinNight(main, [s("b", "05:15", "07:12"), s("a", "03:45", "04:55")]))).toEqual(["a", "b", "main"]);
  });

  it("Jul 3: a piece before the main, across the night", () => {
    expect(ids(joinNight(s("main", "03:08", "06:19"), [s("a", "01:07", "02:43")]))).toEqual(["a", "main"]);
  });

  it("a piece ending before midnight joins the night after it", () => {
    expect(ids(joinNight(s("main", "00:30", "07:00", 1), [s("a", "22:10", "23:50", 0)]))).toEqual(["a", "main"]);
  });

  it(`Apr 6: ${183} minutes awake is a separate sleep; so is an afternoon nap (Oct 11)`, () => {
    expect(ids(joinNight(s("main", "00:19", "04:21"), [s("b", "07:24", "08:29")]))).toEqual(["main"]);
    expect(ids(joinNight(s("main", "00:28", "08:37"), [s("nap", "15:59", "17:57")]))).toEqual(["main"]);
  });

  it(`a gap of exactly ${G} minutes joins; one minute more doesn't`, () => {
    const main = s("main", "00:00", "05:00");
    expect(ids(joinNight(main, [{ id: "b", startTs: main.endTs + G * 60, endTs: main.endTs + G * 60 + 3600 }]))).toEqual(["main", "b"]);
    expect(ids(joinNight(main, [{ id: "b", startTs: main.endTs + G * 60 + 60, endTs: main.endTs + G * 60 + 3660 }]))).toEqual(["main"]);
  });

  it("the order of the others doesn't matter, and with the join off (version 52) nothing joins", () => {
    const main = s("main", "00:18", "03:42");
    const others = [s("c", "06:18", "07:36"), s("b", "04:51", "05:56"), s("nap", "15:00", "16:00")];
    expect(ids(joinNight(main, others))).toEqual(["main", "b", "c"]);
    expect(ids(joinNight(main, [...others].reverse()))).toEqual(["main", "b", "c"]);
    const keep = nightJoinConfig.maxGapMin;
    nightJoinConfig.maxGapMin = 0;
    try {
      expect(ids(joinNight(main, others))).toEqual(["main"]);
    } finally {
      nightJoinConfig.maxGapMin = keep;
    }
  });
});
