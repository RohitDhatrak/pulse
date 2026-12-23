// Today is still going: its running totals are never judged against whole days, and every screen's weekly Strain agrees.
// Also the screens that contradicted each other (audit 2026-12-23, issues 10, 14, 19-21).
import { and, eq } from "drizzle-orm";
import { beforeAll, describe, expect, it } from "vitest";
import { trendProps } from "@/app/(app)/_lib/view";
import type { Db } from "../db";
import { sql } from "../db";
import { dailyMetrics } from "../db/schema";
import { copyDb, ctxFor, dayAt, seeded, USER } from "../testing";
import { type DayRow, loadDays, loadSeries, none, ok, toStrain } from "./common";
import { getHealthHub, getMonitor, getStress } from "./health";
import { getHome } from "./home";
import { getReport, getReportArchive } from "./reports";
import { coach, getStrain } from "./strain";
import { getTrends } from "./trends";

const TODAY = dayAt(179); // Friday 2026-10-02, 14:00
let db: Db;
beforeAll(async () => {
  db = await seeded();
});

describe("Strain Coach", () => {
  const minutes = (at: number, low: number) => Number(/about (\d+) minutes/.exec(coach(ok(at), { low, high: low + 1 }, undefined)!)?.[1]);

  it("works the minutes out from load, since Strain is logarithmic", () => {
    expect([minutes(0, 8.3), minutes(11, 13), minutes(13, 14.5), minutes(8.2, 8.3)]).toEqual([15, 70, 110, 5]);
  });

  it("names no number for a gap over two hours", () => {
    const s = coach(ok(4), { low: 16, high: 18 }, undefined)!;
    expect(s).toContain("no need to chase it");
    expect(s).not.toMatch(/about \d+/);
  });

  it("a finished day gets its result, without advice", () => {
    const t = { low: 8.3, high: 9.8 };
    const red = { recovery: { value: 20 } } as unknown as DayRow;
    expect(coach(ok(4), t, undefined, false)).toBe("Your target was 8.3 - 9.8. You reached 4.0, below it.");
    expect(coach(ok(9), t, red, false)).toContain("inside it");
    expect(coach(ok(12), t, undefined, false)).toContain("above it");
    expect(coach(none("no_data"), t, undefined, false)).toBeNull();
  });
});

describe("today against whole days", () => {
  it("high stress is compared with the same weekdays up to the same minute", async () => {
    const ctx = ctxFor(db);
    const now = (await getStress(TODAY, ctx)).levels.value!;
    const row = (await loadDays(ctx, TODAY, TODAY)).get(TODAY)!;
    const until = Math.floor((row.stress!.latest!.ts - Date.parse(`${TODAY}T00:00:00+05:30`) / 1000) / 60) + 1;
    const days = [172, 165, 158, 151].map(dayAt);
    let high = 0;
    for (const d of days) high += (await loadSeries(ctx, d, "stress"))!.slice(0, until).filter((v) => v !== null && v >= 2).length;
    expect(now.typical!.highMin).toBeCloseTo(high / 4, 6);
    const whole = [...(await loadDays(ctx, days[3], days[0])).values()].filter((r) => days.includes(r.day)).reduce((a, r) => a + r.stress!.lowMin + r.stress!.mediumMin + r.stress!.highMin, 0) / 4;
    expect(now.typical!.lowMin + now.typical!.mediumMin + now.typical!.highMin).toBeLessThan(whole);
    expect((await getHealthHub(ctx)).stress.value!.typicalHighMin).toBeCloseTo(now.typical!.highMin, 6);
  });

  it("running totals are marked so far today, and only today", async () => {
    const ctx = ctxFor(db);
    expect((await getStrain(TODAY, ctx)).summary.every((k) => k.soFar)).toBe(true);
    expect((await getStrain(dayAt(178), ctx)).summary.some((k) => k.soFar)).toBe(false);
    const flags = Object.fromEntries((await getHome(TODAY, ctx)).keyStats.map((k) => [k.key, !!k.soFar]));
    expect(flags).toMatchObject({ hrv: false, rhr: false, steps: true, calories: true });
    expect((await getHome(dayAt(178), ctx)).keyStats.some((k) => k.soFar)).toBe(false);
  });

  it("weekly Strain leaves today out on Strain, Trends and the report alike", async () => {
    const ctx = ctxFor(db);
    const strain = trendProps((await getStrain(TODAY, ctx)).trend);
    const week = (await getTrends("strain", ctx)).periods.find((p) => p.range === "w")!;
    expect(strain.deltas.w).toBeCloseTo(Math.round((week.average.value! - week.prior!) * 10) / 10, 6);

    const period = "2026-W40"; // Monday to Sunday; today is its Friday
    const done = [...(await loadDays(ctx, "2026-09-28", dayAt(178))).values()].map((r) => toStrain(r.s1!.effort!));
    const mean = done.reduce((a, b) => a + b, 0) / done.length;
    expect(done).toHaveLength(4);
    const r = (await getReport(period, ctx))!;
    expect(r.averages.find((k) => k.key === "strain")!.metric.value).toBeCloseTo(mean, 2);
    expect(r.dials.find((k) => k.key === "strain")!.metric.value).toBeCloseTo(mean, 2);
    expect((await getReportArchive(ctx)).weeks[0].strain).toBeCloseTo(mean, 2);
  });
});

describe("screens that contradicted each other", () => {
  it("the hub counts a vital out of range apart from one that was not checked", async () => {
    const ctx = ctxFor(db);
    const m = (await getHealthHub(ctx)).monitor.value!;
    expect([m.rated, m.flagged]).toEqual([5, 5 - m.inRange]);
    const db2 = await copyDb(db);
    await db2.execute(sql`update daily_scores set health_monitor = jsonb_set(health_monitor, '{vitals}', (
      select jsonb_agg(case when v->>'key' = 'spo2' then v || '{"status": "no_data"}' else v || '{"status": "in_range"}' end) from jsonb_array_elements(health_monitor->'vitals') v
    )) || '{"inRange": 4, "flagged": 0}' where user_id = ${USER} and day = ${TODAY}`);
    expect((await getHealthHub(ctxFor(db2))).monitor.value).toMatchObject({ inRange: 4, rated: 4, flagged: 0 });
  });

  it("a balanced load doesn't claim to match Recovery", async () => {
    const db2 = await copyDb(db);
    await db2.execute(sql`update reports set data = data || '{"trainingBalance": {"acwr": 1.0, "status": "LOAD_SWEET_SPOT"}}'::jsonb where user_id = ${USER} and period = '2026-W40'`);
    expect((await getReport("2026-W40", ctxFor(db2)))!.trainingBalance.value).toMatchObject({ word: "Balanced", line: "Your training load stayed close to your usual." });
  });

  it("without Google's resting HR, Home and the Monitor say so instead of showing Pulse's estimate", async () => {
    const db2 = await copyDb(db);
    await db2.update(dailyMetrics).set({ rhrBpm: null, nonRemHrBpm: null }).where(and(eq(dailyMetrics.userId, USER), eq(dailyMetrics.day, TODAY)));
    const ctx = ctxFor(db2);
    expect((await getHome(TODAY, ctx)).keyStats.find((k) => k.key === "rhr")!.metric).toMatchObject({ value: null, reason: "no_data" });
    const vital = (await getMonitor(TODAY, ctx)).vitals.find((v) => v.key === "restingHr")!;
    expect(vital.metric.value).toBeNull();
  });
});
