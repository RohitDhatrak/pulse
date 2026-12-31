import { requestUser } from "@/server/auth";
import { errorText, getDb } from "@/server/db";
import { download, refuse } from "@/server/export";
import { everything, streamOf } from "@/server/exportAll";
import { ctxOf } from "@/server/queries/common";

/** Everything Pulse stores about the signed-in user as one JSON file, streamed. Not cut by "Count my data from". */
export async function GET(req: Request) {
  const user = await requestUser(req);
  if (!user) return refuse(401, "Signed out. Sign in again.");
  const ctx = await ctxOf(getDb(), user.userId);
  const body = streamOf(everything(ctx.db, ctx.userId), (e) => console.error(`[export] failed: ${errorText(e)}`));
  return download(ctx, "everything", "json", "application/json", body);
}
