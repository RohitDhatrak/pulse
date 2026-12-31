import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { and, asc, eq, inArray } from "drizzle-orm";
import type { Db } from "../db";
import { intradayDirty, journalEntries, journalTags } from "../db/schema";
import { DEFAULT_JOURNAL_TAGS, ensureDefaultTags, MAX_TAGS } from "../journalTags";
import { needsRecompute } from "../pipeline";
import { saveProfile } from "../profile";
import { addUser, freshDb, USER } from "../testing";
import { addCustomTag, deleteBehaviour, loadCheckIn, renameBehaviour, reorderBehaviours, saveJournalEntry, setBehaviourHidden } from "./journal";

const h = vi.hoisted(() => ({ db: undefined as unknown, revalidate: vi.fn(), requestSync: vi.fn(), user: null as unknown }));
vi.mock("../worker", () => ({ requestSync: h.requestSync }));
vi.mock("../auth", async (orig) => ({ ...(await orig<object>()), currentUser: async () => h.user }));
vi.mock("next/cache", () => ({ revalidatePath: h.revalidate }));
vi.mock("../db", async (orig) => ({ ...(await orig<object>()), getDb: () => h.db as Db }));

const ME = { userId: USER, email: "me@example.com", name: "Me", username: "me", image: null };
let db: Db;
let other: number;
const entries = async () =>
  (await db.select().from(journalEntries).where(eq(journalEntries.userId, USER))).map(({ day, tag, value }) => ({ day, tag, value }));
const allTags = () => db.select().from(journalTags).where(eq(journalTags.userId, USER));
/** Tags in display order: position, then insertion (seq). */
const order = async (where: ReturnType<typeof and>) =>
  (await db.select({ tag: journalTags.tag }).from(journalTags).where(and(eq(journalTags.userId, USER), where)).orderBy(asc(journalTags.position), asc(journalTags.seq))).map((r) => r.tag);

beforeAll(async () => {
  db = h.db = await freshDb();
  other = await addUser(db);
  await ensureDefaultTags(db, USER);
  await ensureDefaultTags(db, other);
  await saveProfile(db, USER, { birthDate: "1990-01-01", sex: "male", maxHr: null, heightCm: null, timeZone: "Asia/Kolkata" });
  // 20:00 UTC on Oct 2 is 01:30 on Oct 3 in Kolkata.
  vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-10-02T20:00:00Z") });
});
afterAll(() => {
  vi.useRealTimers();
});
beforeEach(async () => {
  await db.delete(journalEntries);
  await db.delete(intradayDirty);
  h.revalidate.mockClear();
  h.requestSync.mockClear();
  h.user = ME;
});

it("signed out, both writes are refused and nothing is stored", async () => {
  h.user = null;
  expect(await saveJournalEntry({ day: "2026-10-01", tag: "alcohol", value: true })).toEqual({ ok: false, error: "Signed out. Sign in again." });
  expect(await addCustomTag({ label: "Signed out tag" })).toMatchObject({ ok: false });
  expect(await entries()).toEqual([]);
  expect((await allTags()).some((t) => t.tag === "signed_out_tag")).toBe(false);
});

describe("ensureDefaultTags", () => {
  it("is idempotent and keeps custom tags", async () => {
    expect(await ensureDefaultTags(db, USER)).toBe(0);
    await addCustomTag({ label: "Cold plunge" });
    expect(await ensureDefaultTags(db, USER)).toBe(0);
    const tags = await allTags();
    expect(tags.filter((t) => t.isDefault)).toHaveLength(DEFAULT_JOURNAL_TAGS.length);
    expect(tags.find((t) => t.tag === "cold_plunge")).toMatchObject({ tag: "cold_plunge", label: "Cold plunge", isDefault: false, hidden: false });
  });
});

