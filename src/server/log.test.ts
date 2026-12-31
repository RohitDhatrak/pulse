import { beforeEach, describe, expect, it, vi } from "vitest";
import { scopeUrl } from "@/lib/log";
import type { Db } from "./db";
import { dailyValues, loggedEntries, oauthTokens, syncState } from "./db/schema";
import { deleteEntry, logAccess, recentEntries, saveEntries, waterOn, type LogWriter } from "./log";
import { GoogleError } from "./sources/google/oauth";
import { addUser, freshDb, USER } from "./testing";

const TZ = "Asia/Kolkata";
const T = Date.parse("2026-10-02T06:00:00Z") / 1000; // Oct 2, 11:30 local
const NAME = "users/1/dataTypes/moods/dataPoints/p1";

let db: Db;
beforeEach(async () => {
  db = await freshDb();
});

const fake = (o: Partial<LogWriter> = {}) => ({ create: vi.fn(async () => NAME), batchDelete: vi.fn(async () => {}), ...o }) satisfies LogWriter;
const grant = (scopes: string[], revokedAt: number | null = null) =>
  db.insert(oauthTokens).values({ userId: USER, accessToken: "a", refreshToken: "r", expiresAt: T + 3600, scope: scopes.join(" "), revokedAt, updatedAt: T });
const all = () => db.select().from(loggedEntries);

describe("logAccess", () => {
  it("demo everywhere in demo mode; not connected without a grant", async () => {
    expect((await logAccess(db, USER, "demo")).moods).toBe("demo");
    expect((await logAccess(db, USER, "google")).moods).toBe("not_connected");
  });

  it("an older grant writes water and food (nutrition.writeonly) but needs a reconnect for the rest", async () => {
    await grant([scopeUrl("hydration-log")]);
    const a = await logAccess(db, USER, "google");
    expect([a["hydration-log"], a["nutrition-log"], a.weight, a.moods, a.symptoms, a["menstrual-period"]]).toEqual(["ok", "ok", "reconnect", "reconnect", "reconnect", "reconnect"]);
  });

  it("a revoked grant needs a reconnect", async () => {
    await grant([scopeUrl("moods")], T);
    expect((await logAccess(db, USER, "google")).moods).toBe("reconnect");
  });
});

