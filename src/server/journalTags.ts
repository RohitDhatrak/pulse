// The Journal's default behaviours, shared by both data sources.
import { and, eq, inArray } from "drizzle-orm";
import { type Db, rows, sql } from "./db";
import { intradayDirty, journalEntries, journalTags } from "./db/schema";

export const DEFAULT_JOURNAL_TAGS = [
  { tag: "alcohol", label: "Alcohol" },
  { tag: "late_caffeine", label: "Late caffeine" },
  { tag: "late_meal", label: "Late meal" },
  { tag: "screen_in_bed", label: "Screen in bed" },
  { tag: "meditation", label: "Meditation" },
  { tag: "stretching", label: "Stretching" },
  { tag: "sauna", label: "Sauna" },
  { tag: "travel", label: "Travel" },
  { tag: "illness", label: "Illness" },
] as const;

/** Inserts any missing default tag for the user; existing rows (and custom tags) are left alone. Returns rows inserted. */
export async function ensureDefaultTags(db: Db, userId: number): Promise<number> {
  const added = await db
    .insert(journalTags)
    .values(DEFAULT_JOURNAL_TAGS.map(({ tag, label }) => ({ userId, tag, label, isDefault: true })))
    .onConflictDoNothing()
    .returning({ tag: journalTags.tag });
  return added.length;
}

/** A custom tag's key: the label as snake_case ("Cold plunge" → "cold_plunge"), in any script; "" when it has no letter or digit. */
export const tagKey = (label: string) =>
  label
    .normalize("NFC")
    .toLowerCase()
    .replace(/[^\p{L}\p{M}\p{N}]+/gu, "_")
    .replace(/^_|_$/g, "");

/** Most tags (defaults included) a person can have. Insights bootstrap every tag on every recompute, so this bounds that work. */
export const MAX_TAGS = 60;

const labelsOf = (db: Db, userId: number) => db.select({ tag: journalTags.tag, label: journalTags.label }).from(journalTags).where(eq(journalTags.userId, userId));

/**
 * Adds a custom tag at the end of its group and returns its key, `base` when free. "exists" when a tag already reads the same, "full" at
 * MAX_TAGS. A key left behind by a renamed tag gets a number, so its old name can be used again.
 */
export async function addTag(db: Db, userId: number, base: string, label: string): Promise<{ tag: string } | "exists" | "full"> {
  const all = await labelsOf(db, userId);
  if (all.some((t) => tagKey(t.label) === tagKey(label))) return "exists";
  const taken = new Set(all.map((t) => t.tag));
  let tag = base;
  for (let i = 2; taken.has(tag); i++) tag = `${base}_${i}`;
  // The count check lives in the insert itself, so two concurrent adds can't both slip past the cap.
  const added = await rows<{ tag: string }>(
    db,
    sql`insert into journal_tags (user_id, tag, label, position)
      select ${userId}, ${tag}, ${label}, coalesce(max(position), 0) + 1 from journal_tags where user_id = ${userId}
      having count(*) < ${MAX_TAGS}
      on conflict do nothing returning tag`,
  );
  if (added.length) return { tag };
  const [{ n }] = await rows<{ n: number }>(db, sql`select count(*)::int as n from journal_tags where user_id = ${userId}`);
  return n >= MAX_TAGS ? "full" : "exists";
}

/** Renames a custom tag; its key, answers and place stay. "exists" when another tag already reads the same. */
export async function renameTag(db: Db, userId: number, tag: string, label: string): Promise<"renamed" | "exists" | "unknown"> {
  if ((await labelsOf(db, userId)).some((t) => t.tag !== tag && tagKey(t.label) === tagKey(label))) return "exists";
  const r = await db
    .update(journalTags)
    .set({ label })
    .where(and(eq(journalTags.userId, userId), eq(journalTags.tag, tag), eq(journalTags.isDefault, false)))
    .returning({ tag: journalTags.tag });
  return r.length ? "renamed" : "unknown";
}

/**
 * Deletes a custom tag and every answer to it. The last answered day is marked dirty: stage 2 rebuilds journal impact
 * and reports over every day, so one mark is enough. False for an unknown or default tag.
 */
export async function deleteTag(db: Db, userId: number, tag: string): Promise<boolean> {
  return db.transaction(async (tx) => {
    const r = await tx
      .delete(journalTags)
      .where(and(eq(journalTags.userId, userId), eq(journalTags.tag, tag), eq(journalTags.isDefault, false)))
      .returning({ tag: journalTags.tag });
    if (!r.length) return false;
    const gone = await tx
      .delete(journalEntries)
      .where(and(eq(journalEntries.userId, userId), eq(journalEntries.tag, tag)))
      .returning({ day: journalEntries.day });
    const day = gone.map((e) => e.day).sort().at(-1);
    if (day) await tx.insert(intradayDirty).values({ userId, day }).onConflictDoNothing();
    return true;
  });
}

/** Hides a tag from the check-in sheet or shows it again. Its answers are untouched. False for an unknown tag. */
export async function setTagHidden(db: Db, userId: number, tag: string, hidden: boolean): Promise<boolean> {
  const r = await db
    .update(journalTags)
    .set({ hidden })
    .where(and(eq(journalTags.userId, userId), eq(journalTags.tag, tag)))
    .returning({ tag: journalTags.tag });
  return r.length > 0;
}

/**
 * Orders `tags` (one check-in group, in its new order) by writing their positions 0..n-1. Other groups keep
 * theirs: groups render apart, so only the order inside a group matters. False, writing nothing, if any tag is unknown.
 */
export async function reorderTags(db: Db, userId: number, tags: string[]): Promise<boolean> {
  if (new Set(tags).size !== tags.length) return false;
  if (!tags.length) return true;
  const known = await db
    .select({ tag: journalTags.tag })
    .from(journalTags)
    .where(and(eq(journalTags.userId, userId), inArray(journalTags.tag, tags)));
  if (known.length !== tags.length) return false;
  await db.transaction(async (tx) => {
    for (const [i, t] of tags.entries()) {
      await tx.update(journalTags).set({ position: i }).where(and(eq(journalTags.userId, userId), eq(journalTags.tag, t)));
    }
  });
  return true;
}
