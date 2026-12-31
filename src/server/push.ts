// Web Push: browsers the user turned notifications on in, and the two daily alerts the worker sends. Off (no-ops)
// unless the VAPID keys are set. Payload for the service worker: JSON { title, body, url, tag }.
import { and, eq, gt, isNull, lt, or, sql } from "drizzle-orm";
import webpush from "web-push";
import { BAND_WORD, recoveryBand } from "@/lib/bands";
import { getConfig } from "./config";
import { type Db, errorText } from "./db";
import { coachSettings, dailyScores, oauthTokens, pushSubscriptions } from "./db/schema";
import { coachAccess } from "./coach/store";
import { userTimeZone } from "./profile";
import { localDay, localMinutes, type Zone } from "./time";

export type PushPayload = { title: string; body: string; url: string; tag: string };
type Sub = { endpoint: string; p256dh: string; auth: string };

/** The key the browser subscribes with; null when notifications are off on this server. */
export const pushPublicKey = () => getConfig().vapid?.publicKey ?? null;

/** No alert Pulse picks the time of goes out in these local hours; it waits for the end, if it is still today's news. */
const QUIET = { from: 22 * 60, to: 7 * 60 };
const isQuiet = (now: number, tz: Zone) => {
  const m = localMinutes(now, tz);
  return m >= QUIET.from || m < QUIET.to;
};

const recoveryOn = async (db: Db, userId: number, day: string): Promise<number | null> => {
  const [r] = await db
    .select({ value: sql<number | null>`(${dailyScores.recovery}->>'value')::float` })
    .from(dailyScores)
    .where(and(eq(dailyScores.userId, userId), eq(dailyScores.day, day)));
  return r?.value ?? null;
};

/**
 * One endpoint belongs to one browser profile: signing in as someone else there moves it to them. The app sends it again
 * whenever it opens, so what was already sent today is kept. On a new one, a Recovery that is already there isn't news.
 */
export async function saveSubscription(
  db: Db,
  userId: number,
  s: { endpoint: string; keys: { p256dh: string; auth: string } },
  now = Math.floor(Date.now() / 1000),
  sessionId: number | null = null,
) {
  const p = pushSubscriptions;
  const row = { p256dh: s.keys.p256dh, auth: s.keys.auth, sessionId };
  const known = await db.update(p).set(row).where(and(eq(p.userId, userId), eq(p.endpoint, s.endpoint))).returning({ userId: p.userId });
  if (known.length) return;
  const tz = await userTimeZone(db, userId);
  const today = tz && localDay(now, tz);
  const lastRecoveryDay = today && (await recoveryOn(db, userId, today)) != null ? today : null;
  await db.delete(p).where(eq(p.endpoint, s.endpoint));
  await db.insert(p).values({ userId, endpoint: s.endpoint, ...row, createdAt: now, lastRecoveryDay }).onConflictDoNothing();
}

export async function removeSubscription(db: Db, userId: number, endpoint: string) {
  await db.delete(pushSubscriptions).where(and(eq(pushSubscriptions.userId, userId), eq(pushSubscriptions.endpoint, endpoint)));
}

/** Sends to the given subscriptions (default: all the user's). Drops the ones the push service says are gone. Never throws. */
export async function sendPush(db: Db, userId: number, payload: PushPayload, subs?: Sub[]) {
  const vapid = getConfig().vapid;
  if (!vapid) return;
  try {
    subs ??= await db.select().from(pushSubscriptions).where(eq(pushSubscriptions.userId, userId));
    const body = JSON.stringify(payload);
    await Promise.all(
      subs.map(async (s) => {
        try {
          await webpush.sendNotification({ endpoint: s.endpoint, keys: { p256dh: s.p256dh, auth: s.auth } }, body, {
            vapidDetails: { subject: vapid.subject, publicKey: vapid.publicKey, privateKey: vapid.privateKey },
            TTL: 6 * 3600,
            timeout: 10_000, // a push service that never answers must not hold the worker cycle for every user
          });
        } catch (err) {
          const status = (err as { statusCode?: number }).statusCode;
          if (status === 404 || status === 410) await removeSubscription(db, userId, s.endpoint);
          else console.error(`[push] user ${userId} send failed: ${status ?? (errorText(err))}`);
        }
      }),
    );
  } catch (err) {
    console.error(`[push] user ${userId}: ${errorText(err)}`);
  }
}

/**
 * Marks `column` as sent for `day` on every subscription not yet marked, and returns those: the atomic claim that
 * keeps two runs (or two replicas) from sending the same alert twice. `since`: a mark from that day on counts as sent.
 * ponytail: claimed before sending, so a failed send isn't retried that day; add a retry if alerts must not be lost.
 */
