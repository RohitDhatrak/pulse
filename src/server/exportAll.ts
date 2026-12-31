// The full export (/export/all): everything stored about one user as one JSON object, written a batch at a time so
// years of samples never sit in memory. Every read filters on the user. Left out on purpose: sign-in and Google tokens,
// password hashes, sessions, the AI provider key, push subscriptions, and Google's raw pages and sync bookkeeping.
import { and, eq, getTableColumns, type SQL, sql } from "drizzle-orm";
import type { PgColumn, PgTable } from "drizzle-orm/pg-core";
import type { Db } from "./db";
import {
  avatars, coachChats, coachSettings, dailyMetrics, dailyScores, dailyValues, dashboardMetrics, exercises, healthRecords, hrDays, hrvDays, intradaySeries,
  journalEntries, journalTags, loggedEntries, profile, reports, sleepAwakenings, sleepSegments, sleepSessions, spo2Days, stepsDays, user,
} from "./db/schema";

type Row = Record<string, unknown>;
type UserTable = PgTable & { userId: PgColumn };

/** Every row of the user's in `table`, `size` at a time, walking the rest of its primary key. */
async function* batches(db: Db, userId: number, table: UserTable, keys: string[], size: number): AsyncGenerator<Row[]> {
  const columns = getTableColumns(table) as Record<string, PgColumn>;
  const order = keys.map((k) => columns[k]);
  const list = (parts: SQL[]) => sql.join(parts, sql`, `);
  let after: SQL | undefined;
  for (;;) {
    const page = (await db
      .select()
      .from(table)
      .where(and(eq(table.userId, userId), after))
      .orderBy(...order)
      .limit(size)) as Row[];
    if (page.length) yield page;
    if (page.length < size) return;
    const last = page.at(-1)!;
    after = sql`(${list(order.map((c) => sql`${c}`))}) > (${list(keys.map((k) => sql`${sql.param(last[k], columns[k])}`))})`;
  }
}

/** A day of samples (UTC day, second of that day) as it is read outside Pulse; `scale` undoes the stored tenths. */
const samples = (scale: number) => (r: Row) => ({
  utcDay: new Date((r.bucket as number) * 86_400_000).toISOString().slice(0, 10),
  seconds: r.offsets,
  values: scale === 1 ? r.values : (r.values as number[]).map((v) => v / scale),
});
const without = (...drop: string[]) => (r: Row) => Object.fromEntries(Object.entries(r).filter(([k]) => k !== "userId" && !drop.includes(k)));

/** One array per table: its name in the file, the table, its key after user_id, rows per read, and how a row is written. */
const SECTIONS: [name: string, table: UserTable, keys: string[], size: number, write?: (r: Row) => unknown][] = [
  ["dashboard", dashboardMetrics, ["key"], 500],
  ["journalBehaviours", journalTags, ["tag"], 500, without("seq")],
  ["journalEntries", journalEntries, ["day", "tag"], 5000],
  ["loggedEntries", loggedEntries, ["id"], 2000, without("googleName")],
  ["dailyMetrics", dailyMetrics, ["day"], 1000],
  ["dailyValues", dailyValues, ["day", "key"], 5000],
  ["sleepSessions", sleepSessions, ["id"], 1000],
  ["sleepStages", sleepSegments, ["sessionId", "startTs"], 5000],
  ["sleepShortAwakenings", sleepAwakenings, ["sessionId", "startTs"], 5000],
  ["workouts", exercises, ["id"], 1000],
  ["healthRecords", healthRecords, ["id"], 500],
  ["dailyScores", dailyScores, ["day"], 100],
  ["reports", reports, ["period"], 50],
  ["coachChats", coachChats, ["id"], 10],
  ["heartRateBpm", hrDays, ["bucket"], 10, samples(1)],
  ["stepsPerMinute", stepsDays, ["bucket"], 50, samples(1)],
  ["hrvMs", hrvDays, ["bucket"], 100, samples(10)],
  ["spo2Pct", spo2Days, ["bucket"], 100, samples(10)],
  ["intradaySeries", intradaySeries, ["day", "kind"], 100],
];

const NOTES = {
  times: "Fields ending in Ts or At are Unix seconds (UTC). A day is a local date in the profile's time zone.",
  samples: "heartRateBpm, stepsPerMinute, hrvMs and spo2Pct have one row per UTC day: seconds are counted from that day's midnight UTC and match values one to one.",
  scores: "dailyScores and intradaySeries hold Pulse's own results; strain is stored on a 0-100 scale and shown in the app on 0-21.",
  notIncluded: "Passwords, sign-in sessions, Google tokens, the AI provider key and notification subscriptions are never exported.",
};

/** The file's text in pieces, in order: account and profile first, then one array per section. */
export async function* everything(db: Db, userId: number, now = new Date()): AsyncGenerator<string> {
  const [[account], [who], [photo], [coach]] = await Promise.all([
    db.select({ name: user.name, username: user.username, email: user.email }).from(user).where(eq(user.id, userId)),
    db.select().from(profile).where(eq(profile.userId, userId)),
    db.select({ type: avatars.type, bytes: avatars.bytes }).from(avatars).where(eq(avatars.userId, userId)),
    db
      .select({ provider: coachSettings.provider, model: coachSettings.model, instructions: coachSettings.customInstructions, briefMinute: coachSettings.briefMinute })
      .from(coachSettings)
      .where(eq(coachSettings.userId, userId)),
  ]);
  const head = {
    exportedAt: now.toISOString(),
    notes: NOTES,
    account,
    photo: photo ? { type: photo.type, base64: photo.bytes.toString("base64") } : null,
    profile: who ? without()(who) : null,
    coachSettings: coach ?? null,
  };
  yield JSON.stringify(head).slice(0, -1);
  for (const [name, table, keys, size, write = without()] of SECTIONS) {
    yield `,\n${JSON.stringify(name)}:[`;
    let first = true;
    for await (const page of batches(db, userId, table, keys, size)) {
      yield (first ? "\n" : ",\n") + page.map((r) => JSON.stringify(write(r))).join(",\n");
      first = false;
    }
    yield "]";
  }
  yield "}\n";
}

/** The generator as a response body: the next batch is read only when the browser has taken the last one. */
export function streamOf(pieces: AsyncGenerator<string>, onError: (e: unknown) => void): ReadableStream<Uint8Array> {
  const enc = new TextEncoder();
  return new ReadableStream({
    async pull(c) {
      try {
        const { done, value } = await pieces.next();
        if (done) c.close();
        else c.enqueue(enc.encode(value));
      } catch (e) {
        // The download breaks off, so the browser reports it failed rather than keeping half a file.
        onError(e);
        c.error(e);
      }
    },
    async cancel() {
      await pieces.return(undefined);
    },
  });
}
