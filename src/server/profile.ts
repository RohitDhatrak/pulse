// The person's profile (U19): one row per user, written by onboarding and Settings › Profile.
import { z } from "zod";
import { isTimeZone } from "@/lib/timeZone";
import { and, eq } from "drizzle-orm";
import { type Db, sql } from "./db";
import { dailyValues, profile } from "./db/schema";
import { wholeYears, addDays, type EarlierZone, localDay, type Zone, zoneAfterChange } from "./time";

export type Profile = {
  birthDate: string;
  sex: "male" | "female";
  maxHr: number;
  /** "set": the user's own; "estimated": 208 − 0.7 × age. */
  maxHrSource: "set" | "estimated";
  heightCm: number | null;
  /** IANA zone: the person's days start at local midnight there. */
  timeZone: string;
  /** Zones lived in before a change that applied "from today on"; `zoneOf` combines them. */
  earlierZones?: EarlierZone[] | null;
  /** "Count my data from": the first local day that counts, or null for all of it. */
  dataFrom?: string | null;
  /** A device-switch suggestion the user dismissed (its day), so it isn't offered again. */
  deviceSwitchDismissed?: string | null;
};

/** What onboarding and Settings submit. Ages 13 to 100: under 13 Google accounts are restricted anyway. */
export const ProfileInput = z.object({
  birthDate: z.iso.date().refine((d) => {
    const age = wholeYears(d, new Date().toISOString().slice(0, 10));
    return age >= 13 && age <= 100;
  }, "Enter a birth date between 13 and 100 years ago"),
  sex: z.enum(["male", "female"], "Choose one"),
  maxHr: z.coerce.number().int().min(100, "Between 100 and 240").max(240, "Between 100 and 240").nullable(),
  heightCm: z.coerce.number().min(100, "Between 100 and 250 cm").max(250, "Between 100 and 250 cm").nullable(),
  timeZone: z.string().refine(isTimeZone, "Choose a time zone"),
  /** What a new zone applies to: "today" (default) keeps earlier days as they were, "all" says it was always this one. */
  zoneFrom: z.enum(["today", "all"]).default("today"),
});
export type ProfileInput = z.input<typeof ProfileInput> & { maxHr: number | null; heightCm: number | null };

/** The profile's zone for day bounds: the current one, plus any lived in before. */
export const zoneOf = (p: { timeZone: string; earlierZones?: EarlierZone[] | null }): Zone =>
  p.earlierZones?.length ? { current: p.timeZone, earlier: p.earlierZones } : p.timeZone;

/**
 * The stored profile with max HR resolved, or null before onboarding. Max HR: the user's own wins; else Tanaka,
 * 208 - 0.7 * age. Not the top of Google's PEAK zone: Google sends a flat 220 there for everyone (seen 2026-10-05),
 * which put every zone and Strain's heart-rate reserve too high.
 */
export async function getProfile(db: Db, userId: number, today = new Date().toISOString().slice(0, 10)): Promise<Profile | null> {
  const [row] = await db.select().from(profile).where(eq(profile.userId, userId));
  if (!row) return null;
  const height = row.heightCm ?? (await googleHeight(db, userId));
  return {
    birthDate: row.birthDate,
    sex: row.sex,
    maxHr: row.maxHr ?? Math.round(208 - 0.7 * wholeYears(row.birthDate, today)),
    maxHrSource: row.maxHr !== null ? "set" : "estimated",
    // The user's own height wins; else the latest from Google (sync's `height` job).
    heightCm: height,
    timeZone: row.timeZone,
    earlierZones: row.earlierZones,
    dataFrom: row.dataFrom,
    deviceSwitchDismissed: row.deviceSwitchDismissed,
  };
}

/**
 * Sets (or with null, clears) "count my data from" and marks every stored day for recompute, so scores, baselines and
 * reports are rebuilt from that day (or from the first day again). Earlier data is never deleted. Returns true when it
 * changed. Needs a profile (onboarding first).
 */
