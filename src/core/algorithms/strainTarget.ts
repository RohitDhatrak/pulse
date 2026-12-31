// Own algorithm (docs/algorithms/strain-target.md): today's Day Strain range on the reference app's 0–21 scale.
// Since SCORING_VERSION 11 it is worked out in linear load (TRIMP) and converted to 0–21 only for display:
// your typical training session × a Recovery multiplier centred on your own last 28 days, about one Strain point
// wide, capped while load climbs fast or while you come back from a break (5 days without a session). Every
// constant below was checked by simulating light, heavy, daily and sedentary users and 26 weeks of following the
// target (see the doc). Since SCORING_VERSION 26 the progression limit compares sessions with sessions: it used the
// earlier window's "typical session", which after a low month (a beginner, a break with the band on) was a rest day,
// and pinned the target near rest level for up to 5 weeks. Since SCORING_VERSION 48 the typical session is at least a
// starter session: someone whose heart rate never reached zone 1 had no target ("calibrating" forever), and someone
// training every other week was asked for a rest day. Since SCORING_VERSION 67 a day that calls for rest gets a rest
// day's range: a red Recovery asks for no more than your average day's Strain, an illness signal for no training.
import { loadToStrain, starterSession, trainingDayShare, typicalSession } from "../scoring/load";
import { effortFromStrainScale, percentile, strainToTrimp } from "../scoring/strain";
import { band, type RecoveryBand } from "../scoring/recovery";

export { strainPointsAbove, typicalSession } from "../scoring/load";

export const strainTargetConfig = {
  /** Days behind the typical session, and the earlier window the progression limit compares with. */
  windowDays: 28,
  /** Fewer days with a load than this → no target (calibrating); in practice the target starts on day 8. */
  minDays: 7,
  /** Fewer days with a load than this → still shown, tagged as an estimate. */
  estimateBelowDays: 14,
  /** A training day is a load of at least this share of the window's 90th percentile. */
  trainingDayShare,
  /**
   * The typical session may grow at most this much over the previous 28 days' sessions (needs `estimateBelowDays`
   * loads there, and `minEarlierSessions` of them sessions at today's level).
   */
  maxGrowth: 0.1,
  /**
   * Sessions at today's level (≥ `trainingDayShare` × today's typical session) the previous 28 days need before the
   * limit applies, about one a week (version 26). With fewer, those weeks were a low period, not a smaller habit to
   * grow from; 3 still let a mostly-rest window hold a beginner down (docs/algorithms/strain-target.md).
   */
  minEarlierSessions: 4,
  /** ln(multiplier) anchors on Recovery, linear in between and flat outside: a normal night (58) is 1×. */
  anchors: [
    [10, Math.log(0.35)],
    [58, 0],
    [90, Math.log(1.4)],
  ] as readonly (readonly [number, number])[],
  /** Recoveries needed before the multiplier is centred on your own last 28 days. */
  minRecoveriesToCentre: 14,
  /** The range is mid ÷ width … mid × width (symmetric in load; about one Strain point). */
  width: 1.25,
  /** ACWR above this caps the upper bound at the typical session (readiness' "building fast" edge). */
  acwrCapAbove: 1.3,
  /**
   * A break: none of the last this-many days was a training day (≥ `trainingDayShare` × the typical session), worn
   * or not. "5 of the last 7" fired on ordinary 2–3-session weeks, whose gaps are at most 3 days.
   */
  breakDays: 5,
  /** Version 75: with a slower rhythm, a break is this many times your usual gap between sessions, up to `maxBreakDays`. */
  breakGapShare: 1.5,
  maxBreakDays: 14,
  /**
   * The least the typical session can be, in TRIMP (version 48): about Strain 8, half an hour in zone 1 (a brisk walk) or a quarter
   * in zone 2. Below it the target is a starter, not your own, so it shows as an estimate and never as "returning".
   */
  starterSession,
  /**
   * Version 67: at the first Recovery (the top of red) and below, the range stops at your average day's Strain; the hold
   * fades out up to the second, a normal night.
   */
  restFades: [33, 58] as readonly [number, number],
  /**
   * …and it is for light users only: in full up to this multiple of the starter session, not at all from the second. For
   * someone who trains, 0.35 of a session is already a rest, and a target held at their average would lower that average
   * month after month (simulated: down to 9 % of their session in 26 weeks on poor Recovery).
   */
  lightFades: [1, 2] as readonly [number, number],
  /** Version 74: on an illness day the range never tops this Strain. At a usual load of 400, "rest today" allowed 11.3. */
  illMaxStrain: 8,
  /** Display bounds, 0–21. */
  min: 4,
  max: 19,
};

