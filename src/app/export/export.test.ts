// The /export/* route handlers (U21): formats, the session check inside each handler, only the user's own data, and
// no secrets in any file.
import { NextRequest } from "next/server";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { type Db, rows, sql } from "@/server/db";
import { account, avatars, coachChats, coachSettings, hrDays, hrvDays, journalEntries, loggedEntries, oauthTokens, profile, pushSubscriptions, session } from "@/server/db/schema";
import { toCsv } from "@/server/export";
import { addTag } from "@/server/journalTags";
import { saveProfile } from "@/server/profile";
import { addUser, seeded, TZ, USER } from "@/server/testing";
import { GET as all } from "./all/route";
import { GET as daily } from "./daily/route";
import { GET as journal } from "./journal/route";

const h = vi.hoisted(() => ({ db: undefined as unknown, user: null as unknown }));
vi.mock("@/server/db", async (orig) => ({ ...(await orig<object>()), getDb: () => h.db as Db }));
vi.mock("@/server/auth", async (orig) => ({ ...(await orig<object>()), requestUser: async () => h.user }));

const SECRETS = ["at-SECRET-access", "rt-SECRET-refresh"];
const OTHER_LABEL = "Other-user-SECRET-label";

let db: Db;
const ME = { userId: USER, email: "me@example.com", name: "Me", username: "me", image: null };
const req = (url: string, signedIn = true) => {
  h.user = signedIn ? ME : null;
  return new NextRequest(`http://pulse:3000${url}`);
};
const noSecrets = (text: string) => {
  for (const s of [...SECRETS, OTHER_LABEL]) expect(text).not.toContain(s);
};

beforeAll(async () => {
  db = h.db = await seeded();
  await db.insert(oauthTokens).values({ userId: USER, accessToken: SECRETS[0], refreshToken: SECRETS[1], expiresAt: 1, scope: "s", updatedAt: 1 });
  await saveProfile(db, USER, { birthDate: "1990-01-01", sex: "male", maxHr: null, heightCm: null, timeZone: TZ });
  await addTag(db, USER, "=cmd", "=HYPERLINK(\"x\")");
  await db.insert(journalEntries).values({ userId: USER, day: "2026-10-01", tag: "=cmd", value: 1 });
  // Another user's journal: never in this user's export.
  const other = await addUser(db);
  await addTag(db, other, "other_tag", OTHER_LABEL);
  await db.insert(journalEntries).values({ userId: other, day: "2026-10-01", tag: "other_tag", value: 1 });
});

