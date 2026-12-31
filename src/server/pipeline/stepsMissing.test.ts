// Version 64: a day whose per-minute steps fall short of its daily total has no Stress, stays out of the stress baseline,
// and its Energy Bank says what it leaves out. Then what the screens show for it.
import { beforeAll, describe, expect, it } from "vitest";
import { type Db, rows, sql } from "../db";
import { getStress, getHealthHub } from "../queries/health";
import { getHome } from "../queries/home";
import { getMetricDetail } from "../queries/metric";
import { getStrain } from "../queries/strain";
import { readSamples, writeSamples } from "../samples";
import { SCENARIO } from "../sources/seed/scenario";
import { copyDb, ctxFor, dayAt, dump, OPTS, seeded, TZ, USER } from "../testing";
import { addDays, localMidnight } from "../time";
import { type EnergyBankRow, recompute, type StressRow } from ".";

const GAP = 172; // the Friday before today's (179), so it is in today's "typical"
const TODAY = 179;

type Scores = { day: string; stress: StressRow; energy_bank: EnergyBankRow; effort: number | null; rest: string };
const scores = async (db: Db) =>
  new Map(
    (
      await rows<Scores>(
        db,
        sql`select day, stress, energy_bank, (strain->>'effort')::float8 effort, jsonb_build_array(recovery, sleep, healthspan)::text rest
            from daily_scores where user_id = ${USER} order by day`,
      )
    ).map((r) => [r.day, r]),
  );

/** Removes a local day's minute steps from storage, as when Google has none, and returns them. */
async function dropSteps(db: Db, day: string) {
  const lo = localMidnight(day, TZ);
  const hi = localMidnight(addDays(day, 1), TZ);
  const from = Math.floor(lo / 86_400) * 86_400;
  const all = await readSamples(db, "steps", USER, from, from + 2 * 86_400);
  await db.execute(sql`delete from steps_days where user_id = ${USER} and bucket in (${from / 86_400}, ${from / 86_400 + 1})`);
  await writeSamples(db, "steps", USER, all.filter((s) => s.ts < lo || s.ts >= hi));
  await db.execute(sql`insert into intraday_dirty (user_id, day) values (${USER}, ${day}) on conflict do nothing`);
  return all.filter((s) => s.ts >= lo && s.ts < hi);
}

let full: Db, gap: Db;
let before: Map<string, Scores>, after: Map<string, Scores>;
let dropped: { ts: number; v: number }[];
beforeAll(async () => {
  full = await seeded();
  gap = await copyDb(full);
  before = await scores(full);
  dropped = await dropSteps(gap, dayAt(GAP));
  await recompute(gap, OPTS);
  after = await scores(gap);
});

describe("a day without its minute steps", () => {
  it("has no Stress, and only that day is flagged", async () => {
    expect(after.get(dayAt(GAP))!.stress).toMatchObject({ stepsMissing: true, average: null, highMin: 0, mediumMin: 0, lowMin: 0, latest: null, longestHigh: null });
    const [s] = await rows<{ data: (number | null)[] }>(gap, sql`select data from intraday_series where user_id = ${USER} and day = ${dayAt(GAP)} and kind = 'stress'`);
    expect(s.data.every((v) => v === null)).toBe(true);
    expect([...after.values()].filter((r) => r.stress.stepsMissing).map((r) => r.day)).toEqual([dayAt(SCENARIO.stepsGap.day), dayAt(GAP)]);
    // The demo's own such day (audit issue 106).
    expect([...before.values()].filter((r) => r.stress.stepsMissing).map((r) => r.day)).toEqual([dayAt(SCENARIO.stepsGap.day)]);
  });

  it("stays out of the stress baseline and changes no earlier day or other score", () => {
    const shift = Math.abs(after.get(dayAt(GAP + 1))!.stress.referenceHr! - before.get(dayAt(GAP + 1))!.stress.referenceHr!);
    expect(shift).toBeLessThan(1);
    for (const [day, r] of before) {
      expect(after.get(day)!.rest, day).toBe(r.rest);
      if (day < dayAt(GAP)) expect(after.get(day)!.stress, day).toEqual(r.stress);
      // Its Strain only loses the walking below zone 1 (version 65), which nothing else can show.
      if (day !== dayAt(GAP)) expect(after.get(day)!.effort, day).toBe(r.effort);
      else expect(after.get(day)!.effort!).toBeLessThanOrEqual(r.effort!);
    }
  });

  it("keeps its Energy Bank, flagged, without a stress or calm part", () => {
    const eb = after.get(dayAt(GAP))!.energy_bank;
    if (eb.value === null) throw new Error("no bank");
    expect(eb.stepsMissing).toBe(true);
    expect(eb.topDrains.some((d) => d.kind === "stress")).toBe(false);
    const was = before.get(dayAt(GAP))!.energy_bank;
    expect(was).not.toHaveProperty("stepsMissing");
    // The missing steps still cost energy, from the daily total: without them this day would end well above.
    expect(Math.abs(eb.value - was.value!)).toBeLessThan(6);
  });

  it("scores exactly as before once the steps arrive", async () => {
    const db = await copyDb(gap);
    await writeSamples(db, "steps", USER, dropped);
    await db.execute(sql`insert into intraday_dirty (user_id, day) values (${USER}, ${dayAt(GAP)}) on conflict do nothing`);
    await recompute(db, OPTS);
    expect(await dump(db, "daily_scores", "day")).toBe(await dump(full, "daily_scores", "day"));
  });
});

