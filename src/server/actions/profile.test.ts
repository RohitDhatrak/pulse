import { afterEach, expect, it, vi } from "vitest";
import type { Db } from "../db";
import { profile } from "../db/schema";
import { freshDb, USER } from "../testing";
import { setDataFromAction } from "./profile";

const h = vi.hoisted(() => ({ db: undefined as unknown }));
vi.mock("../worker", () => ({ requestSync: vi.fn() }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("../auth", async (orig) => ({ ...(await orig<object>()), currentUser: async () => ({ userId: USER }) }));
vi.mock("../db", async (orig) => ({ ...(await orig<object>()), getDb: () => h.db as Db }));

afterEach(() => vi.useRealTimers());

it("Count my data from: today is the user's own, on either side of UTC", async () => {
  const db = (h.db = await freshDb());
  vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-10-01T20:00:00Z") }); // 01:30 on Oct 2 in Kolkata
  await db.insert(profile).values({ userId: USER, birthDate: "1990-01-01", sex: "male", timeZone: "Asia/Kolkata", updatedAt: 0 });
  expect(await setDataFromAction("2026-10-02")).toMatchObject({ ok: true });
  expect(await setDataFromAction("2026-10-03")).toMatchObject({ ok: false });
  await db.update(profile).set({ timeZone: "America/New_York" });
  vi.setSystemTime(new Date("2026-10-02T02:00:00Z")); // still Oct 1 there
  expect(await setDataFromAction("2026-10-02")).toMatchObject({ ok: false });
});
