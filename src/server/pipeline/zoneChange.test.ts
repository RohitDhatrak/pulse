// A time zone change applies from today on: history keeps its days and its scores (audit issue 9).
import { beforeAll, describe, expect, it } from "vitest";
import { type Db, rows, sql } from "../db";
import { getProfile, saveProfile, zoneOf } from "../profile";
import { mapExercises, mapSleep } from "../sources/google/map";
import { copyDb, NOW, PROFILE, seeded, TZ, USER } from "../testing";
import { localDay, localMidnight } from "../time";
import { lastRun, recompute } from ".";

const NY = "America/New_York";
const input = { birthDate: PROFILE.birthDate, sex: PROFILE.sex, maxHr: PROFILE.maxHr, heightCm: PROFILE.heightCm, timeZone: TZ };
const run = async (db: Db) => {
  const p = (await getProfile(db, USER))!;
  await recompute(db, { userId: USER, timeZone: zoneOf(p), profile: p });
  return lastRun.stage1Days;
};
const scores = (db: Db, before = "9999-12-31") => rows<Record<string, unknown>>(db, sql`select * from daily_scores where day < ${before} order by day`);
const series = (db: Db, before: string) => rows(db, sql`select * from intraday_series where day < ${before} order by day, kind`);

describe("time zone change", () => {
  let base: Db;
  beforeAll(async () => {
    base = await seeded();
    await saveProfile(base, USER, input, NOW);
    await run(base);
  });

  it("India to New York: every earlier day's scores and series are unchanged, and only the last days are rescored", async () => {
    const db = await copyDb(base);
    const was = [await scores(db, "2026-10-02"), await series(db, "2026-10-02")];
    expect(was[0].length).toBeGreaterThan(150);
    await saveProfile(db, USER, { ...input, timeZone: NY }, NOW);
    expect((await run(db)).sort()).toEqual(["2026-10-01", "2026-10-02"]);
    expect([await scores(db, "2026-10-02"), await series(db, "2026-10-02")]).toEqual(was);
    // And back a week later, with nothing new synced: still the same history.
    await saveProfile(db, USER, input, NOW + 7 * 86_400);
    await run(db);
    expect([await scores(db, "2026-10-02"), await series(db, "2026-10-02")]).toEqual(was);
  }, 60_000);

  it("no heart-rate sample is lost or counted twice around the change", async () => {
    const db = await copyDb(base);
    const total = async () => (await rows<{ n: number }>(db, sql`select sum((strain->>'hrCount')::int)::int n from daily_scores`))[0].n;
    const was = await total();
    await saveProfile(db, USER, { ...input, timeZone: NY }, NOW);
    await run(db);
    expect(await total()).toBe(was);
  }, 60_000);

  it("correcting all history equals an account that always had that zone", async () => {
    const [moved, always] = [await copyDb(base), await copyDb(base)];
    // One moved first and then corrected it; the other never knew India.
    await saveProfile(moved, USER, { ...input, timeZone: NY }, NOW);
    await run(moved);
    await saveProfile(moved, USER, { ...input, timeZone: NY, zoneFrom: "all" }, NOW);
    await run(moved);
    await always.execute(sql`delete from daily_scores`);
    await always.execute(sql`delete from intraday_series`);
    await always.execute(sql`delete from profile`);
    await saveProfile(always, USER, { ...input, timeZone: NY }, NOW);
    await always.execute(sql`update exercises set day = (to_timestamp(start_ts) at time zone ${NY})::date`);
    await always.execute(sql`update sleep_sessions set day = (to_timestamp(end_ts) at time zone ${NY})::date`);
    await run(always);
    const days = await scores(always);
    expect((await scores(moved)).slice(-days.length)).toEqual(days);
  }, 90_000);

  it("a planned wake stays put after a move, whichever clock the profile is on that morning", async () => {
    const db = await copyDb(base);
    const wake = async () => (await rows<{ w: number }>(db, sql`select (sleep_planner->>'wakeMin')::float w from daily_scores order by day desc limit 1`))[0].w;
    const was = await wake();
    // Google sends each sleep's own offset.
    await db.execute(sql`update sleep_sessions set utc_offset_s = 19800`);
    await saveProfile(db, USER, { ...input, timeZone: NY }, NOW);
    await run(db);
    expect(Math.abs((await wake()) - was)).toBeLessThanOrEqual(2);
  }, 60_000);

  it("a sleep is dated by the clock the person woke by, as Google dates its HRV; a workout by the profile's days, as heart rate is", () => {
    // Woke at 07:00 in Kolkata on Oct 2 with the profile still on New York, where it was 21:30 on Oct 1.
    const interval = { startTime: "2026-10-01T17:30:00Z", startUtcOffset: "19800s", endTime: "2026-10-02T01:30:00Z", endUtcOffset: "19800s" };
    expect(mapSleep([{ name: "a", sleep: { interval } }], NY).sessions[0]).toMatchObject({ day: "2026-10-02", utcOffsetS: 19800 });
    expect(mapSleep([{ name: "a", sleep: { interval: { ...interval, endUtcOffset: undefined } } }], NY).sessions[0]).toMatchObject({ day: "2026-10-01", utcOffsetS: null });
    expect(mapExercises([{ name: "b", exercise: { interval } }], NY)[0]).toMatchObject({ day: "2026-10-01", utcOffsetS: 19800 });
    expect(localDay(localMidnight("2026-10-02", TZ), TZ)).toBe("2026-10-02");
  });
});