describe("saveJournalEntry", () => {
  it("saves today in the user's time zone, and past days", async () => {
    expect(await saveJournalEntry({ day: "2026-10-03", tag: "alcohol", value: true })).toEqual({ ok: true, data: undefined });
    expect(await saveJournalEntry({ day: "2026-09-01", tag: "alcohol", value: 2 })).toMatchObject({ ok: true });
    expect(await entries()).toEqual([
      { day: "2026-10-03", tag: "alcohol", value: 1 },
      { day: "2026-09-01", tag: "alcohol", value: 2 },
    ]);
    expect(h.revalidate.mock.calls).toEqual([["/journal"], ["/"], ["/journal"], ["/"]]);
  });

  it("marks a recompute needed and kicks the worker past its gate", async () => {
    expect(await needsRecompute(db, USER)).toBe(false);
    await saveJournalEntry({ day: "2026-09-30", tag: "alcohol", value: true });
    await saveJournalEntry({ day: "2026-09-30", tag: "alcohol", value: null });
    expect(await db.select().from(intradayDirty)).toEqual([{ userId: USER, day: "2026-09-30" }]);
    expect(await needsRecompute(db, USER)).toBe(true);
    expect(h.requestSync.mock.calls).toEqual([[{ userId: USER, force: true }], [{ userId: USER, force: true }]]);
  });

  it("rejects a future day", async () => {
    expect(await saveJournalEntry({ day: "2026-10-04", tag: "alcohol", value: true })).toEqual({ ok: false, error: "Can’t log a future day" });
    expect(await entries()).toEqual([]);
    expect(h.revalidate).not.toHaveBeenCalled();
    expect(h.requestSync).not.toHaveBeenCalled();
  });

  it("rejects an unknown tag and malformed input", async () => {
    expect(await saveJournalEntry({ day: "2026-10-01", tag: "nope", value: true })).toEqual({ ok: false, error: "Unknown tag: nope" });
    expect((await saveJournalEntry({ day: "2026-13-01", tag: "alcohol", value: true })).ok).toBe(false);
    expect((await saveJournalEntry({ day: "2026-10-01", tag: "alcohol", value: -1 })).ok).toBe(false);
    expect((await saveJournalEntry({ day: "2026-10-01", tag: "alcohol", value: 1.5 })).ok).toBe(false);
    expect(await entries()).toEqual([]);
  });

  it("a repeat submit is idempotent; a changed answer updates the row", async () => {
    const e = { day: "2026-10-01", tag: "meditation", value: true };
    await saveJournalEntry(e);
    await saveJournalEntry(e);
    expect(await entries()).toEqual([{ day: "2026-10-01", tag: "meditation", value: 1 }]);
    await saveJournalEntry({ ...e, value: false });
    expect(await entries()).toEqual([{ day: "2026-10-01", tag: "meditation", value: 0 }]);
  });

  it("null clears a saved answer back to unanswered, and is idempotent", async () => {
    await saveJournalEntry({ day: "2026-10-01", tag: "alcohol", value: true });
    await saveJournalEntry({ day: "2026-10-01", tag: "sauna", value: false });
    expect(await saveJournalEntry({ day: "2026-10-01", tag: "alcohol", value: null })).toEqual({ ok: true, data: undefined });
    expect(await saveJournalEntry({ day: "2026-10-01", tag: "alcohol", value: null })).toMatchObject({ ok: true });
    expect(await entries()).toEqual([{ day: "2026-10-01", tag: "sauna", value: 0 }]);
    expect(await saveJournalEntry({ day: "2026-10-04", tag: "alcohol", value: null })).toMatchObject({ ok: false });
  });
});

describe("loadCheckIn", () => {
  it("returns the shown behaviours and the day's answers; refuses a future day and a signed-out caller", async () => {
    await saveJournalEntry({ day: "2026-10-01", tag: "alcohol", value: true });
    const r = await loadCheckIn("2026-10-01");
    expect(r.ok && r.data.checkIn).toMatchObject({ done: true, entries: { alcohol: 1 } });
    expect(r.ok && r.data.tags.some((t) => t.tag === "alcohol")).toBe(true);
    expect(await loadCheckIn("2026-10-04")).toMatchObject({ ok: false });
    expect(await loadCheckIn("nope")).toMatchObject({ ok: false });
    // Too far back: the sheet's day strip would run from that day to today.
    expect(await loadCheckIn("2010-01-01")).toMatchObject({ ok: false });
    expect(r).toMatchObject({ ok: true, data: { day: "2026-10-01" } });
    h.user = null;
    expect(await loadCheckIn("2026-10-01")).toMatchObject({ ok: false });
  });

  // A morning check-in is about last night: with no `?d=` (day null) the server picks the evening in the user's zone.
  describe("with no day, it picks the evening", () => {
    const at = (iso: string) => vi.setSystemTime(new Date(iso));
    afterAll(() => at("2026-10-02T20:00:00Z"));
    const dayOf = async () => {
      const r = await loadCheckIn(null);
      if (!r.ok) throw new Error(r.error);
      return r.data.day;
    };

    it("before noon local time with no check-in yesterday: yesterday", async () => {
      at("2026-10-03T02:30:00Z"); // 08:00 Oct 3 in Kolkata
      expect(await dayOf()).toBe("2026-10-02");
    });

    it("before noon with yesterday already checked in: today", async () => {
      await saveJournalEntry({ day: "2026-10-02", tag: "alcohol", value: false });
      at("2026-10-03T02:30:00Z");
      expect(await dayOf()).toBe("2026-10-03");
    });

    it("from noon local time: today, even with yesterday empty", async () => {
      at("2026-10-03T06:29:00Z"); // 11:59 → still yesterday
      expect(await dayOf()).toBe("2026-10-02");
      at("2026-10-03T06:30:00Z"); // 12:00 → today
      expect(await dayOf()).toBe("2026-10-03");
    });

    it("uses the user's time zone, not UTC: 01:30 local is morning even though it is 20:00 UTC", async () => {
      at("2026-10-02T20:00:00Z"); // 01:30 Oct 3 in Kolkata
      expect(await dayOf()).toBe("2026-10-02");
    });

    it("returns the chosen day's answers with it", async () => {
      await saveJournalEntry({ day: "2026-10-02", tag: "sauna", value: true });
      at("2026-10-03T13:00:00Z"); // 18:30 → today, empty
      const r = await loadCheckIn(null);
      expect(r.ok && r.data).toMatchObject({ day: "2026-10-03", checkIn: { done: false, entries: {} } });
      // An explicit day still wins at any hour.
      at("2026-10-03T02:30:00Z");
      expect(await loadCheckIn("2026-10-03")).toMatchObject({ ok: true, data: { day: "2026-10-03" } });
    });
  });
});

