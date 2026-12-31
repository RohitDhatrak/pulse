// Stage 1: per-sample work for the days whose inputs changed. Reads heart rate and steps (hr_days, steps_days) and
// caches each day's strain, activities, session resting HR and per-minute series.
import { eq, sql } from "drizzle-orm";
import type { Db } from "../db";
import { dailyScores } from "../db/schema";
import { readHr, readSamples } from "../samples";
import { addDays, localMidnight, zoneOn } from "../time";
import { hrRecovery } from "@/core/scoring/hrRecovery";
import { dailyRestingHr, restingFallbackConfig, sessionRestingHR } from "@/core/scoring/restingHr";
import { nightSummary } from "@/core/scoring/sleep";
import { defaultRestingHR, strain, strainDetail } from "@/core/scoring/strain";
import type { BaselineState, HrSample } from "@/core/scoring/types";
import { timeInZone, zones as hrZones } from "@/core/scoring/zones";
import { minuteLoad } from "@/core/algorithms/energyBank";
import { minuteMeanHr, stress } from "@/core/algorithms/stress";
import { BATCH_DAYS, type Data, type Exercise, r1, round, type Session, sha, touching, upsertSeries } from "./data";
import { type PipelineOptions, SCORING_VERSION, type Stage1Activity, type Stage1Day } from "./types";

/** A baseline whose centre is set, so stress() scores every still minute; only the still mask is kept. */
const MASK_BASELINE: BaselineState = { baseline: 0, spread: 1, nValid: 1, nightsSinceUpdate: 0, status: "calibrating" };

/** Google's last daily resting HR in the days before `day` (version 66), or null. Earlier days only. */
function carriedRhr(data: Data, day: string): number | null {
  for (let k = 1; k <= restingFallbackConfig.carryDays; k++) {
    const v = data.metrics.get(addDays(day, -k))?.rhrBpm;
    if (v != null) return v;
  }
  return null;
}

function stage1Key(data: Data, day: string, opts: PipelineOptions) {
  const zone = zoneOn(opts.timeZone, day);
  const lo = data.dayStart(day);
  const hi = data.dayStart(addDays(day, 1));
  const main = data.mainOf.get(day);
  return sha(
    JSON.stringify([
      SCORING_VERSION,
      zone, // the day's bounds come from it
      opts.profile.maxHr,
      data.metrics.get(day)?.rhrBpm ?? { carried: carriedRhr(data, day) },
      main ? [main.id, main.startTs, main.endTs] : null,
      touching(data.sessions, lo, hi).map((s) => [s.id, s.startTs, s.endTs, s.isMain]),
      touching(data.exercises, lo, hi + 330).map((e) => [e.id, e.startTs, e.endTs, e.type, e.day]),
      // A day that a zone change shortened or stretched.
      ...(lo !== localMidnight(day, zone) || hi !== localMidnight(addDays(day, 1), zone) ? [lo, hi] : []),
    ]),
  );
}

/** Heart rate read past a workout's end, for its heart rate recovery. */
const WORKOUT_TAIL_S = 330;