async function claim(db: Db, userId: number, column: "lastRecoveryDay" | "lastSyncAlertDay", day: string, since = day): Promise<Sub[]> {
  const col = pushSubscriptions[column];
  return db
    .update(pushSubscriptions)
    .set({ [column]: day })
    .where(and(eq(pushSubscriptions.userId, userId), or(isNull(col), lt(col, since))))
    .returning({ endpoint: pushSubscriptions.endpoint, p256dh: pushSubscriptions.p256dh, auth: pushSubscriptions.auth });
}

/** After a run: "Recovery ready" once per local day, when today's recovery score exists. */
export async function notifyRecovery(db: Db, userId: number, now = Math.floor(Date.now() / 1000)) {
  if (!getConfig().vapid) return;
  try {
    const tz = await userTimeZone(db, userId);
    if (!tz || isQuiet(now, tz)) return; // the worker asks again every cycle
    const day = localDay(now, tz);
    const score = await recoveryOn(db, userId, day);
    if (score == null) return;
    const subs = await claim(db, userId, "lastRecoveryDay", day);
    if (!subs.length) return;
    const value = Math.round(score);
    await sendPush(db, userId, { title: "Recovery ready", body: `${value}%: ${BAND_WORD[recoveryBand(value)]}`, url: "/recovery", tag: "recovery" }, subs);
  } catch (err) {
    console.error(`[push] user ${userId} recovery alert: ${errorText(err)}`);
  }
}

/**
 * When Google access is lost: "Pulse can't sync", once per local day. `lostAt`: when, so an alert for it already sent
 * on an earlier day isn't repeated.
 */
export async function notifySyncProblem(db: Db, userId: number, now = Math.floor(Date.now() / 1000), lostAt = now) {
  if (!getConfig().vapid) return;
  try {
    const tz = (await userTimeZone(db, userId)) ?? "UTC";
    if (isQuiet(now, tz)) return; // notifyLostAccess sends it in the morning
    const subs = await claim(db, userId, "lastSyncAlertDay", localDay(now, tz), localDay(lostAt, tz));
    if (!subs.length) return;
    await sendPush(db, userId, { title: "Pulse can’t sync", body: "Google access was lost. Open Settings to reconnect.", url: "/settings", tag: "sync" }, subs);
  } catch (err) {
    console.error(`[push] user ${userId} sync alert: ${errorText(err)}`);
  }
}

/** Every worker cycle: the sync alert for access lost in the last day that quiet hours held back. */
export async function notifyLostAccess(db: Db, now = Math.floor(Date.now() / 1000)) {
  if (!getConfig().vapid) return;
  const lost = await db.select({ userId: oauthTokens.userId, at: oauthTokens.revokedAt }).from(oauthTokens).where(gt(oauthTokens.revokedAt, now - 86_400));
  for (const r of lost) await notifySyncProblem(db, r.userId, now, r.at!);
}

/**
 * After a run: "Your brief is ready" once per local day, at or after the time the user chose in Settings, once today's
 * Recovery exists. The tap opens the coach, which writes the brief then (/coach?brief=1), so nothing is spent on a
 * brief nobody opens.
 * ponytail: claimed before sending, so a failed send isn't retried that day.
 */
export async function notifyBrief(db: Db, userId: number, now = Math.floor(Date.now() / 1000)) {
  if (!getConfig().vapid) return;
  try {
    const [c] = await db.select({ minute: coachSettings.briefMinute, consent: coachSettings.consentAt }).from(coachSettings).where(eq(coachSettings.userId, userId));
    if (c?.minute == null || !c.consent || !(await coachAccess(db, userId))) return;
    const tz = await userTimeZone(db, userId);
    if (!tz || localMinutes(now, tz) < c.minute) return;
    const day = localDay(now, tz);
    const score = await recoveryOn(db, userId, day);
    if (score == null) return;
    const [claimed] = await db
      .update(coachSettings)
      .set({ lastBriefDay: day })
      .where(and(eq(coachSettings.userId, userId), or(isNull(coachSettings.lastBriefDay), lt(coachSettings.lastBriefDay, day))))
      .returning({ userId: coachSettings.userId });
    if (!claimed) return;
    const value = Math.round(score);
    await sendPush(db, userId, { title: "Your brief is ready", body: `Recovery ${value}%: ${BAND_WORD[recoveryBand(value)]}. Tap for today’s brief.`, url: "/coach?brief=1", tag: "brief" });
  } catch (err) {
    console.error(`[push] user ${userId} brief alert: ${errorText(err)}`);
  }
}