describe("addCustomTag", () => {
  it("stops at MAX_TAGS, so insights work per recompute stays bounded", async () => {
    h.user = { ...ME, userId: other };
    const have = (await db.select().from(journalTags).where(eq(journalTags.userId, other))).length;
    for (let i = have; i < MAX_TAGS; i++) expect((await addCustomTag({ label: `Cap ${i}` })).ok).toBe(true);
    expect(await addCustomTag({ label: "One more" })).toEqual({ ok: false, error: `Too many behaviours: the limit is ${MAX_TAGS}` });
    h.user = ME;
  });

  it("validates the label and rejects duplicates", async () => {
    expect(await addCustomTag({ label: "  Late  Workout! " })).toEqual({ ok: true, data: { tag: "late_workout" } });
    expect(await addCustomTag({ label: "late workout" })).toEqual({ ok: false, error: "Tag already exists: late_workout" });
    expect(await addCustomTag({ label: "Alcohol" })).toMatchObject({ ok: false });
    expect((await addCustomTag({ label: "   " })).ok).toBe(false);
    expect((await addCustomTag({ label: "!!!" })).ok).toBe(false);
    expect((await addCustomTag({ label: "x".repeat(41) })).ok).toBe(false);
    expect(await saveJournalEntry({ day: "2026-10-02", tag: "late_workout", value: true })).toMatchObject({ ok: true });
  });

  it("puts a new behaviour after every existing one", async () => {
    await reorderBehaviours({ tags: ["late_workout", "cold_plunge"] });
    await addCustomTag({ label: "Nap" });
    expect(await order(eq(journalTags.isDefault, false))).toEqual(["late_workout", "cold_plunge", "nap"]);
  });
});

describe("your own behaviours", () => {
  it("accepts any script, and a name with accents keeps its letters", async () => {
    expect(await addCustomTag({ label: "ठंडा पानी" })).toEqual({ ok: true, data: { tag: "ठंडा_पानी" } });
    expect(await addCustomTag({ label: "Café" })).toEqual({ ok: true, data: { tag: "café" } });
    expect(await addCustomTag({ label: "CAFÉ" })).toMatchObject({ ok: false });
  });

  it("rename keeps the key and answers, frees the old name, and refuses defaults and taken names", async () => {
    await addCustomTag({ label: "Ice bath" });
    await saveJournalEntry({ day: "2026-10-01", tag: "ice_bath", value: true });
    expect(await renameBehaviour({ tag: "ice_bath", label: "Cold dip" })).toEqual({ ok: true, data: undefined });
    expect((await allTags()).find((t) => t.tag === "ice_bath")?.label).toBe("Cold dip");
    expect(await entries()).toEqual([{ day: "2026-10-01", tag: "ice_bath", value: 1 }]);
    expect(await addCustomTag({ label: "Ice bath" })).toEqual({ ok: true, data: { tag: "ice_bath_2" } });
    expect(await renameBehaviour({ tag: "ice_bath", label: "alcohol" })).toMatchObject({ ok: false });
    expect(await renameBehaviour({ tag: "alcohol", label: "Wine" })).toEqual({ ok: false, error: "Unknown tag: alcohol" });
  });

  it("delete takes its answers and recomputes; defaults and other users' behaviours are safe", async () => {
    await addCustomTag({ label: "Doomed" });
    for (const day of ["2026-09-29", "2026-10-01"]) await saveJournalEntry({ day, tag: "doomed", value: true });
    await saveJournalEntry({ day: "2026-10-01", tag: "alcohol", value: true });
    await db.insert(journalTags).values({ userId: other, tag: "doomed", label: "Doomed" });
    await db.insert(journalEntries).values({ userId: other, day: "2026-10-01", tag: "doomed", value: 1 });
    await db.delete(intradayDirty);
    h.requestSync.mockClear();
    expect(await deleteBehaviour({ tag: "doomed" })).toEqual({ ok: true, data: undefined });
    expect((await allTags()).some((t) => t.tag === "doomed")).toBe(false);
    expect(await entries()).toEqual([{ day: "2026-10-01", tag: "alcohol", value: 1 }]);
    expect(await needsRecompute(db, USER)).toBe(true);
    expect(h.requestSync).toHaveBeenCalledWith({ userId: USER, force: true });
    expect(await db.select().from(journalEntries).where(eq(journalEntries.userId, other))).toHaveLength(1);
    expect(await deleteBehaviour({ tag: "alcohol" })).toEqual({ ok: false, error: "Unknown tag: alcohol" });
  });
});

