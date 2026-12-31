import { fireEvent, render, screen, waitFor, within } from "@testing-library/react"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { LOG_KINDS, type LogKind } from "@/lib/log"
import type { LogAccess } from "@/server/log"
import type { LogVM } from "@/server/queries/log"
import { Log } from "./Log"

const h = vi.hoisted(() => ({ older: vi.fn(), log: vi.fn<(input: unknown) => Promise<{ ok: true; data: { demo: boolean } }>>(async () => ({ ok: true, data: { demo: true } })) }))
vi.mock("@/server/actions/log", () => ({ logEntry: h.log, deleteLogEntry: vi.fn() }))
vi.mock("@/server/actions/log-history", () => ({ olderLogEntries: h.older }))
vi.mock("next/navigation", async () => ({
  useRouter: () => ({ refresh: vi.fn() }),
  useSearchParams: (await import("@/components/shells/testing")).useLocationSearchParams,
}))
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }))

const all = (a: LogAccess) => Object.fromEntries(LOG_KINDS.map((k) => [k, a])) as Record<LogKind, LogAccess>
const vm = (o: Partial<LogVM> = {}): LogVM => ({
  kinds: LOG_KINDS.filter((k) => k !== "period" && k !== "ovulation"),
  access: all("demo"),
  waterToday: 750,
  recent: [],
  older: false,
  today: "2026-10-02",
  timeZone: "Asia/Kolkata",
  demo: true,
  ...o,
})
const tiles = () => within(screen.getByRole("list", { name: "Log" })).getAllByRole("button").map((b) => b.textContent)

beforeEach(() => window.history.replaceState(null, "", "/journal"))

describe("Log", () => {
  it("a male profile gets no cycle tiles; a female one does", () => {
    const { unmount } = render(<Log vm={vm()} />)
    expect(tiles()).toEqual(["750 mlWater", "Food", "Weight", "Mood", "Symptoms"])
    unmount()
    render(<Log vm={vm({ kinds: [...LOG_KINDS] })} />)
    expect(tiles()).toContain("Period")
    expect(tiles()).toContain("Ovulation")
  })

  it("water's quick add saves straight away and says it is demo", async () => {
    render(<Log vm={vm()} />)
    fireEvent.click(screen.getByRole("button", { name: /^Water/ }))
    expect(window.location.search).toBe("?log=water")
    expect(await screen.findByText("Demo: saved in Pulse only")).toBeInTheDocument()
    fireEvent.click(screen.getByRole("button", { name: "+250 ml" }))
    await waitFor(() => expect(h.log).toHaveBeenCalledWith(expect.objectContaining({ kind: "water", ml: 250 })))
  })

  it("a sheet whose write scope is missing offers Reconnect Google instead of a form", async () => {
    render(<Log vm={vm({ demo: false, access: { ...all("ok"), mood: "reconnect" } })} />)
    fireEvent.click(screen.getByRole("button", { name: "Mood" }))
    expect(await screen.findByRole("link", { name: "Reconnect Google" })).toHaveAttribute("href", "/oauth/start")
    expect(screen.queryByRole("button", { name: "Save" })).toBeNull()
  })

  it("older entries load a page at a time, even when the last 14 days are empty, with the year when it isn't this one", async () => {
    const entry = (id: string, ts: number) => ({ id, type: "hydration-log" as const, ts, day: "2025-12-01", title: "Water", detail: id, atGoogle: false })
    h.older.mockResolvedValueOnce({ ok: true, data: { entries: [entry("a", 1764570000)], more: true } }).mockResolvedValueOnce({ ok: true, data: { entries: [entry("b", 1764560000)], more: false } })
    render(<Log vm={vm({ older: true })} />)
    fireEvent.click(screen.getByRole("button", { name: "Show older entries" }))
    expect(await screen.findByText(/Dec 1, 2025/)).toBeInTheDocument()
    expect(h.older).toHaveBeenLastCalledWith(null)
    fireEvent.click(screen.getByRole("button", { name: "Show older entries" }))
    expect(await screen.findByText("b")).toBeInTheDocument()
    expect(h.older).toHaveBeenLastCalledWith({ ts: 1764570000, id: "a" })
    expect(screen.queryByRole("button", { name: "Show older entries" })).toBeNull()
  })
})