export async function stage1(db: Db, data: Data, opts: PipelineOptions): Promise<string[]> {
  const { userId } = opts;
  const ds = dailyScores;
  const storedRows = await db.select({ day: ds.day, v: ds.scoringVersion, key: sql<string | null>`${ds.strain}->>'key'` }).from(ds).where(eq(ds.userId, userId));
  // A row written under another scoring version is stale whatever its key says.
  const stored = new Map(storedRows.map((r) => [r.day, r.key && r.v === SCORING_VERSION ? r.key : null]));
  const dirty = new Set(storedRows.filter((r) => r.v === 0).map((r) => r.day)); // claimDirty's marks
  // A night that starts before midnight reads the previous day's HR for its resting HR, and a workout that crosses
  // midnight reads the next day's HR and steps for its own Strain.
  for (const d of [...dirty]) {
    if (data.exercisesByDay.get(addDays(d, -1))?.some((e) => e.endTs + WORKOUT_TAIL_S > data.dayStart(d))) dirty.add(addDays(d, -1));
    const main = data.mainOf.get(addDays(d, 1));
    if (main && main.startTs < data.dayStart(addDays(d, 1))) dirty.add(addDays(d, 1));
  }
  const keys = new Map(data.days.map((d) => [d, stage1Key(data, d, opts)]));
  const todo = data.days.filter((d) => dirty.has(d) || stored.get(d) !== keys.get(d));

  // Written in batches as it goes: holding every day's three per-minute series until one final write made
  // memory grow with history (3 years of a full recompute overflowed a 96 MB heap). Each day's key is its own,
  // so a crash between batches just recomputes the days not yet written. Each batch reads its HR and steps in one
  // query each and writes in one statement per table.
  for (let i = 0; i < todo.length; i += BATCH_DAYS) {
    const batch = todo.slice(i, i + BATCH_DAYS).map((day) => {
      const start = data.dayStart(day);
      const end = data.dayStart(addDays(day, 1));
      const main = data.mainOf.get(day);
      const exs = data.exercisesByDay.get(day) ?? [];
      return { day, start, end, main, exs, lo: Math.min(start, main?.startTs ?? start), hi: Math.max(end, ...exs.map((e) => e.endTs + WORKOUT_TAIL_S)) };
    });
    // ponytail: one range per batch, so scattered dirty days read the HR between them too; split on gaps if that bites.
    const lo = Math.min(...batch.map((b) => b.lo));
    const hi = Math.max(...batch.map((b) => b.hi));
    const [hrAll, stepsAll] = await Promise.all([
      readHr(db, userId, lo, hi),
      readSamples(db, "steps", userId, Math.min(...batch.map((b) => b.start)), hi),
    ]);
    const scores: (typeof dailyScores.$inferInsert)[] = [];
    const series: { day: string; kind: string; data: (number | null)[] }[] = [];
    for (const b of batch) {
      const steps = between(stepsAll, b.start, b.hi).map((s) => ({ ts: s.ts, steps: s.v }));
      const r = stage1Day(data, b.day, b.start, b.end, b.main, b.exs, between(hrAll, b.lo, b.hi), steps, keys.get(b.day)!, opts);
      // Stage 1 never stamps scoring_version (new and marked rows stay at 0): stage 2 does when it commits, so a crash
      // between the stages still shows up in needsRecompute.
      scores.push({ userId, day: b.day, scoringVersion: 0, strain: r.s1, activities: r.activities, sessionRhrBpm: r.sessionRhr });
      series.push({ day: b.day, kind: "hr", data: r.hrSeries }, { day: b.day, kind: "still_hr", data: r.still }, { day: b.day, kind: "load", data: r.load }, { day: b.day, kind: "steps", data: r.steps });
    }
    await db.transaction(async (tx) => {
      await tx
        .insert(ds)
        .values(scores)
        .onConflictDoUpdate({
          target: [ds.userId, ds.day],
          set: { strain: sql`excluded.strain`, activities: sql`excluded.activities`, sessionRhrBpm: sql`excluded.session_rhr_bpm` },
        });
      await upsertSeries(tx, userId, series);
    });
  }
  return todo;
}

/** The samples with lo <= ts < hi of a time-ordered list. */
function between<T extends { ts: number }>(xs: T[], lo: number, hi: number): T[] {
  const first = (t: number) => {
    let a = 0;
    let z = xs.length;
    while (a < z) {
      const m = (a + z) >> 1;
      if (xs[m].ts < t) a = m + 1;
      else z = m;
    }
    return a;
  };
  return xs.slice(first(lo), first(hi));
}

