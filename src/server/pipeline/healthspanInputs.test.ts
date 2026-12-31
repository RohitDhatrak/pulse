// What the pipeline gives Pulse Age for one day (SCORING_VERSION 77): steps only when the whole day was counted, and sleep
// with its naps.
import { beforeAll, describe, expect, it } from "vitest";
import { type Db, rows, sql } from "../db";
import { seeded, USER } from "../testing";
import type { PipelineOptions, SleepRow } from "./types";
import type { Data } from "./data";
import { type Fold, scoreHealthspan } from "./scores";

type Day = Parameters<typeof scoreHealthspan>[2];
const DAYS = ["2026-09-01", "2026-09-02", "2026-09-03"];
/** The row a day adds: `hr` minutes with heart rate, none of them asleep. The last of DAYS is still in progress. */
function rowOf(day: string, hr: number, steps: number | null, creditedMin: number | null = 420) {
  const data = { days: DAYS, sessions: [], exercisesByDay: new Map() } as unknown as Data;
  const f = { hsRows: [] } as unknown as Fold;
  const d = { day, start: 0, end: 86_400, dm: { steps }, age: { years: 40 }, s1: { hrMinutesAm: hr / 2, hrMinutesPm: hr / 2, zoneSeconds: [0, 0, 0, 0, 0] } } as unknown as Day;
  scoreHealthspan(data, f, d, { sri: null, creditedMin } as unknown as SleepRow, { profile: { sex: "male", heightCm: 178 } } as unknown as PipelineOptions);
  return f.hsRows[0];
}

describe("steps count only on days counted whole", () => {
  it.each([
    ["worn all day", DAYS[0], 900, 8000, 8000],
    ["band off for most of the day: the few steps it saw are not a day's", DAYS[0], 300, 600, null],
    ["no heart rate at all: the steps came from a phone", DAYS[0], 0, 7000, 7000],
    ["no heart rate and no steps: nothing was recorded, not a day without a step", DAYS[0], 0, 0, null],
    ["today by noon", DAYS[2], 300, 3000, null],
    ["today before the band has synced", DAYS[2], 0, 3000, null],
    ["today, worn long enough", DAYS[2], 700, 6000, 6000],
  ])("%s", (_, day, hr, steps, expected) => {
    expect(rowOf(day, hr, steps).steps).toBe(expected);
  });
});

describe("sleep hours", () => {
  it("are the credited minutes, naps included; a night without data stays unknown, a night awake is 0", () => {
    expect(rowOf(DAYS[0], 900, 8000, 390 + 45).sleepHours).toBeCloseTo(7.25, 10);
    expect(rowOf(DAYS[0], 900, 8000, null).sleepHours).toBeNull();
    expect(rowOf(DAYS[0], 900, 8000, 0).sleepHours).toBe(0);
  });

  let db: Db;
  beforeAll(async () => {
    db = await seeded();
  });
  it("on the seed, Pulse Age's sleep is the mean of the ledger's nights", async () => {
    const all = await rows<{ c: number | null; h: number | null }>(
      db,
      sql`select (sleep->>'creditedMin')::float8 c, jsonb_path_query_first(healthspan, '$.contributions[*] ? (@.key == "sleepHours").value')::float8 h
          from daily_scores where user_id = ${USER} order by day`,
    );
    const nights = all.flatMap((r) => (r.c == null ? [] : [Number(r.c) / 60]));
    expect(nights.length).toBeGreaterThan(150);
    expect(Number(all.at(-1)!.h)).toBeCloseTo(nights.reduce((a, b) => a + b, 0) / nights.length, 6);
  });
});