export async function setDataFrom(db: Db, userId: number, day: string | null, now = Math.floor(Date.now() / 1000)): Promise<boolean> {
  const [before] = await db.select({ dataFrom: profile.dataFrom }).from(profile).where(eq(profile.userId, userId));
  if (!before || before.dataFrom === day) return false;
  await db.transaction(async (tx) => {
    await tx.update(profile).set({ dataFrom: day, updatedAt: now }).where(eq(profile.userId, userId));
    await tx.execute(sql`insert into intraday_dirty (user_id, day)
      select distinct user_id, day from daily_metrics where user_id = ${userId} on conflict do nothing`);
  });
  return true;
}

/** Hides the device-switch suggestion for `day` without changing anything else. */
export async function dismissDeviceSwitch(db: Db, userId: number, day: string): Promise<void> {
  await db.update(profile).set({ deviceSwitchDismissed: day }).where(eq(profile.userId, userId));
}

const googleHeight = async (db: Db, userId: number) => {
  const [r] = await db
    .select({ v: dailyValues.value })
    .from(dailyValues)
    .where(and(eq(dailyValues.userId, userId), eq(dailyValues.day, "latest"), eq(dailyValues.key, "height_cm")));
  return r?.v ?? null;
};

/**
 * Saves the profile. Age, sex, height and max HR feed every score, so changing one marks every day for recompute. A new
 * time zone applies from today on: only today and yesterday are marked, and earlier days keep their bounds. With
 * `zoneFrom: "all"` it replaces every zone before it and re-dates the stored sessions. Returns true when anything changed.
 */
export async function saveProfile(db: Db, userId: number, input: ProfileInput, now = Math.floor(Date.now() / 1000)): Promise<boolean> {
  const { zoneFrom = "today", ...fields } = input;
  const [before] = await db.select().from(profile).where(eq(profile.userId, userId));
  const all = zoneFrom === "all";
  const zone = !before || all ? fields.timeZone : zoneAfterChange(zoneOf(before), fields.timeZone, now);
  const earlierZones = typeof zone === "string" ? null : zone.earlier;
  const row = { ...fields, earlierZones, updatedAt: now };
  const same = before && before.birthDate === row.birthDate && before.sex === row.sex && before.maxHr === row.maxHr && before.heightCm === row.heightCm;
  const rezoned = !!before && all && (before.timeZone !== row.timeZone || !!before.earlierZones?.length);
  if (same && before.timeZone === row.timeZone && !rezoned) return false;
  const from = same && !rezoned ? addDays(localDay(now, zone), -1) : null;
  await db.transaction(async (tx) => {
    await tx.insert(profile).values({ userId, ...row }).onConflictDoUpdate({ target: profile.userId, set: row });
    if (rezoned) {
      const day = (ts: string) => sql`to_char(to_timestamp(${sql.identifier(ts)}) at time zone ${row.timeZone}, 'YYYY-MM-DD')::date`;
      await tx.execute(sql`update exercises set day = ${day("start_ts")} where user_id = ${userId}`);
      await tx.execute(sql`update health_records set day = ${day("ts")} where user_id = ${userId}`);
      // A sleep with Google's own offset is already on the day the person woke.
      await tx.execute(sql`update sleep_sessions set day = ${day("end_ts")} where user_id = ${userId} and utc_offset_s is null`);
    }
    await tx.execute(sql`insert into intraday_dirty (user_id, day)
      select distinct user_id, day from daily_metrics where user_id = ${userId} ${from ? sql`and day >= ${from}` : sql``} on conflict do nothing`);
    if (from) await tx.execute(sql`insert into intraday_dirty (user_id, day) values (${userId}, ${from}) on conflict do nothing`);
  });
  return true;
}

/** The user's zone alone (one cheap read), or null before onboarding. */
export async function userTimeZone(db: Db, userId: number): Promise<Zone | null> {
  const [r] = await db.select({ timeZone: profile.timeZone, earlierZones: profile.earlierZones }).from(profile).where(eq(profile.userId, userId));
  return r ? zoneOf(r) : null;
}