describe("/export/daily and /export/journal", () => {
  it("refuse a request without a session (401), whatever the proxy did", async () => {
    for (const handler of [daily, journal]) expect((await handler(req("/export/x?format=csv", false))).status).toBe(401);
  });

  it("daily CSV: an attachment, one row per day, the documented columns, no secrets", async () => {
    const res = await daily(req("/export/daily?format=csv"));
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("text/csv; charset=utf-8");
    expect(res.headers.get("content-disposition")).toMatch(/^attachment; filename="pulse-daily-\d{4}-\d{2}-\d{2}\.csv"$/);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const text = await res.text();
    const lines = text.trimEnd().split("\r\n");
    expect(lines[0]).toBe(
      "day,recovery_pct,strain,sleep_performance_pct,sleep_minutes,sleep_consistency_pct,hrv_ms,resting_hr_bpm,respiratory_rate_rpm,stress_avg,steps,weight_kg,body_fat_pct," +
        "distance_km,floors,elevation_m,active_minutes,light_minutes,azm_minutes,active_calories_kcal,sedentary_minutes,avg_hr_bpm," +
        "water_ml,calories_in_kcal,protein_g,carbs_g,fat_g,glucose_mg_dl,core_temp_c,swim_strokes",
    );
    // A seeded day has the activity extras, distance to the 10 m; nutrition stays empty.
    const head = lines[0].split(",");
    const seededDay = lines.find((l) => l.startsWith("2026-10-01,"))!.split(",");
    expect(seededDay[head.indexOf("distance_km")]).toMatch(/^\d+\.\d{1,2}$/);
    expect(seededDay[head.indexOf("water_ml")]).toBe("");
    expect(lines.length).toBeGreaterThanOrEqual(181);
    expect(lines[1]).toMatch(/^\d{4}-\d{2}-\d{2},/);
    noSecrets(text);
  });

  it("daily JSON and a bad format", async () => {
    const res = await daily(req("/export/daily?format=json"));
    const body = (await res.json()) as { timeZone: string; days: Record<string, unknown>[] };
    expect(res.headers.get("content-disposition")).toMatch(/\.json"$/);
    expect(body.timeZone).toBe("Asia/Kolkata");
    expect(Object.keys(body.days[0])).toContain("hrv_ms");
    expect((await daily(req("/export/daily?format=xml"))).status).toBe(400);
  });

  it("journal CSV defuses formulas in user labels; the JSON lists behaviours; no secrets", async () => {
    const csv = await (await journal(req("/export/journal?format=csv"))).text();
    expect(csv.split("\r\n")[0]).toBe("day,behaviour,label,answer");
    expect(csv).toContain(`2026-10-01,'=cmd,"'=HYPERLINK(""x"")",1`);
    noSecrets(csv);
    const json = (await (await journal(req("/export/journal?format=json"))).json()) as { behaviours: { tag: string; custom: boolean }[]; entries: unknown[] };
    expect(json.behaviours.find((b) => b.tag === "alcohol")).toMatchObject({ custom: false });
    expect(json.entries.length).toBeGreaterThan(100);
    noSecrets(JSON.stringify(json));
  });
});

describe("toCsv", () => {
  it("quotes commas, quotes and newlines, and leaves numbers and nulls plain", () => {
    expect(toCsv({ columns: ["a", "b"], rows: [["x,y", 'say "hi"'], [1.5, null], ["-1", "line\nbreak"]] })).toBe(
      'a,b\r\n"x,y","say ""hi"""\r\n1.5,\r\n\'-1,"line\nbreak"\r\n'
    );
  });
});

describe("/export/all", () => {
  it("everything of this user's across every batch, whatever the data start, and nothing secret or another's", async () => {
    const other = await addUser(db, "third@pulse.test");
    const hidden = ["pw-hash-SECRET", "session-SECRET", "push-SECRET", "key-SECRET", "users/9/SECRET"];
    await db.insert(account).values({ accountId: "1", providerId: "credential", userId: USER, password: hidden[0], updatedAt: new Date() });
    await db.insert(session).values({ token: hidden[1], userId: USER, expiresAt: new Date(), updatedAt: new Date() });
    await db.insert(pushSubscriptions).values({ userId: USER, endpoint: `https://${hidden[2]}`, p256dh: hidden[2], auth: hidden[2], createdAt: 1 });
    await db.insert(coachSettings).values({ userId: USER, provider: "mock", model: "m", keyCiphertext: Buffer.from(hidden[3]), keyLast4: "RET!", updatedAt: 1 });
    await db.insert(loggedEntries).values({ userId: USER, id: "l1", type: "hydration-log", ts: 1, day: "2026-10-01", data: { ml: 250 }, googleName: hidden[4], createdAt: 1 });
    await db.insert(avatars).values({ userId: USER, bytes: Buffer.from("photo"), type: "image/webp", updatedAt: 1 });
    await db.insert(hrvDays).values({ userId: USER, bucket: 1, offsets: [60], values: [313] }).onConflictDoNothing();
    await db.insert(coachChats).values([USER, other].map((userId) => ({ userId, id: "chat-0001", title: userId === USER ? "Mine" : OTHER_LABEL, messages: [], createdAt: 1, updatedAt: 1 })));
    await db.insert(hrDays).values({ userId: other, bucket: 1, offsets: [1], values: [222] });
    await db.update(profile).set({ dataFrom: "2026-09-30" }).where(eq(profile.userId, USER));

    const res = await all(req("/export/all"));
    expect(res.headers.get("content-disposition")).toMatch(/^attachment; filename="pulse-everything-.*\.json"$/);
    const text = await res.text();
    noSecrets(text);
    for (const s of [...hidden, "RET!", Buffer.from(hidden[3]).toString("base64")]) expect(text).not.toContain(s);
    const body = JSON.parse(text) as Record<string, Record<string, unknown>[]> & { photo: { base64: string }; profile: { birthDate: string } };

    const count = async (t: string) => (await rows<{ n: number }>(db, sql`select count(*)::int n from ${sql.identifier(t)} where user_id = ${USER}`))[0].n;
    const tables: Record<string, string> = {
      heartRateBpm: "hr_days", stepsPerMinute: "steps_days", sleepSessions: "sleep_sessions", sleepStages: "sleep_segments", workouts: "exercises",
      dailyMetrics: "daily_metrics", dailyValues: "daily_values", dailyScores: "daily_scores", intradaySeries: "intraday_series", reports: "reports",
      journalEntries: "journal_entries", journalBehaviours: "journal_tags", loggedEntries: "logged_entries", coachChats: "coach_chats",
    };
    for (const [name, table] of Object.entries(tables)) {
      expect(body[name].length, name).toBe(await count(table));
      expect(body[name].length, name).toBeGreaterThan(0);
      expect(body[name][0], name).not.toHaveProperty("userId");
    }
    expect(new Set(body.sleepStages.map((s) => `${s.sessionId}:${s.startTs}`)).size).toBe(body.sleepStages.length);
    expect(body.hrvMs).toContainEqual({ utcDay: "1970-01-02", seconds: [60], values: [31.3] });
    expect(body.profile.birthDate).toBe("1990-01-01");
    expect(body.photo.base64).toBe(Buffer.from("photo").toString("base64"));
    expect((await all(req("/export/all", false))).status).toBe(401);
  });
});