export interface StrainTarget {
  /** 0–21. */
  low: number;
  high: number;
  /** Your typical training session on the 0–21 scale. */
  base: number;
  band: RecoveryBand;
  /** Fewer than `estimateBelowDays` days with a load: the range is your own, but an estimate. */
  coldStart: boolean;
  /** "capped": load climbing fast (ACWR > 1.3); "returning": coming back from a break. */
  acwrRule: "capped" | "returning" | null;
  /** Your own typical session is under `starterSession` (or there is none): the range is built on the starter. */
  starter: boolean;
  /**
   * The range is a rest day's (version 67). "illness": the illness signal is raised, or you logged feeling unwell.
   * "red": a red Recovery, and the range held at your average day's Strain. Absent otherwise.
   */
  easy?: "illness" | "red";
  /**
   * How much of the rest-day hold a low Recovery applied, 0–1, when it lowered the range (version 74). 1 means the range
   * stops at your average day's Strain; absent on illness days and when nothing was held.
   */
  hold?: number;
}

export interface StrainTargetInput {
  /** Daily TRIMP for the days before today, oldest first; null is a day without a load (band off). */
  priorLoad: (number | null)[];
  /** Recovery scores of the days before today, oldest first. */
  priorRecovery: number[];
  /** Today's Recovery, 0–100. */
  recovery: number;
  /** Readiness' ACWR (linear TRIMP) for yesterday, or null. */
  acwr: number | null;
  /** The illness signal is raised, or illness is logged, for today (version 67). */
  unwell?: boolean;
}

/** Days without a session that make a break. One session a week was "returning" on 27 % of days (audit T9). */
function breakLength(window: (number | null)[], restBelow: number): number {
  const c = strainTargetConfig;
  const at = window.flatMap((v, i) => (v != null && v >= restBelow ? [i] : []));
  const gaps = at.slice(1).map((d, i) => d - at[i]).sort((a, b) => a - b);
  if (gaps.length < 2) return c.breakDays;
  return Math.min(c.maxBreakDays, Math.max(c.breakDays, Math.ceil(c.breakGapShare * percentile(gaps, 50))));
}

const observed = (xs: (number | null)[]) => xs.filter((v): v is number => v != null);

/** ln of the Recovery multiplier before centring: piecewise linear between the anchors, flat outside. */
export function recoveryLogMultiplier(recovery: number): number {
  const a = strainTargetConfig.anchors;
  if (recovery <= a[0][0]) return a[0][1];
  for (let i = 1; i < a.length; i++) {
    if (recovery <= a[i][0]) {
      const t = (recovery - a[i - 1][0]) / (a[i][0] - a[i - 1][0]);
      return a[i - 1][1] + t * (a[i][1] - a[i - 1][1]);
    }
  }
  return a[a.length - 1][1];
}

const toStrain = loadToStrain;
/** Day Strain, 0–21 → TRIMP. */
const toLoad = (strain: number) => strainToTrimp(effortFromStrainScale(strain));

