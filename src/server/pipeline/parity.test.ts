// The Postgres pipeline scores the demo database exactly as the snapshot in __parity__ records. It first proved the
// port reproduced the SQLite build (8e93863); re-recorded 2026-10-04 when the seed moved to day-index keys (the
// demo's inputs changed, not the scorers). Re-recorded for SCORING_VERSION 9 (early-baseline spread and z shrink):
// only recovery moved; strain and sleep are byte-identical to the previous snapshot. Re-recorded for SCORING_VERSION 15
// (sleep need: median, adult floor 7 h): sleep and recovery moved by design; strain is byte-identical.
// Re-recorded for SCORING_VERSION 17 (Recovery's sleep term centred on your own usual night): only recovery moved;
// strain and sleep are byte-identical.
// Re-recorded for SCORING_VERSION 30 (the illness hold): only recovery moved, from the seed's illness on (3 held nights,
// then the week after 3–6 points lower, fading to under 1 point within a month); strain and sleep are byte-identical.
// Re-recorded for SCORING_VERSION 32 (a robust first week for baselines): only recovery moved, by at most 0.41 points in
// days 7–29 and about 0.01 after day 60 (the seed has no early glitch); strain and sleep are byte-identical.
// Re-recorded for SCORING_VERSION 35 (Recovery scores the sleeping heart rate against its own baseline once trusted):
// only recovery moved, by 1.35 points on average (at most 4.8, mean change +0.03, the same 53 / 93 / 24 green, yellow
// and red days); strain and sleep are byte-identical.
// Re-recorded for SCORING_VERSION 36 (spread floors that scale with the person; stress skips light movement's cool-down):
// only recovery moved, by 1.08 points on average (at most 5.1, mean change −0.01; 52 / 93 / 25 green, yellow and red
// days, from 53 / 93 / 24); strain and sleep are byte-identical.
// Re-recorded for SCORING_VERSION 37 (a fewer-input night scaled back to the full set's spread): only recovery moved,
// on the 16 nights without skin temperature (0.74 points on average, at most 1.4); the 154 full-input nights, strain
// and sleep are byte-identical, and the bands stay 52 / 93 / 25.
// Re-recorded for SCORING_VERSION 40 (the held sleep need, the new debt ledger): sleep moved on 61 nights by at most
// 1.14 points (mean 91.56 → 91.40) where the held need sits above the plain median, and recovery by at most 0.44 through
// its sleep term; strain is byte-identical.
// Re-recorded for SCORING_VERSION 58 (Sleep Performance limited on short nights): sleep moved on 5 nights, by at most 6
// points down, and recovery on 12 by at most 3 through its sleep term; strain is byte-identical, the bands 52 / 93 / 25.
// Re-recorded for SCORING_VERSION 59 (heart-rate zone 1 from 40 % of reserve): only strain moved, never down; recovery
// and sleep are byte-identical.
// Re-recorded for SCORING_VERSION 63 (skin temperature counts only beyond the person's usual spread): only recovery moved,
// by 0.17 points on average (at most 1.6); 53 / 92 / 25 green, yellow and red days, from 52 / 93 / 25.
// Re-recorded for SCORING_VERSION 70 (brisk walking below zone 1 counts, version 65): only strain moved, never down, by 3.9 of
// 100 on average on 172 days (0.8 on the 0–21 scale); recovery and sleep are byte-identical.
// Changed for the demo's day without minute steps (SCENARIO.stepsGap): only that day's strain, 36.22 to 33.56, which loses its
// brisk walking. SCORING_VERSION 74 itself moved none of the three.
import { expect, it } from "vitest";
import { rows, sql } from "../db";
import { seeded, USER } from "../testing";
import snapshot from "./__parity__/sqlite-scores.json";

type Day = { day: string; recovery: number | null; strain: number | null; sleep: number | null };

it("reproduces the SQLite build's recovery, strain and sleep on every seeded day", async () => {
  const actual = await rows<Day>(
    await seeded(),
    sql`select day, (recovery->>'value')::float8 recovery, (strain->>'effort')::float8 strain,
          coalesce((sleep->>'performance')::float8, (sleep->>'value')::float8) sleep
        from daily_scores where user_id = ${USER} order by day`,
  );
  const expected = snapshot as Day[];
  expect(actual.map((d) => d.day)).toEqual(expected.map((d) => d.day));
  expected.forEach((e, i) => {
    for (const k of ["recovery", "strain", "sleep"] as const) {
      const a = actual[i][k];
      if (e[k] == null) expect(a, `${e.day} ${k}`).toBeNull();
      else expect(Math.abs(a! - e[k]!), `${e.day} ${k}: ${a} vs ${e[k]}`).toBeLessThan(1e-6);
    }
  });
});
