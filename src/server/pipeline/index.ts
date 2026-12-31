// The two-stage recompute (KTD6). Stage 1 (stage1.ts) reads the heavy per-sample tables for the days
// whose inputs changed and caches per-day results; stage 2 (stage2.ts, scorers in scores.ts) folds
// every day, oldest first, over daily rows and those cached results. Every value for day D depends
// only on D and earlier days, except where a feature is defined over the evening that follows (Energy
// Bank stops at tonight's bedtime, Stress leaves out tonight's sleep), so adding a later night never
// changes an earlier day's scores.
//
// Determinism: the same database gives byte-identical daily_scores, and writes only touch rows whose
// JSON differs, so an unchanged recompute writes nothing.
import { eq } from "drizzle-orm";
import { type Db, getDb, row, sql } from "../db";
import { dailyScores, intradaySeries, reports } from "../db/schema";
import { getProfile, zoneOf } from "../profile";
import { load } from "./data";
import { stage1 } from "./stage1";
import { stage2 } from "./stage2";
import { type PipelineOptions, SCORING_VERSION } from "./types";

export * from "./types";

/** What the last run did, for tests and logs. */
export const lastRun = { stage1Days: [] as string[], ms: 0, stage1Ms: 0, stage2Ms: 0 };

/** The worker's hook: recompute when a source changed something, a day is dirty, or the version moved. */
export async function recomputeIfNeeded(userId: number, changed: boolean): Promise<void> {
  const db = getDb();
  if (!changed && !(await needsRecompute(db, userId))) return;
  // Scores need age and sex: before onboarding, sync keeps importing and scoring waits.
  if (!(await getProfile(db, userId))) return;
  await claimDirty(db, userId); // before the profile is read: a change saved later keeps its marks for the next run
  const profile = (await getProfile(db, userId))!;
  await recompute(db, { userId, timeZone: zoneOf(profile), profile, dataFrom: profile.dataFrom ?? null }, { claimed: true });
  console.info(`[pipeline] user ${userId} recomputed in ${lastRun.ms} ms (stage 1: ${lastRun.stage1Days.length} days)`);
}

/** A dirty day, a row from another scoring version, or a newest daily row not yet scored. One round trip. */
export async function needsRecompute(db: Db, userId: number): Promise<boolean> {
  const r = await row<{ v: boolean }>(
    db,
    sql`select exists (select 1 from intraday_dirty where user_id = ${userId})
      or exists (select 1 from daily_scores where user_id = ${userId} and scoring_version <> ${SCORING_VERSION})
      or exists (
        select 1 from (select max(day) d from daily_metrics where user_id = ${userId}) m
        where m.d is not null and not exists (select 1 from daily_scores s where s.user_id = ${userId} and s.day = m.d)
      ) as v`,
  );
  return !!r?.v;
}

/**
 * Takes the dirty marks into the run: a marked day's row gets scoring version 0 (also when it has no row yet), which
 * stage 1 reads as "redo". Marks made while the run is going stay for the next one, and a crash loses none, since a row
 * at version 0 makes `needsRecompute` true.
 */
export async function claimDirty(db: Db, userId: number): Promise<void> {
  await db.execute(sql`with taken as (delete from intraday_dirty where user_id = ${userId} returning user_id, day)
    insert into daily_scores (user_id, day, scoring_version) select user_id, day, 0 from taken
    on conflict (user_id, day) do update set scoring_version = 0`);
}

/**
 * Runs both stages for one user. The worker never overlaps runs for a user. `claimed`: the caller took the dirty marks
 * before reading the profile in `opts`; taking them again here would lose a change saved in between.
 */
export async function recompute(db: Db, opts: PipelineOptions, { claimed = false } = {}) {
  const t0 = performance.now();
  if (!claimed) await claimDirty(db, opts.userId);
  const data = await load(db, opts);
  if (!data) {
    // Nothing counts ("Count my data from" a day with no data yet): no scores or reports from before it either.
    await db.transaction(async (tx) => {
      for (const t of [dailyScores, intradaySeries, reports]) await tx.delete(t).where(eq(t.userId, opts.userId));
    });
    Object.assign(lastRun, { stage1Days: [], ms: Math.round(performance.now() - t0), stage1Ms: 0, stage2Ms: 0 });
    return lastRun;
  }
  const t1 = performance.now();
  lastRun.stage1Days = await stage1(db, data, opts);
  const t2 = performance.now();
  await stage2(db, data, opts);
  const t3 = performance.now();
  Object.assign(lastRun, { stage1Ms: Math.round(t2 - t1), stage2Ms: Math.round(t3 - t2), ms: Math.round(t3 - t0) });
  return lastRun;
}