describe("setBehaviourHidden and reorderBehaviours", () => {
  const tag = async (t: string) => (await allTags()).find((x) => x.tag === t)!;

  it("signed out, both are refused and nothing changes", async () => {
    h.user = null;
    expect(await setBehaviourHidden({ tag: "sauna", hidden: true })).toEqual({ ok: false, error: "Signed out. Sign in again." });
    expect(await reorderBehaviours({ tags: ["sauna", "meditation"] })).toEqual({ ok: false, error: "Signed out. Sign in again." });
    expect(await tag("sauna")).toMatchObject({ hidden: false, position: 0 });
  });

  it("hides and shows a behaviour without touching its answers", async () => {
    await saveJournalEntry({ day: "2026-10-01", tag: "sauna", value: true });
    expect(await setBehaviourHidden({ tag: "sauna", hidden: true })).toEqual({ ok: true, data: undefined });
    expect((await tag("sauna")).hidden).toBe(true);
    expect(await entries()).toEqual([{ day: "2026-10-01", tag: "sauna", value: 1 }]);
    // A hidden behaviour can still be answered (an old check-in edited) and is shown again on request.
    expect(await saveJournalEntry({ day: "2026-09-30", tag: "sauna", value: false })).toMatchObject({ ok: true });
    expect(await setBehaviourHidden({ tag: "sauna", hidden: false })).toMatchObject({ ok: true });
    expect((await tag("sauna")).hidden).toBe(false);
    expect(h.revalidate).toHaveBeenCalledWith("/more/behaviours");
    expect(await setBehaviourHidden({ tag: "nope", hidden: true })).toEqual({ ok: false, error: "Unknown tag: nope" });
  });

  it("writes one group's order and refuses unknown or repeated tags whole", async () => {
    expect(await reorderBehaviours({ tags: ["stretching", "sauna", "meditation"] })).toMatchObject({ ok: true });
    expect(await order(inArray(journalTags.tag, ["meditation", "stretching", "sauna"]))).toEqual(["stretching", "sauna", "meditation"]);
    expect(await reorderBehaviours({ tags: ["sauna", "nope"] })).toMatchObject({ ok: false });
    expect(await reorderBehaviours({ tags: ["sauna", "sauna"] })).toMatchObject({ ok: false });
    expect(await reorderBehaviours({ tags: [] })).toMatchObject({ ok: false });
    expect((await tag("stretching")).position).toBe(0);
    expect((await tag("sauna")).position).toBe(1);
  });
});

describe("per user", () => {
  it("another user's behaviours and answers are untouched; their custom tag is unknown here", async () => {
    await db.insert(journalTags).values({ userId: other, tag: "their_tag", label: "Their tag" });
    expect(await saveJournalEntry({ day: "2026-10-01", tag: "their_tag", value: true })).toEqual({ ok: false, error: "Unknown tag: their_tag" });
    await setBehaviourHidden({ tag: "alcohol", hidden: true });
    const [theirs] = await db.select().from(journalTags).where(and(eq(journalTags.userId, other), eq(journalTags.tag, "alcohol")));
    expect(theirs.hidden).toBe(false);
    await setBehaviourHidden({ tag: "alcohol", hidden: false });
    // Same key, two users: both can have it.
    expect(await addCustomTag({ label: "Their tag" })).toEqual({ ok: true, data: { tag: "their_tag" } });
  });
});
