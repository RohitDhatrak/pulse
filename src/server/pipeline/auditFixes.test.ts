// Versions 65–73 through the pipeline on the demo database: walking in Strain, zones without Google's resting HR, the
// Strain Target on a day that calls for rest, provisional Stress, and the Energy Bank's steps.
import { beforeAll, describe, expect, it } from "vitest";
import { type Db, rows, sql } from "../db";
import { getMetricDetail } from "../queries/metric";
import { getStrain } from "../queries/strain";
import { readSamples } from "../samples";
import { copyDb, ctxFor, dayAt, OPTS, seeded, TZ, USER } from "../testing";
import { SCENARIO } from "../sources/seed/scenario";
import { addDays, localMidnight } from "../time";
import { type EnergyBankRow, recompute, type Stage1Day, type StrainTargetRow, type StressRow } from ".";

const D = 150;
type Row = { day: string; strain: Stage1Day; strain_target: StrainTargetRow; stress: StressRow; energy_bank: EnergyBankRow; training_load: { load: number } };
const scores = async (db: Db) =>
  new Map((await rows<Row>(db, sql`select day, strain, strain_target, stress, energy_bank, training_load from daily_scores where user_id = ${USER} order by day`)).map((r) => [r.day, r]));
/** A copy of the demo with one change, recomputed. */
async function changed(edit: (db: Db) => Promise<unknown>) {
  const db = await copyDb(base);
  await edit(db);
  await recompute(db, OPTS);
  return { db, s: await scores(db) };
}
let base: Db, before: Map<string, Row>;
beforeAll(async () => {
  base = await seeded();
  before = await scores(base);
});

describe("Strain counts brisk walking below zone 1 (65)", () => {
  it("a day's steps change its Strain only through walking minutes, and never its zones", async () => {
    const { s } = await changed(async (db) => {
      await db.execute(sql`update steps_days set values = array(select 0 from unnest(values)) where user_id = ${USER}`);
      await db.execute(sql`insert into intraday_dirty (user_id, day) select user_id, day from daily_scores on conflict do nothing`);
    });
    let less = 0;
    for (const [day, r] of before) {
      const a = s.get(day)!.strain;
      expect(a.zoneSeconds, day).toEqual(r.strain.zoneSeconds);
      if (r.strain.trimp == null) continue;
      expect(a.trimp!, day).toBeLessThanOrEqual(r.strain.trimp);
      expect(a.trimp!, day).toBeCloseTo(r.strain.zoneSeconds.reduce((x, sec, z) => x + (sec / 60) * (z + 1), 0), 0);
      if (a.trimp! < r.strain.trimp) less++;
    }
    expect(less).toBeGreaterThan(0);
  });
});

describe("zones without Google's resting HR (66)", () => {
  const without = (from: number, to: number) =>
    changed((db) => db.execute(sql`update daily_metrics set rhr_bpm = null where user_id = ${USER} and day between ${dayAt(from)} and ${dayAt(to)}`));

  it("one missing day takes the last value, and no earlier day changes", async () => {
    const { s } = await without(D, D);
    expect(s.get(dayAt(D))!.strain).toMatchObject({ restingHrSource: "carried", restingHr: before.get(dayAt(D - 1))!.strain.restingHr });
    for (const [day, r] of before) if (day < dayAt(D)) expect(s.get(day), day).toEqual(r);
  });

  it("a gap past 30 days, and an account that never had one, use the sleep estimate moved to Google's level", async () => {
    const { s } = await without(100, 140);
    expect(s.get(dayAt(129))!.strain.restingHrSource).toBe("carried"); // 30 days after day 99
    expect(s.get(dayAt(130))!.strain.restingHrSource).not.toBe("carried");
    expect(s.get(dayAt(141))!.strain.restingHrSource).toBe("daily");
    const never = await without(0, 179);
    const all = [...never.s.values()].filter((r) => r.strain.hrCount > 0);
    expect(all.some((r) => r.strain.restingHrSource === "carried")).toBe(false);
    expect(all.some((r) => r.strain.restingHrSource === "session")).toBe(true);
  });

  it("a value that arrives late rescores the days that had borrowed an older one", async () => {
    const { db } = await without(D, D + 1);
    await db.execute(sql`update daily_metrics set rhr_bpm = 77 where user_id = ${USER} and day = ${dayAt(D)}`);
    await recompute(db, OPTS);
    expect((await scores(db)).get(dayAt(D + 1))!.strain).toMatchObject({ restingHr: 77, restingHrSource: "carried" });
  });
});

