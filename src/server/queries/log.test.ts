import { expect, it } from "vitest";
import { loggedEntries } from "../db/schema";
import { addUser, ctxFor, DAY_S, freshDb, NOW, USER } from "../testing";
import { getLog, olderEntries } from "./log";

it("the log pages back to the first entry with none skipped or repeated, for this user only", async () => {
  const db = await freshDb();
  const other = await addUser(db);
  // Pairs share a second and a creation time, as weight with body fat does.
  const row = (userId: number, i: number) => ({ userId, id: `e${String(i).padStart(3, "0")}`, type: "hydration-log", ts: NOW - 20 * DAY_S - Math.floor(i / 2) * 3600, day: "2026-09-01", data: { ml: 250 }, createdAt: NOW });
  await db.insert(loggedEntries).values([...Array.from({ length: 7 }, (_, i) => row(USER, i)), row(other, 50)]);
  await db.insert(loggedEntries).values({ ...row(USER, 90), type: "ovulation-test", data: { result: "NEGATIVE" } });
  const ctx = ctxFor(db); // a male profile
  expect(await getLog(ctx)).toMatchObject({ recent: [], older: true });

  const seen: string[] = [];
  let after = null as { ts: number; id: string } | null;
  for (let more = true; more; ) {
    const page = await olderEntries(ctx, after, 3);
    seen.push(...page.entries.map((e) => e.id));
    after = page.entries.at(-1)!;
    more = page.more;
  }
  expect(seen).toHaveLength(7);
  expect(new Set(seen)).toEqual(new Set(Array.from({ length: 7 }, (_, i) => `e00${i}`)));
});
