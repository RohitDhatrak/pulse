// Own algorithm (docs/algorithms/fitness-level.md): VO2max percentile for age decade and sex from the FRIEND
// treadmill reference standards, a category from the percentile, and the 50th-percentile (median) reference that
// Healthspan scores VO2max against (the 75th before scoring version 19). Since scoring version 49 the percentile reads
// a row for the exact age (between decade midpoints, and past 75 in line with Healthspan's reference), not the decade's
// row: on a decade birthday the same VO2max jumped 18–30 points.

export type Sex = "male" | "female";

/** [x, y] points with ascending x. */
export type Knots = readonly (readonly [number, number])[];

/** Linear between knots, flat beyond the first and last. */
export function piecewiseLinear(knots: Knots, x: number): number {
  if (x <= knots[0][0]) return knots[0][1];
  for (let i = 1; i < knots.length; i++) {
    const [x1, y1] = knots[i];
    if (x <= x1) {
      const [x0, y0] = knots[i - 1];
      return y0 + ((y1 - y0) * (x - x0)) / (x1 - x0);
    }
  }
  return knots[knots.length - 1][1];
}

/** Column percentiles of the FRIEND table. */
export const FRIEND_PERCENTILES: readonly number[] = [5, 10, 25, 50, 75, 90, 95];

/**
 * Measured treadmill VO2max (mL O2·kg⁻¹·min⁻¹), rows 20–29 … 70–79. Kaminsky et al. 2015, Mayo Clin Proc
 * 90(11):1515–1523, Table 2 ("Men/Women from FRIEND"; 7,783 tests, RER ≥ 1.0, no CVD).
 */
export const FRIEND_TREADMILL: Record<Sex, readonly (readonly number[])[]> = {
  male: [
    [29.0, 32.1, 40.1, 48.0, 55.2, 61.8, 66.3],
    [27.2, 30.2, 35.9, 42.4, 49.2, 56.5, 59.8],
    [24.2, 26.8, 31.9, 37.8, 45.0, 52.1, 55.6],
    [20.9, 22.8, 27.1, 32.6, 39.7, 45.6, 50.7],
    [17.4, 19.8, 23.7, 28.2, 34.5, 40.3, 43.0],
    [16.3, 17.1, 20.4, 24.4, 30.4, 36.6, 39.7],
  ],
  female: [
    [21.7, 23.9, 30.5, 37.6, 44.7, 51.3, 56.0],
    [19.0, 20.9, 25.3, 30.2, 36.1, 41.4, 45.8],
    [17.0, 18.8, 22.1, 26.7, 32.4, 38.4, 41.7],
    [16.0, 17.3, 19.9, 23.4, 27.6, 32.0, 35.9],
    [13.4, 14.6, 17.2, 20.0, 23.8, 27.0, 29.4],
    [13.1, 13.6, 15.6, 18.3, 20.8, 23.1, 24.1],
  ],
};

export const fitnessLevelConfig = {
  /** Lowest percentile of each category (*tunable*); below `fair` is poor. */
  categoryFloors: { fair: 20, good: 40, excellent: 60, superior: 80 },
  /**
   * Healthspan's VO2max reference (*tunable*); must be one of FRIEND_PERCENTILES. The median since scoring version
   * 19 ("meets guidelines"; it was the 75th percentile, a fit person).
   */
  referencePercentile: 50,
  /** Floor of the extended reference past 75, mL/kg/min. */
  minVo2max: 15,
};

/**
 * The VO2max to show (version 75): a run's reading counts fully for `runFullDays`, then gives way to the newest daily
 * estimate, day by day, until `maxAgeDays`. A run from 89 days ago beat yesterday's estimate, then dropped out overnight
 * (52 to 41); and an estimate of any age was shown as current.
 */
