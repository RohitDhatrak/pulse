import { beforeEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import webpush from "web-push";
import { buildSeeded, NOW, PROFILE, USER } from "./testing";
import { saveProfile } from "./profile";
import { oauthTokens, pushSubscriptions, session } from "./db/schema";
import { setCoachMode, setConsent, setPreferences } from "./coach/store";
import { signOutEverywhere } from "./admin";
import { notifyBrief, notifyLostAccess, notifyRecovery, notifySyncProblem, saveSubscription } from "./push";

vi.mock("web-push", () => ({ default: { sendNotification: vi.fn() } }));
vi.mock("./config", () => ({ getConfig: () => ({ dataSource: "google", vapid: { publicKey: "pub", privateKey: "priv", subject: "mailto:a@b.c" } }) }));
const send = vi.mocked(webpush.sendNotification);
const sub = (n: number) => ({ endpoint: `https://push.test/${n}`, keys: { p256dh: "k", auth: "a" } });

// Braces: a returned mock would run as beforeEach's cleanup callback.
beforeEach(() => {
  send.mockReset().mockResolvedValue({} as never);
});

describe("push", () => {
  it("sends Recovery ready once per local day", async () => {
    const db = await buildSeeded();
    await saveProfile(db, USER, { ...PROFILE, maxHr: null, heightCm: null });
    await saveSubscription(db, USER, sub(1));
    await notifyRecovery(db, USER, NOW);
    await notifyRecovery(db, USER, NOW);
    expect(send).toHaveBeenCalledTimes(1);
    expect(JSON.parse(send.mock.calls[0][1] as string)).toMatchObject({ title: "Recovery ready", url: "/recovery", tag: "recovery" });
    await notifyRecovery(db, USER, NOW + 86_400); // tomorrow has no score yet: nothing
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("sends the brief notification once a day, at or after the chosen time, only when asked for", async () => {
    const db = await buildSeeded();
    await saveProfile(db, USER, { ...PROFILE, maxHr: null, heightCm: null });
    await saveSubscription(db, USER, sub(1));
    await setCoachMode(db, "everyone");
    await notifyBrief(db, USER, NOW); // no brief time chosen: nothing
    await setConsent(db, USER, true);
    await setPreferences(db, USER, { briefMinute: 24 * 60 - 1 }); // 23:59 local: later than NOW
    await notifyBrief(db, USER, NOW);
    expect(send).not.toHaveBeenCalled();
    await setPreferences(db, USER, { briefMinute: 0 });
    await notifyBrief(db, USER, NOW);
    await notifyBrief(db, USER, NOW);
    expect(send).toHaveBeenCalledTimes(1);
    expect(JSON.parse(send.mock.calls[0][1] as string)).toMatchObject({ title: "Your brief is ready", url: "/coach?brief=1", tag: "brief" });
  });

  it("sends the sync alert once per day, to the settings page", async () => {
    const db = await buildSeeded([NOW], { compute: false });
    await saveSubscription(db, USER, sub(1));
    await notifySyncProblem(db, USER, NOW);
    await notifySyncProblem(db, USER, NOW);
    expect(send).toHaveBeenCalledTimes(1);
    expect(JSON.parse(send.mock.calls[0][1] as string)).toMatchObject({ url: "/settings", tag: "sync" });
    await notifySyncProblem(db, USER, NOW + 86_400);
    expect(send).toHaveBeenCalledTimes(2);
  });

  it("drops a subscription the push service reports gone (410), keeps one that merely failed", async () => {
    const db = await buildSeeded([NOW], { compute: false });
    await saveSubscription(db, USER, sub(1));
    await saveSubscription(db, USER, sub(2));
    send.mockImplementation(async (s) => {
      throw Object.assign(new Error("x"), { statusCode: s.endpoint.endsWith("/1") ? 410 : 500 });
    });
    vi.spyOn(console, "error").mockImplementation(() => {});
    await notifySyncProblem(db, USER, NOW);
    expect((await db.select().from(pushSubscriptions).where(eq(pushSubscriptions.userId, USER))).map((r) => r.endpoint)).toEqual(["https://push.test/2"]);
  });

  it("holds Recovery ready back from 22:00 to 07:00", async () => {
    const db = await buildSeeded();
    await saveProfile(db, USER, { ...PROFILE, maxHr: null, heightCm: null });
    await saveSubscription(db, USER, sub(1));
    const at = (h: number) => NOW + (h - 14) * 3600; // NOW is 14:00
    for (const h of [3.5, 6.9, 22]) await notifyRecovery(db, USER, at(h));
    expect(send).not.toHaveBeenCalled();
    await notifyRecovery(db, USER, at(7));
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("access lost at night is told in the morning, once", async () => {
    const db = await buildSeeded([NOW], { compute: false });
    await saveProfile(db, USER, { ...PROFILE, maxHr: null, heightCm: null });
    await saveSubscription(db, USER, sub(1));
    const lost = NOW + 9 * 3600; // 23:00
    await db.insert(oauthTokens).values({ userId: USER, accessToken: "a", refreshToken: "r", expiresAt: 1, scope: "s", updatedAt: 1, revokedAt: lost });
    await notifySyncProblem(db, USER, lost);
    await notifyLostAccess(db, lost + 3600);
    expect(send).not.toHaveBeenCalled();
    for (const h of [9, 10, 23.5]) await notifyLostAccess(db, lost + h * 3600);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("turning notifications off and on, or opening the app, doesn't send today's Recovery again", async () => {
    const db = await buildSeeded();
    await saveProfile(db, USER, { ...PROFILE, maxHr: null, heightCm: null });
    await saveSubscription(db, USER, sub(1), NOW - 86_400 * 400); // before any score
    await notifyRecovery(db, USER, NOW);
    await saveSubscription(db, USER, sub(1), NOW); // the app opens
    await notifyRecovery(db, USER, NOW);
    await db.delete(pushSubscriptions);
    await saveSubscription(db, USER, sub(1), NOW); // off and on
    await notifyRecovery(db, USER, NOW);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("ends with the sign-in it was turned on in, and on sign out everywhere", async () => {
    const db = await buildSeeded([NOW], { compute: false });
    const [s] = await db.insert(session).values({ userId: USER, token: "t", expiresAt: new Date(), updatedAt: new Date() }).returning({ id: session.id });
    await saveSubscription(db, USER, sub(1), NOW, s.id);
    await saveSubscription(db, USER, sub(2), NOW); // from before Pulse noted the session
    await db.delete(session).where(eq(session.id, s.id));
    expect((await db.select().from(pushSubscriptions)).map((r) => r.endpoint)).toEqual(["https://push.test/2"]);
    await signOutEverywhere(db, USER);
    expect(await db.select().from(pushSubscriptions)).toEqual([]);
  });

  it("an endpoint moves to the latest user who subscribes with it", async () => {
    const db = await buildSeeded([NOW], { compute: false });
    await saveSubscription(db, USER, sub(1));
    await saveSubscription(db, USER, sub(1));
    expect(await db.select().from(pushSubscriptions)).toHaveLength(1);
  });
});
