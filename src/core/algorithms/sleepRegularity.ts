// Own algorithm (docs/algorithms/sleep-regularity.md): the Sleep Regularity Index (Phillips et al. 2017,
// Sci Rep 7:3216). Each minute of the window is asleep or awake, and
// SRI = −100 + 200 · P(same state at t and t + 24 h), over minute pairs whose two days both have data.

export const sleepRegularityConfig = {
  /** Days in the window (*tunable*; the plan's "last 7 days", as in UK Biobank's 7-day SRI). */
  windowDays: 7,
};

const MIN_PER_DAY = 1440;

/**
 * SRI on [−100, 100], or null when no pair of consecutive covered days exists.
 * @param sessions every sleep session (main sleep and naps), unix seconds; naps count as sleep.
 * @param windowStart unix seconds where the first day starts (the pipeline uses local noon, so days run noon to noon).
 * @param covered one flag per day: false when the day has no data (band not worn), so its pairs are skipped.
 * @param dayStarts where each day starts and the last one ends (one more than `covered`); 24 h apart when omitted.
 */
export function sleepRegularityIndex(
  sessions: { start: number; end: number }[],
  windowStart: number,
  covered: boolean[] = Array(sleepRegularityConfig.windowDays).fill(true),
  dayStarts: number[] = Array.from({ length: covered.length + 1 }, (_, d) => windowStart + d * MIN_PER_DAY * 60),
): number | null {
  const asleep = new Uint8Array(covered.length * MIN_PER_DAY);
  // Clock minute m of day d is asleep when a session covers its start. Its first half counts from the day's own start and
  // its second half back from the next one, so both stay on the clock when the clocks change that night (version 75): the
  // same bedtimes cost 2.8 points for a week. The hour added or skipped falls at midnight.
  const half = MIN_PER_DAY / 2;
  const fill = (s: { start: number; end: number }, origin: number, first: number) => {
    const at = (ts: number) => Math.min(half, Math.max(0, Math.ceil((ts - origin) / 60)));
    asleep.fill(1, first + at(s.start), first + at(s.end));
  };
  for (let d = 0; d < covered.length; d++) {
    for (const s of sessions) {
      fill(s, dayStarts[d], d * MIN_PER_DAY);
      fill(s, dayStarts[d + 1] - half * 60, d * MIN_PER_DAY + half);
    }
  }
  let same = 0;
  let pairs = 0;
  for (let d = 0; d + 1 < covered.length; d++) {
    if (!covered[d] || !covered[d + 1]) continue;
    for (let m = d * MIN_PER_DAY; m < (d + 1) * MIN_PER_DAY; m++) {
      pairs++;
      if (asleep[m] === asleep[m + MIN_PER_DAY]) same++;
    }
  }
  return pairs === 0 ? null : -100 + (200 * same) / pairs;
}

/**
 * Whether a noon-to-noon period is covered (SCORING_VERSION 44, audit S9): we know how its night went, because a main
 * sleep overlaps it or the band showed the night spent awake (`awakeAllNight`, version 25). Naps alone don't cover it.
 * It was at least 720 minutes with heart rate: night-only wearers (about 510) never had an SRI, and a day worn 12 h
 * whose night the band missed read as a whole night awake.
 */
export function nightCovered(periodStart: number, periodEnd: number, mainSessions: { start: number; end: number }[], awakeAllNight: boolean): boolean {
  return awakeAllNight || mainSessions.some((s) => s.start < periodEnd && s.end > periodStart);
}

/** The 0–100 display value: max(0, SRI). */
export const sriDisplay = (sri: number): number => Math.max(0, sri);

/** The display value on [0, 1], for sleep.rest()'s `consistency` parameter. */
export const sriConsistency = (sri: number | null): number | null => (sri == null ? null : sriDisplay(sri) / 100);
