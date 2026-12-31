// Which days a run takes, and what it leaves for the next.
import { and, eq } from "drizzle-orm";
import { expect, it } from "vitest";
import { dailyScores, exercises, intradayDirty, intradaySeries, reports } from "../db/schema";
import { DAY_S, dayAt, NOW, OPTS, seeded, USER } from "../testing";
import { claimDirty, lastRun, needsRecompute, recompute } from ".";

const mark = (day: string) => ({ userId: USER, day });

it("a day marked while a run is going stays for the next one, and a run that stops loses none", async () => {
  const db = await seeded();
  await db.insert(intradayDirty).values(mark(dayAt(100)));
  await claimDirty(db, USER);
  expect(await db.select().from(intradayDirty)).toEqual([]);
  expect(await needsRecompute(db, USER)).toBe(true); // stopped here, the next run still knows
  await db.insert(intradayDirty).values(mark(dayAt(120))); // an edit while it runs
  await recompute(db, OPTS, { claimed: true });
  expect(lastRun.stage1Days).toContain(dayAt(100));
  expect(await db.select().from(intradayDirty)).toEqual([mark(dayAt(120))]);
  await recompute(db, OPTS);
  expect(lastRun.stage1Days).toContain(dayAt(120));
  expect(await needsRecompute(db, USER)).toBe(false);
});

it("heart rate that arrives after midnight also rescores the day its workout started", async () => {
  const db = await seeded();
  const midnight = Date.parse(`${dayAt(100)}T00:00:00+05:30`) / 1000;
  await db.insert(exercises).values({ userId: USER, id: "late", day: dayAt(99), startTs: midnight - 1800, endTs: midnight + 1800, type: "RUNNING", source: "google" });
  await recompute(db, OPTS);
  await db.insert(intradayDirty).values(mark(dayAt(100)));
  await recompute(db, OPTS);
  expect(lastRun.stage1Days).toContain(dayAt(99));
  await db.delete(exercises).where(and(eq(exercises.userId, USER), eq(exercises.id, "late")));
});

it("counting from a day with no data yet clears the old scores, and going back brings them again", async () => {
  const db = await seeded();
  await recompute(db, { ...OPTS, dataFrom: new Date((NOW + 5 * DAY_S) * 1000).toISOString().slice(0, 10) });
  for (const t of [dailyScores, intradaySeries, reports]) expect(await db.select({ u: t.userId }).from(t)).toEqual([]);
  await recompute(db, OPTS);
  expect(await db.select({ d: dailyScores.day }).from(dailyScores)).toHaveLength(180);
});