export const vo2maxSourceConfig = { runFullDays: 14, maxAgeDays: 90 };
type Reading = { value: number; day: string; /** Days ago. */ age: number };
export function currentVo2max(run: Reading | null, daily: Reading | null): { value: number; source: "run" | "daily" | "blend"; day: string } | null {
  const { runFullDays, maxAgeDays } = vo2maxSourceConfig;
  const r = run && run.age < maxAgeDays ? run : null;
  const d = daily && daily.age < maxAgeDays ? daily : null;
  if (!r || !d) {
    const only = r ?? d;
    return only && { value: only.value, source: r ? "run" : "daily", day: only.day };
  }
  const w = Math.min(1, (maxAgeDays - r.age) / (maxAgeDays - runFullDays));
  if (w === 1) return { value: r.value, source: "run", day: r.day };
  return { value: w * r.value + (1 - w) * d.value, source: "blend", day: r.day };
}

export type FitnessCategory = "poor" | "fair" | "good" | "excellent" | "superior";

/**
 * The FRIEND row (VO2max at each of FRIEND_PERCENTILES) for an exact age (scoring version 49). Up to 75 each column is
 * linear between decade midpoints (25, 35 … 75) and flat below 25, as `vo2maxAtPercentile`. Past 75 the 75-year row
 * is scaled with Healthspan's reference, so the median stays on it and the columns keep their order; extending each
 * column on its own to the floor of 15 collapsed them (a woman of 85 at 16 read the 95th).
 */
export function friendRowAt(age: number, sex: Sex): number[] {
  if (age <= 75) return FRIEND_PERCENTILES.map((p) => vo2maxAtPercentile(age, sex, p));
  const scale = referenceVo2max(age, sex) / referenceVo2max(75, sex);
  return FRIEND_PERCENTILES.map((p) => vo2maxAtPercentile(75, sex, p) * scale);
}

/** Percentile for a VO2max at an exact age, linear between the published columns and clamped to [5, 95]. */
export function vo2maxPercentile(vo2max: number, age: number, sex: Sex): number {
  return piecewiseLinear(
    friendRowAt(age, sex).map((v, i) => [v, FRIEND_PERCENTILES[i]] as const),
    vo2max,
  );
}

export function fitnessCategory(percentile: number): FitnessCategory {
  const f = fitnessLevelConfig.categoryFloors;
  if (percentile >= f.superior) return "superior";
  if (percentile >= f.excellent) return "excellent";
  if (percentile >= f.good) return "good";
  if (percentile >= f.fair) return "fair";
  return "poor";
}

/** Null for a VO2max or age that isn't a real number (it read as "superior", or crashed). */
export function fitnessLevel(vo2max: number, age: number, sex: Sex): { percentile: number; category: FitnessCategory } | null {
  if (!Number.isFinite(vo2max) || vo2max <= 0 || !Number.isFinite(age) || age < 0) return null;
  const percentile = vo2maxPercentile(vo2max, age, sex);
  return { percentile, category: fitnessCategory(percentile) };
}

/**
 * The reference-percentile VO2max for an age, linear between decade midpoints (25, 35 … 75) so that
 * Healthspan's Pulse Age does not jump on a decade birthday, and extended past 75 (`vo2maxAtPercentileExtended`).
 */
export function referenceVo2max(age: number, sex: Sex): number {
  return vo2maxAtPercentileExtended(age, sex, fitnessLevelConfig.referencePercentile);
}

/**
 * `vo2maxAtPercentile`, continued past 75 with the 65 → 75 slope and floored at `minVo2max` (scoring version 19).
 * FRIEND has no row above 70–79, so the plain lookup froze an 85-year-old's reference at the 70s value.
 */
export function vo2maxAtPercentileExtended(age: number, sex: Sex, percentile: number): number {
  const at75 = vo2maxAtPercentile(75, sex, percentile);
  if (age <= 75) return vo2maxAtPercentile(age, sex, percentile);
  const slope = (at75 - vo2maxAtPercentile(65, sex, percentile)) / 10;
  return Math.max(fitnessLevelConfig.minVo2max, at75 + slope * (age - 75));
}

/** The FRIEND VO2max at one of FRIEND_PERCENTILES for an age, linear between decade midpoints (25, 35 … 75). */
export function vo2maxAtPercentile(age: number, sex: Sex, percentile: number): number {
  const col = FRIEND_PERCENTILES.indexOf(percentile);
  if (col < 0) throw new Error(`no FRIEND column for percentile ${percentile}`);
  return piecewiseLinear(
    FRIEND_TREADMILL[sex].map((row, i) => [25 + 10 * i, row[col]] as const),
    age,
  );
}
