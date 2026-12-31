"use client"

import * as React from "react"
import { useSearchParams } from "next/navigation"
import { LoaderCircle } from "lucide-react"
import { toast } from "sonner"
import { cn } from "@/lib/utils"
import { failed, isStaleAction, offerReload, STALE } from "@/lib/action"
import { TAG_GROUPS, tagIcon } from "@/lib/journal"
import { DAY, formatDay } from "@/lib/format"
import { haptic } from "@/lib/haptics"
import { dequeue, enqueue, queuedFor } from "@/lib/offline-queue"
import { addDays, parseDay } from "@/lib/url"
import { addCustomTag, loadCheckIn, saveJournalEntry } from "@/server/actions/journal"
import type { JournalVM } from "@/server/queries/types"
import { StatusChip } from "@/components/metrics/primitives"
import { ResponsiveSheet, SHEET_SECTION } from "@/components/shells/ResponsiveSheet"
import { SectionShell } from "@/components/shells/SectionShell"
import { closeSheet, openSheet } from "@/components/shells/SheetTrigger"
import { useShellCalendar, useShellStatus } from "@/components/shells/ShellStatus"
import { Alert, AlertDescription } from "@/components/ui/alert"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group"

const ITEM =
  "h-11 min-w-14 rounded-lg px-3 text-[13px] font-bold tracking-[0.1em] uppercase transition-[background-color,color] duration-150 ease-standard"
export const TAG_CLASS = "h-7 rounded-full px-3 text-[13px] font-semibold"

type Values = Record<string, number | undefined>

/**
 * The answers Save writes: each tag whose value differs from the saved one, as yes/no, or null where a
 * saved answer was cleared (the server deletes it, so it reads as "not answered", not "no").
 */
export function changedEntries(values: Values, saved: Record<string, number>): [string, boolean | null][] {
  return Object.entries(values)
    .filter(([t, v]) => v !== saved[t])
    .map(([t, v]) => [t, v === undefined ? null : v > 0])
}

export type CheckInProps = {
  /** "Mon, Sep 28". */
  dayLabel: string
  checkIn: JournalVM["checkIn"]
}

/** The Journal's check-in card (spec §7.11, journey 7). Its button opens the app-wide `CheckInSheet`. */
export function CheckIn({ dayLabel, checkIn }: CheckInProps) {
  const start = () => openSheet("checkin")
  // The section above is headed "Check-in", so the card is titled by its day, as History's rows are (SYM2).
  return (
    <SectionShell variant="card" title={dayLabel} fill>
      {checkIn.done ? (
        <div className="flex flex-1 flex-col gap-4">
          {/* Status and the day's behaviours on one wrapping line. */}
          <div className="flex flex-wrap items-center gap-2">
            <StatusChip tone="optimal">Checked in</StatusChip>
            {checkIn.yes.length > 0 && (
              <ul className="flex flex-wrap gap-2" aria-label="Behaviours logged">
                {checkIn.yes.map((y) => (
                  <li key={y.tag}>
                    <Badge variant="secondary" className={TAG_CLASS}>
                      {y.label}
                    </Badge>
                  </li>
                ))}
              </ul>
            )}
          </div>
          {/* Full width at the card's foot, as Check in and Home's card buttons are (SYM3). */}
          <Button aria-haspopup="dialog" data-sheet="checkin" variant="secondary" size="touch" className="mt-auto w-full" onClick={start}>
            Edit check-in
          </Button>
        </div>
      ) : (
        <div className="flex flex-1 flex-col gap-4">
          <p className="max-w-[65ch] text-[15px] leading-[22px] text-pretty text-foreground-secondary">
            Log what you did this evening. Pulse compares it with the next morning’s Recovery.
          </p>
          <Button aria-haspopup="dialog" data-sheet="checkin" size="touch" className="mt-auto w-full" onClick={start}>
            Check in
          </Button>
        </div>
      )}
    </SectionShell>
  )
}

type Loaded = { day: string } & Pick<JournalVM, "tags" | "checkIn">

/** The Yesterday / Today switch's value for `day`, or null for an older day (no switch). */
export function eveningOf(day: string, today: string): "yesterday" | "today" | null {
  return day === today ? "today" : day === addDays(today, -1) ? "yesterday" : null
}

/**
 * The check-in sheet (spec §7.11), mounted once in the app layout: `?checkin=1` opens it over whatever screen is
 * showing, and closing it (X, swipe, Save, Back) leaves that screen as it was (spec §11 UX2). The behaviours and
 * answers load when it opens. A check-in is about an evening: with a `?d=` it is that day's; without one the server
 * picks (yesterday evening before noon when yesterday has no check-in, else today), and a Yesterday / Today switch
 * changes it.
 */