/** Today's Strain range, or null while there are fewer than `minDays` days with a load (or no starter and no session). */
export function strainTarget({ priorLoad, priorRecovery, recovery, acwr, unwell }: StrainTargetInput): StrainTarget | null {
  const c = strainTargetConfig;
  const window = observed(priorLoad.slice(-c.windowDays));
  if (window.length < c.minDays) return null;
  let own = typicalSession(window) ?? 0;

  // Progression limit: a target built on what you followed would otherwise ratchet up month after month. Like with
  // like: the earlier month's sessions at today's level, not its typical day, which after a low month is a rest day.
  if (own > 0) {
    const earlier = observed(priorLoad.slice(-2 * c.windowDays, -c.windowDays));
    const earlierSessions = earlier.filter((v) => v >= c.trainingDayShare * own).sort((a, b) => a - b);
    if (earlier.length >= c.estimateBelowDays && earlierSessions.length >= c.minEarlierSessions) {
      own = Math.min(own, (1 + c.maxGrowth) * percentile(earlierSessions, 50));
    }
  }
  // At least the starter session (version 48), after the limit, so the limit never takes the target under it.
  const starter = own < c.starterSession;
  const ref = starter ? c.starterSession : own;
  if (!(ref > 0)) return null;

  // Centred on your own recent Recoveries, so your usual day asks for your usual session.
  const recent = priorRecovery.slice(-c.windowDays);
  const centre =
    recent.length >= c.minRecoveriesToCentre ? recent.reduce((a, r) => a + recoveryLogMultiplier(r), 0) / recent.length : 0;
  const mid = ref * Math.exp(recoveryLogMultiplier(recovery) - centre);
  let lo = mid / c.width;
  let hi = mid * c.width;

  const restBelow = c.trainingDayShare * ref;
  const breakDays = breakLength(priorLoad.slice(-c.windowDays), restBelow);
  const lastDays = priorLoad.slice(-breakDays);
  // On the starter there are no sessions of your own to be back from.
  const onBreak = !starter && lastDays.length === breakDays && lastDays.every((v) => v == null || v < restBelow);
  let acwrRule: StrainTarget["acwrRule"] = null;
  if (acwr != null && acwr > c.acwrCapAbove) acwrRule = "capped";
  else if (onBreak) acwrRule = "returning";
  if (acwrRule) {
    // No more than your typical session; the width is kept.
    hi = Math.min(hi, ref);
    lo = Math.min(lo, hi / (c.width * c.width));
  }

  // Version 67: rest means rest. A session is well above a light user's average day, so even 0.35 of one asked them for more
  // than usual on a red day; and the target never looked at the illness signal next to it. The average is of Day Strain, so
  // it moves smoothly with how often you train and barely binds for someone who trains most days.
  // Full on red, fading out up to a normal Recovery, so nothing jumps at the red edge.
  let easy: StrainTarget["easy"];
  const averageDay = toLoad(window.reduce((a, v) => a + toStrain(v), 0) / window.length);
  const cap = Math.max(toLoad(c.min), Math.min(averageDay, ...(unwell ? [restBelow, toLoad(c.illMaxStrain)] : [])));
  const share = (x: number, [full, none]: readonly [number, number]) => Math.min(1, Math.max(0, (none - x) / (none - full)));
  const hold = unwell ? 1 : share(recovery, c.restFades) * share(own / c.starterSession, c.lightFades);
  const held = hold > 0 && cap < hi;
  if (held) {
    hi *= (cap / hi) ** hold;
    lo = Math.min(lo, hi / (c.width * c.width));
    if (!unwell && band(recovery) === "red") easy = "red";
  }
  if (unwell) easy = "illness";

  // To 0–21, then shift (never squeeze) the range into the display bounds. A held range keeps its low
  // end under them, on both sides of the red edge: lifting it from Recovery 34 up made a small jump there (version 74).
  let low = toStrain(lo);
  let high = toStrain(hi);
  if (low < c.min && !held && !easy) [low, high] = [c.min, Math.min(c.max, high + (c.min - low))];
  if (high > c.max) [low, high] = [Math.max(c.min, low - (high - c.max)), c.max];

  return {
    low,
    high,
    base: toStrain(ref),
    band: band(recovery),
    coldStart: window.length < c.estimateBelowDays,
    acwrRule,
    starter,
    ...(easy && { easy }),
    ...(held && !unwell && { hold }),
  };
}