describe("saveEntries / deleteEntry", () => {
  it("writes to Google, stores the name, and deletes at Google then here", async () => {
    const w = fake();
    expect(await saveEntries(db, USER, [{ type: "moods", ts: T, data: { moods: ["CALM"], valence: "PLEASANT" } }], { tz: TZ, writer: w, now: T })).toEqual({ ok: true });
    expect(w.create).toHaveBeenCalledWith("moods", { moods: expect.objectContaining({ moods: ["CALM"], valences: ["PLEASANT"] }) });
    const [row] = await all();
    expect(row).toMatchObject({ type: "moods", ts: T, day: "2026-10-02", googleName: NAME, data: { moods: ["CALM"], valence: "PLEASANT" } });

    expect(await deleteEntry(db, USER, row.id, w)).toEqual({ ok: true, type: "moods", day: "2026-10-02" });
    expect(w.batchDelete).toHaveBeenCalledWith("moods", [NAME]);
    expect(await all()).toEqual([]);
  });

  it("when body fat fails, the weight before it is taken back, so trying again doesn't save it twice", async () => {
    const w = fake({ create: vi.fn(async (t: string) => (t === "weight" ? NAME : Promise.reject(new GoogleError("http_503", 503)))) as never });
    const both = [{ type: "weight" as const, ts: T, data: { kg: 70 } }, { type: "body-fat" as const, ts: T, data: { pct: 20 } }];
    vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(await saveEntries(db, USER, both, { tz: TZ, writer: w, now: T })).toEqual({ ok: false, reason: "failed" });
    expect(w.batchDelete).toHaveBeenCalledWith("weight", [NAME]);
    expect(await all()).toEqual([]);
  });

  it("demo (no writer) keeps entries locally only", async () => {
    await saveEntries(db, USER, [{ type: "symptoms", ts: T, data: { symptoms: ["HEADACHE"] } }], { tz: TZ, writer: null, now: T });
    expect((await all())[0].googleName).toBeNull();
    expect(await recentEntries(db, USER, T - 60)).toMatchObject([{ type: "symptoms", title: "Symptoms", detail: "Headache", atGoogle: false }]);
  });

  it("a 403 asks for a reconnect and stores nothing; other Google errors fail softly", async () => {
    const denied = fake({ create: vi.fn(async () => Promise.reject(new GoogleError("PERMISSION_DENIED", 403))) });
    expect(await saveEntries(db, USER, [{ type: "moods", ts: T, data: { moods: ["SAD"], valence: null } }], { tz: TZ, writer: denied, now: T })).toEqual({
      ok: false,
      reason: "reconnect",
    });
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const down = fake({ create: vi.fn(async () => Promise.reject(new GoogleError("http_503", 503))) });
    expect(await saveEntries(db, USER, [{ type: "moods", ts: T, data: { moods: ["SAD"], valence: null } }], { tz: TZ, writer: down, now: T })).toEqual({
      ok: false,
      reason: "failed",
    });
    expect(await all()).toEqual([]);
  });

  it("a delete Google no longer knows still deletes here; a failing one keeps the row", async () => {
    await saveEntries(db, USER, [{ type: "moods", ts: T, data: { moods: ["SAD"], valence: null } }], { tz: TZ, writer: fake(), now: T });
    const id = (await all())[0].id;
    const denied = fake({ batchDelete: vi.fn(async () => Promise.reject(new GoogleError("PERMISSION_DENIED", 403))) });
    expect(await deleteEntry(db, USER, id, denied)).toEqual({ ok: false, reason: "reconnect" });
    expect(await all()).toHaveLength(1);
    const gone = fake({ batchDelete: vi.fn(async () => Promise.reject(new GoogleError("NOT_FOUND", 404))) });
    expect(await deleteEntry(db, USER, id, gone)).toEqual({ ok: true, type: "moods", day: "2026-10-02" });
    expect(await all()).toEqual([]);
  });
});

describe("waterOn", () => {
  it("counts an entry once: pending until the hydration sync, then in Google's roll-up only", async () => {
    await saveEntries(db, USER, [{ type: "hydration-log", ts: T, data: { ml: 250 } }], { tz: TZ, writer: null, now: T });
    expect(await waterOn(db, USER, "2026-10-02")).toBe(250); // nothing synced yet
    await db.insert(dailyValues).values({ userId: USER, day: "2026-10-02", key: "water", value: 1250 }); // includes the 250
    await db.insert(syncState).values({ userId: USER, type: "hydration-log", lastSuccessAt: T + 60 });
    expect(await waterOn(db, USER, "2026-10-02")).toBe(1250);
    await saveEntries(db, USER, [{ type: "hydration-log", ts: T + 120, data: { ml: 500 } }], { tz: TZ, writer: null, now: T + 120 });
    expect(await waterOn(db, USER, "2026-10-02")).toBe(1750);
    expect(await waterOn(db, USER, "2026-10-01")).toBe(0);
  });
});

describe("per user", () => {
  it("another user's entries are invisible and undeletable", async () => {
    const other = await addUser(db);
    await saveEntries(db, other, [{ type: "hydration-log", ts: T, data: { ml: 300 } }], { tz: TZ, writer: null, now: T });
    expect(await recentEntries(db, USER, 0)).toEqual([]);
    expect(await waterOn(db, USER, "2026-10-02")).toBe(0);
    const id = (await all())[0].id;
    await deleteEntry(db, USER, id, null);
    expect(await all()).toHaveLength(1);
  });
});