export function CheckInSheet() {
  const { today } = useShellCalendar()
  const { userId } = useShellStatus()
  const params = useSearchParams()
  const wants = params.get("checkin") === "1"
  const explicit = params.get("d")
  const { d: day } = parseDay(explicit ?? undefined, today)
  const [open, setOpen] = React.useState(false)
  const [data, setData] = React.useState<Loaded | null>(null)
  // `day` null: let the server choose (no `?d=`).
  const [request, setRequest] = React.useState<{ day: string | null; n: number } | null>(null)
  const [loadError, setLoadError] = React.useState(false)
  const [values, setValues] = React.useState<Values>({})
  const [saving, setSaving] = React.useState(false)
  const [saveError, setSaveError] = React.useState(false)
  const [confirm, setConfirm] = React.useState(false)
  const [label, setLabel] = React.useState("")
  const [addError, setAddError] = React.useState<string | null>(null)
  const [adding, setAdding] = React.useState(false)
  const input = React.useRef<HTMLInputElement>(null)
  // Opened from a link, focus goes back to a visible check-in button on close (U18 O-02).
  const fallback = React.useRef<HTMLElement | null>(null)

  const tags = data?.tags ?? []
  const saved = data?.checkIn.entries ?? {}
  const dirty = Object.keys(values).some((t) => values[t] !== saved[t])
  /** Nothing answered and nothing to clear: saving would store nothing, so it isn't offered. */
  const empty = !!data && !dirty && Object.values(values).every((v) => v === undefined)
  // Unknown until the server has chosen the day (no `?d=`): no label rather than a guess.
  const shownDay = data?.day ?? (explicit ? day : null)
  const dayLabel = shownDay ? formatDay(shownDay, DAY.short) : ""
  const evening = data ? eveningOf(data.day, today) : null
  const switchTo = (to: string) => {
    if (!to || !data || to === evening) return
    setData(null)
    setValues({})
    setLoadError(false)
    setSaveError(false)
    setRequest((r) => ({ day: to === "today" ? today : addDays(today, -1), n: (r?.n ?? 0) + 1 }))
  }

  // Closing the sheet asks before discarding (Discard changes?); a reload or leaving the page asks the browser's way.
  React.useEffect(() => {
    if (!open || !dirty) return
    const warn = (e: BeforeUnloadEvent) => e.preventDefault()
    window.addEventListener("beforeunload", warn)
    return () => window.removeEventListener("beforeunload", warn)
  }, [open, dirty])

  React.useEffect(() => {
    if (!request) return
    let live = true
    loadCheckIn(request.day)
      .then((r) => {
        if (!live) return
        if (!r.ok) return setLoadError(true)
        // Answers still waiting on this device are newer than the server's.
        const entries = { ...r.data.checkIn.entries }
        for (const q of userId === undefined ? [] : queuedFor(userId, r.data.day)) {
          if (q.value === null) delete entries[q.tag]
          else entries[q.tag] = Number(q.value)
        }
        setData({ ...r.data, checkIn: { ...r.data.checkIn, entries } })
        setValues({ ...entries })
      })
      .catch((e) => {
        if (!live) return
        if (isStaleAction(e)) offerReload()
        setLoadError(true)
      })
    return () => {
      live = false
    }
  }, [request, userId])

  // The URL drives the sheet. Back with unsaved answers asks first; "Keep editing" pushes the entry again.
  const [seen, setSeen] = React.useState(false)
  if (wants !== seen) {
    setSeen(wants)
    if (wants && !open) {
      setData(null)
      setValues({})
      setLoadError(false)
      setSaveError(false)
      setAddError(null)
      setLabel("")
      setOpen(true)
      setRequest((r) => ({ day: explicit ? day : null, n: (r?.n ?? 0) + 1 }))
    } else if (!wants && open && !confirm) {
      if (dirty && !saving) setConfirm(true)
      else setOpen(false)
    }
  }

  React.useEffect(() => {
    if (!open) return
    fallback.current = Array.from(document.querySelectorAll<HTMLElement>("[data-sheet=checkin]")).find((e) => e.checkVisibility()) ?? null
  }, [open])

  const finish = () => {
    setConfirm(false)
    setOpen(false)
    closeSheet("checkin")
  }
  const retry = () => {
    setLoadError(false)
    setRequest((r) => r && { ...r, n: r.n + 1 })
  }
  const keepEditing = () => {
    setConfirm(false)
    if (!new URLSearchParams(window.location.search).has("checkin")) openSheet("checkin")
  }

  // An invalid name keeps focus on the field, so the error under it is read out and fixable in place.
  const invalid = (message: string) => {
    setAddError(message)
    input.current?.focus()
  }

  const close = (next: boolean) => {
    if (next) return
    if (dirty && !saving) return setConfirm(true)
    finish()
  }

  const save = async () => {
    if (!data) return
    setSaving(true)
    setSaveError(false)
    const changes = changedEntries(values, data.checkIn.entries)
    const items = changes.map(([tag, value]) => ({ day: data.day, tag, value }))
    // Queued before sending, so an older answer waiting on this device can never be sent after (over) these.
    const waiting = userId === undefined ? [] : queuedFor(userId, data.day)
    if (userId !== undefined) enqueue(userId, items)
    try {
      if (!navigator.onLine) throw new Error("offline")
      for (const item of items) {
        const r = await saveJournalEntry(item)
        if (!r.ok) {
          // Refused, not lost: the sheet still has the answers, and the queue goes back to what it held.
          if (userId !== undefined) {
            items.forEach((i) => dequeue(userId, i))
            enqueue(userId, waiting)
          }
          return setSaveError(true)
        }
        if (userId !== undefined) dequeue(userId, item)
      }
      haptic()
      finish()
      toast.success("Check-in saved")
    } catch (e) {
      // A Server Action throws when it can't reach the server, or when the server runs a newer build: what wasn't sent
      // stays queued on this device, and AppLifecycle sends it when the connection is back or the app reloads.
      const stale = isStaleAction(e)
      finish()
      toast("Saved on this device", { description: stale ? "It sends after you reload Pulse." : "It sends when you’re back online." })
      if (stale) offerReload()
    } finally {
      setSaving(false)
    }
  }

  const add = async (e: React.FormEvent) => {
    e.preventDefault()
    const name = label.trim()
    if (!name) return
    if (name.length > 32) return invalid("Use 32 characters or fewer.")
    if (tags.some((t) => t.label.toLowerCase() === name.toLowerCase())) return invalid("That behaviour already exists.")
    setAdding(true)
    const r = await addCustomTag({ label: name }).catch(failed("network"))
    setAdding(false)
    if (!r.ok) return invalid(r.error === STALE ? STALE : r.error.startsWith("Tag already exists") ? "That behaviour already exists." : r.error.startsWith("Too many") ? "You’ve reached the behaviour limit." : "Couldn’t add it. Try again.")
    setAddError(null)
    setLabel("")
    // A new behaviour starts as "Yes": you add one because you just did it.
    setData((d) => d && { ...d, tags: [...d.tags, { tag: r.data.tag, label: name, group: "custom", isDefault: false, hidden: false }] })
    setValues((v) => ({ ...v, [r.data.tag]: 1 }))
  }

  return (
    <>
      <ResponsiveSheet
        open={open}
        onOpenChange={close}
        title="Check in"
        description={dayLabel && `Evening of ${dayLabel}`}
        size="tall"
        fallbackFocus={fallback}
        footer={
          <>
            {saveError && (
              <Alert role="alert" className="border-0 bg-recovery-red/15 px-3 py-2">
                <AlertDescription className="text-recovery-red-text">Couldn’t save. Check your connection and try again.</AlertDescription>
              </Alert>
            )}
            {empty && <p className="text-center text-[13px] leading-[18px] text-muted-foreground">Answer at least one behaviour to save.</p>}
            <Button size="sheet" onClick={save} disabled={saving || !data || empty} aria-live="polite">
              {saving ? "Saving…" : "Save check-in"}
            </Button>
          </>
        }
      >
        {!data &&
          (loadError ? (
            <Alert role="alert" className="mt-2 border-0 bg-recovery-red/15 px-3 py-2">
              <AlertDescription className="flex items-center justify-between gap-3 text-recovery-red-text">
                Couldn’t load your check-in.
                <Button variant="secondary" size="touch" onClick={retry}>
                  Try again
                </Button>
              </AlertDescription>
            </Alert>
          ) : (
            <div role="status" aria-label="Loading" className="grid place-items-center py-16">
              <LoaderCircle aria-hidden className="size-5 animate-spin text-muted-foreground motion-reduce:animate-none" strokeWidth={2} />
            </div>
          ))}
        {evening && (
          // Morning check-ins are usually about last night: say which evening, and let it be switched before answering.
          <ToggleGroup
            type="single"
            value={evening}
            onValueChange={switchTo}
            disabled={dirty}
            spacing={0}
            aria-label="Which evening"
            className="mt-2 w-full gap-0.5 rounded-lg bg-muted p-0.5"
          >
            {(["yesterday", "today"] as const).map((v) => (
              <ToggleGroupItem
                key={v}
                value={v}
                className="h-10 flex-1 rounded-md! px-3 text-[13px] font-bold tracking-[0.1em] text-muted-foreground uppercase transition-[background-color,color] duration-150 ease-standard hover:bg-transparent hover:text-foreground data-[state=on]:bg-secondary data-[state=on]:text-foreground"
              >
                {v === "today" ? "Today" : "Yesterday"}
              </ToggleGroupItem>
            ))}
          </ToggleGroup>
        )}
        {data && TAG_GROUPS.map((g) => {
          const items = tags.filter((t) => t.group === g.key)
          if (!items.length && g.key !== "custom") return null
          return (
            <section key={g.key} aria-labelledby={`checkin-${g.key}`} className="mt-6 first:mt-2">
              <h3 id={`checkin-${g.key}`} className={SHEET_SECTION}>
                {g.title}
              </h3>
              <ul>
                {items.map((t) => {
                  const Icon = tagIcon(t.tag)
                  const v = values[t.tag]
                  return (
                    <li key={t.tag} className="flex min-h-14 items-center gap-3 border-b border-border">
                      <Icon aria-hidden className="size-5 shrink-0 text-muted-foreground" strokeWidth={1.75} />
                      <span className="min-w-0 flex-1 truncate text-[15px] leading-[22px]">{t.label}</span>
                      <ToggleGroup
                        type="single"
                        variant="outline"
                        spacing={1}
                        aria-label={t.label}
                        value={v === undefined ? "" : v > 0 ? "yes" : "no"}
                        onValueChange={(x) => setValues((s) => ({ ...s, [t.tag]: x === "yes" ? 1 : x === "no" ? 0 : undefined }))}
                      >
                        <ToggleGroupItem value="no" className={cn(ITEM, "data-[state=on]:border-foreground/50 data-[state=on]:bg-foreground/15 data-[state=on]:text-foreground")}>
                          No
                        </ToggleGroupItem>
                        <ToggleGroupItem
                          value="yes"
                          className={cn(ITEM, "data-[state=on]:border-foreground data-[state=on]:bg-foreground data-[state=on]:text-background")}
                        >
                          Yes
                        </ToggleGroupItem>
                      </ToggleGroup>
                    </li>
                  )
                })}
              </ul>
              {g.key === "custom" && (
                <form onSubmit={add} className="mt-4 space-y-2" noValidate>
                  <Label htmlFor="new-behaviour" className="text-[15px] leading-[22px] font-medium">
                    Add a behaviour
                  </Label>
                  <div className="flex gap-2">
                    <Input
                      ref={input}
                      id="new-behaviour"
                      name="behaviour"
                      enterKeyHint="done"
                      value={label}
                      onChange={(e) => {
                        setLabel(e.target.value)
                        setAddError(null)
                      }}
                      placeholder="e.g. Cold shower…"
                      autoComplete="off"
                      maxLength={32}
                      aria-invalid={!!addError}
                      aria-describedby={addError ? "new-behaviour-error" : undefined}
                      className="h-11 min-w-0 flex-1 text-base"
                    />
                    {/* "Add" fits beside the field on a phone; the name says what it adds (label in name). */}
                    <Button type="submit" variant="secondary" size="touch" disabled={adding || !label.trim()} aria-label={adding ? undefined : "Add behaviour"}>
                      {adding ? "Adding…" : "Add"}
                    </Button>
                  </div>
                  {addError && (
                    <p id="new-behaviour-error" role="alert" className="text-xs leading-4 font-medium text-recovery-red-text">
                      {addError}
                    </p>
                  )}
                </form>
              )}
            </section>
          )
        })}
      </ResponsiveSheet>

      <Dialog open={confirm} onOpenChange={(o) => !o && keepEditing()}>
        <DialogContent showCloseButton={false} className="ring-1 ring-border">
          <DialogHeader>
            <DialogTitle>Discard changes?</DialogTitle>
            <DialogDescription>Your check-in for {dayLabel} isn’t saved.</DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="secondary" size="touch" onClick={keepEditing}>
              Keep editing
            </Button>
            <Button
              variant="outline"
              size="touch"
              className="text-recovery-red-text"
              onClick={finish}
            >
              Discard
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  )
}