function stage1Day(
  data: Data,
  day: string,
  start: number,
  end: number,
  main: Session | undefined,
  exs: Exercise[],
  hr: HrSample[],
  stepRows: { ts: number; steps: number }[],
  key: string,
  opts: PipelineOptions,
) {
  const maxHr = opts.profile.maxHr;
  const dayHr = hr.filter((s) => s.ts >= start && s.ts < end);
  const sessionRhr = main ? sessionRestingHR(main.startTs, main.endTs, hr) : null;
  // Google's daily resting HR first, then its last one, then Pulse's sleep-session estimate moved to its level (version 66).
  const { value: restingHr, source: restingHrSource } = dailyRestingHr(data.metrics.get(day)?.rhrBpm ?? null, carriedRhr(data, day), sessionRhr, defaultRestingHR);
  // Five zones on heart-rate reserve from the day's resting HR, the same zones Strain counts.
  const zoneSet = hrZones(restingHr, maxHr);
  const tiz = (xs: HrSample[]) => timeInZone(xs, zoneSet).seconds;

  const means = minuteMeanHr(dayHr, start, end);
  const n = means.length;
  const steps = new Array<number>(n).fill(0);
  // `stepRows` run past the day's end with a workout that crosses midnight, for its own Strain only.
  const stepsBy = new Map(stepRows.map((s) => [Math.floor((s.ts - start) / 60), s.steps]));
  const stepsAt = (ts: number) => stepsBy.get(Math.floor((ts - start) / 60)) ?? 0;
  for (const [m, v] of stepsBy) if (m < n) steps[m] = v;
  const excluded = [...touching(data.sessions, start, end), ...touching(data.exercises, start, end)].map((x) => ({
    start: x.startTs,
    end: x.endTs,
  }));
  // Exertion and the 30 minutes after it (or after a logged workout) are not still (version 21), nor are light movement
  // bouts and their cool-down while the heart rate is still falling (version 36; blockMovement).
  const exertion = { restingHr, maxHr, workouts: exs.map((e) => ({ start: e.startTs, end: e.endTs })) };
  const probe = stress({ start, end, hr: dayHr, steps, excluded, baseline: MASK_BASELINE, exertion });
  const still = probe.minutes.map((v, m) => (v == null ? null : means[m]));
  const noon = Math.min(n, 720);
  const withHr = (from: number, to: number) => means.slice(from, to).filter((v) => v != null).length;

  const dayStrain = strainDetail(dayHr, maxHr, restingHr, undefined, undefined, null, stepsAt);
  const s1: Stage1Day = {
    key,
    hrCount: dayHr.length,
    hrMinutesAm: withHr(0, noon),
    hrMinutesPm: withHr(noon, n),
    lastHrTs: dayHr.at(-1)?.ts ?? null,
    lastStepTs: stepRows.reduce<number | null>((a, x) => (x.steps > 0 && x.ts >= start && x.ts < end && (a == null || x.ts > a) ? x.ts : a), null),
    restingHr,
    restingHrSource,
    maxHr,
    effort: dayStrain?.effort ?? null,
    trimp: dayStrain?.trimp ?? null,
    zoneLower: zoneSet.zones.map((z) => round(z.lower, 1)),
    zoneSeconds: tiz(dayHr),
    dayAggregate: probe.dayAggregate,
    stillMinutes: still.filter((v) => v != null).length,
    night: nightSummary(means, steps),
  };
  const activities: Stage1Activity[] = exs.map((e) => {
    const xs = hr.filter((s) => s.ts >= e.startTs && s.ts <= e.endTs);
    return {
      id: e.id,
      effort: strain(xs, maxHr, restingHr, undefined, undefined, null, stepsAt),
      hrCount: xs.length,
      avgHr: xs.length ? round(xs.reduce((a, s) => a + s.bpm, 0) / xs.length, 1) : null,
      maxHr: xs.length ? Math.max(...xs.map((s) => s.bpm)) : null,
      zoneSeconds: tiz(xs),
      hrr: hrRecovery(hr, e.startTs, e.endTs, maxHr),
    };
  });
  return {
    s1,
    activities,
    sessionRhr,
    hrSeries: means.map(r1),
    still,
    load: minuteLoad(means, restingHr, maxHr),
    steps,
  };
}