it("a bank that runs past midnight into such a day is flagged too, and one that ends before it isn't", async () => {
  const [a, b] = [dayAt(170), dayAt(171)];
  const bankOf = async (bedtime: number) => {
    const db = await copyDb(full);
    await dropSteps(db, b);
    await db.execute(sql`update sleep_sessions set start_ts = ${localMidnight(b, TZ) + bedtime * 60} where user_id = ${USER} and day = ${b} and is_main`);
    await recompute(db, OPTS);
    const r = (await scores(db)).get(a)!;
    expect(r.stress.stepsMissing).toBeUndefined();
    return r.energy_bank;
  };
  expect(await bankOf(40)).toMatchObject({ stepsMissing: true });
  expect(await bankOf(-30)).not.toHaveProperty("stepsMissing");
});

describe("what the screens show", () => {
  it("Home gives the reason, keeps the bank with its note, and leaves high stress out of the review", async () => {
    const vm = await getHome(dayAt(GAP), ctxFor(gap));
    expect(vm.stress).toMatchObject({ value: null, reason: "steps_missing" });
    expect(vm.energyBank.value!.stepsMissing).toBe(true);
    expect(vm.outlook!.body).not.toContain("high stress");
    expect((await getHome(dayAt(GAP), ctxFor(full))).energyBank.value!.stepsMissing).toBe(false);
  });

  it("the Stress page gives the reason everywhere and gaps the trend", async () => {
    const vm = await getStress(dayAt(GAP), ctxFor(gap));
    for (const m of [vm.gauge, vm.chart, vm.levels]) expect(m).toMatchObject({ value: null, reason: "steps_missing" });
    expect(vm.insight).toBeNull();
    expect(vm.trend.points.find((p) => p.day === dayAt(GAP))?.value ?? null).toBeNull();
  });

  it("\"typical\" leaves the day out", async () => {
    const typical = async (db: Db) => (await getStress(dayAt(TODAY), ctxFor(db))).levels.value!.typical!;
    const [a, b] = [await typical(gap), await typical(full)];
    // Three Fridays instead of four: still whole days' worth of minutes, not diluted by an empty one.
    expect((a.lowMin + a.mediumMin + a.highMin) / (b.lowMin + b.mediumMin + b.highMin)).toBeGreaterThan(0.85);
  });

  it("the Health hub gives the reason when it is today", async () => {
    const db = await copyDb(full);
    await dropSteps(db, dayAt(TODAY));
    await recompute(db, OPTS);
    expect((await getHealthHub(ctxFor(db))).stress).toMatchObject({ value: null, reason: "steps_missing" });
  });
});

it("a day lived on another clock than the profile's is not judged by Google's daily total (version 74)", async () => {
  const db = await copyDb(full);
  const day = dayAt(GAP);
  // Google's day holds 3,000 more steps than this one; the night says the person woke in New York.
  await db.execute(sql`update daily_metrics set steps = steps * 2 + 3000 where user_id = ${USER} and day = ${day}`);
  await recompute(db, OPTS);
  expect((await scores(db)).get(day)!.stress.stepsMissing).toBe(true);
  await db.execute(sql`update sleep_sessions set utc_offset_s = ${-4 * 3600} where user_id = ${USER} and day = ${day} and is_main`);
  await recompute(db, OPTS);
  expect((await scores(db)).get(day)!.stress.stepsMissing).toBeUndefined();
});

it("Strain says brisk walking may be missing, and the hours of the day are not invented from the total", async () => {
  expect((await getStrain(dayAt(GAP), ctxFor(gap))).stepsMissing).toBe(true);
  expect((await getStrain(dayAt(GAP), ctxFor(full))).stepsMissing).toBe(false);
  const hourly = (await getMetricDetail("steps", dayAt(SCENARIO.stepsGap.day), ctxFor(full)))!.sections.find((s) => s.kind === "hourly");
  expect(hourly).toMatchObject({ hours: { value: null, reason: "steps_missing" }, still: null });
});
