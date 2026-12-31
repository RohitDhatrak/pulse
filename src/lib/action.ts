import { toast } from "sonner"

/** What a form shows when its Server Action no longer exists because the server runs a newer build. */
export const STALE = "Pulse was updated. Reload to continue."

/** Whether a Server Action threw because this page is older than the server (Next's UnrecognizedActionError). */
export const isStaleAction = (e: unknown) => {
  const { name, message } = (e ?? {}) as { name?: string; message?: string }
  return name === "UnrecognizedActionError" || /failed[- ]to[- ]find[- ]server[- ]action/i.test(message ?? String(e))
}

/** Offers the new build. Never reloads by itself: what is typed on the page stays until the user chooses to. */
export const offerReload = () =>
  toast("New version available", { id: "stale-build", duration: Infinity, description: "Copy anything you haven’t saved before you reload.", action: { label: "Reload", onClick: () => location.reload() } })

/**
 * The `.catch` of every Server Action call: `error` when the server couldn't be reached, or, when this page is older
 * than the server, STALE with an offer to reload.
 */
export const failed =
  (error: string) =>
  (e: unknown): { ok: false; error: string } => {
    if (!isStaleAction(e)) return { ok: false, error }
    offerReload()
    return { ok: false, error: STALE }
  }
