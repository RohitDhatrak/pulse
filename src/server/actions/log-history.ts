"use server";
// Read-only Server Function for the Log's "Show older entries".
import { z } from "zod";
import { currentUser, SIGNED_OUT } from "../auth";
import { userCtx } from "../queries/common";
import { olderEntries } from "../queries/log";
import type { ActionResult } from "./journal";

const Cursor = z.object({ ts: z.number().int(), id: z.string().min(1).max(64) }).nullable();

/** The next page of logged entries after the last one shown (null: from the newest). */
export async function olderLogEntries(after: z.input<typeof Cursor>): Promise<ActionResult<Awaited<ReturnType<typeof olderEntries>>>> {
  const user = await currentUser();
  if (!user) return SIGNED_OUT;
  const r = Cursor.safeParse(after);
  if (!r.success) return { ok: false, error: "Invalid page" };
  return { ok: true, data: await olderEntries(await userCtx(user.userId), r.data) };
}