describe("Strain Target on a day with an illness signal (67)", () => {
  it("logged illness: a rest day's range, and the Strain page says why", async () => {
    const day = [...before.keys()].find((d) => d > dayAt(D) && before.get(d)!.strain_target.reason === null)!;
    const { db, s } = await changed((db) =>
      db.execute(sql`insert into journal_entries (user_id, day, tag, value) values (${USER}, ${addDays(day, -1)}, 'illness', 1) on conflict (user_id, day, tag) do update set value = 1`),
    );
    const [was, now] = [before.get(day)!.strain_target, s.get(day)!.strain_target];
    if (was.reason !== null || now.reason !== null) throw new Error("no target");
    expect(was.easy).toBeUndefined();
    expect(now.easy).toBe("illness");
    expect(now.high).toBeLessThan(was.low);
    const vm = await getStrain(day, ctxFor(db, localMidnight(day, TZ) + 14 * 3600));
    expect(vm.target.value).toMatchObject({ easy: "illness" });
    expect(vm.coach).toContain("Rest today");
  });

  it("counts from the first scored week, before the illness baselines are ready (74)", async () => {
    const day = [...before.keys()].find((d) => before.get(d)!.strain_target.reason === null)!;
    expect(day < dayAt(14)).toBe(true);
    const { s } = await changed((db) =>
      db.execute(sql`insert into journal_entries (user_id, day, tag, value) values (${USER}, ${addDays(day, -1)}, 'illness', 1) on conflict (user_id, day, tag) do update set value = 1`),
    );
    expect(s.get(day)!.strain_target).toMatchObject({ easy: "illness" });
  });
});

it("Stress is provisional for its first 28 counted days (69)", () => {
  const flags = [...before.values()].filter((r) => r.stress.average != null).map((r) => r.stress.provisional);
  expect(flags.slice(0, 28).every(Boolean)).toBe(true);
  expect(flags.lastIndexOf(true)).toBeLessThan(45);
  expect(flags.at(-1)).toBe(false);
});

it("the Energy Bank charges the day's total steps, not the minutes' higher sum (70)", async () => {
  const day = dayAt(D);
  const lo = localMidnight(day, TZ);
  const sum = (await readSamples(base, "steps", USER, lo, lo + 86_400)).reduce((a, x) => a + x.v, 0);
  const bank = async (total: number) => (await changed((db) => db.execute(sql`update daily_metrics set steps = ${Math.round(total)} where user_id = ${USER} and day = ${day}`))).s.get(day)!.energy_bank.value!;
  const [even, over] = [await bank(sum), await bank(sum / 1.2)];
  expect(over).toBeGreaterThan(even);
  expect(over - even).toBeLessThan((sum - sum / 1.2) * 0.0015 + 0.1);
});

it("Active Zone Minutes shows Pulse's zones, not Google's whole-day \"light\" zone", async () => {
  const day = dayAt(D);
  const vm = await getMetricDetail("azm", day, ctxFor(base));
  const s = vm.sections.find((x) => x.kind === "intensity");
  if (s?.kind !== "intensity") throw new Error("no intensity");
  const z = before.get(day)!.strain.zoneSeconds;
  expect(s.rows.map((r) => r.metric.value)).toEqual([(z[0] + z[1] + z[2]) / 60, (z[3] + z[4]) / 60]);
  expect(s.rows[0].label).toBe("Heart rate zones 1-3");
});

describe("no minute steps and no daily total either (71)", () => {
  it("a full day has no Stress, and its bank says so", async () => {
    const day = dayAt(D);
    const { s } = await changed(async (db) => {
      await db.execute(sql`update steps_days set values = array(select 0 from unnest(values)) where user_id = ${USER}`);
      await db.execute(sql`update daily_metrics set steps = null where user_id = ${USER}`);
      await db.execute(sql`insert into intraday_dirty (user_id, day) select user_id, day from daily_scores on conflict do nothing`);
    });
    expect(s.get(day)!.stress).toMatchObject({ stepsMissing: true, average: null, highMin: 0 });
    expect(s.get(day)!.energy_bank).toMatchObject({ stepsMissing: true });
  });

  it("a night whose sleep hasn't synced yet is not mistaken for one", async () => {
    // 05:00 today: heart rate all night, no step yet and no sleep session.
    const early = await scores(await seeded([Date.parse("2026-10-02T05:00:00+05:30") / 1000]));
    expect([...early.values()].filter((r) => r.stress?.stepsMissing).map((r) => r.day)).toEqual([dayAt(SCENARIO.stepsGap.day)]); // the demo's own
  });
});

describe("the forecast's range and the usual wake range (72, 73)", () => {
  it("every forecast has a band that holds about 8 of 10 next mornings, and a plan's wake range holds its typical time", async () => {
    type R = { day: string; v: number | null; f: { low: number; high: number } | null; p: { wakeMin: number | null; wakeRange?: { low: number; high: number } | null } | null };
    const days = await rows<R>(base, sql`select day, (recovery->>'value')::float8 v, recovery->'forecast' f, sleep_planner p from daily_scores where user_id = ${USER} order by day`);
    const pairs = days.slice(0, -1).flatMap((d, i) => (d.f && days[i + 1].v != null ? [d.f.low <= days[i + 1].v! && days[i + 1].v! <= d.f.high] : []));
    expect(pairs.length).toBeGreaterThan(100);
    const share = pairs.filter(Boolean).length / pairs.length;
    expect(share).toBeGreaterThan(0.75);
    expect(share).toBeLessThan(0.9);
    const ranges = days.flatMap((d) => (d.p?.wakeRange ? [d.p] : []));
    expect(ranges.length).toBeGreaterThan(100);
    for (const p of ranges) {
      expect(p.wakeRange!.low).toBeLessThanOrEqual(p.wakeMin!);
      expect(p.wakeRange!.high).toBeGreaterThanOrEqual(p.wakeMin!);
    }
  });
});
