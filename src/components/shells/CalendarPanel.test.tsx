import { fireEvent, render, screen, waitFor } from "@testing-library/react"
import { describe, expect, it, vi } from "vitest"
import { Dialog } from "@/components/ui/dialog"
import { CalendarPanel } from "./CalendarPanel"
import { ShellStatusProvider } from "./ShellStatus"

vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: vi.fn() }) }))
const load = vi.hoisted(() => vi.fn(async (): Promise<{ days: { day: string; recovery: number; strain: null; sleep: null }[] }> => ({ days: [] })))
vi.mock("@/server/actions/calendar", () => ({ loadCalendarMonth: load }))

const panel = (selected: string, onSelect = vi.fn()) => {
  render(
    <ShellStatusProvider value={{ mode: "demo", sync: { state: "ok", lastSuccessAt: 1 }, connection: "connected", today: "2026-10-03", firstDay: "2026-04-06" }}>
      <Dialog open>
        <CalendarPanel selected={selected} context="recovery" onSelect={onSelect} />
      </Dialog>
    </ShellStatusProvider>
  )
  return onSelect
}

describe("CalendarPanel Today", () => {
  it("a past day offers Back to today, which selects today, and rings today", () => {
    const onSelect = panel("2026-10-01")
    expect(screen.getByRole("button", { name: /^Today, / })).toBeInTheDocument()
    fireEvent.click(screen.getByRole("button", { name: "Back to today" }))
    expect(onSelect).toHaveBeenCalledExactlyOnceWith("2026-10-03")
  })

  it("on today it is hidden until another month is shown", () => {
    panel("2026-10-03")
    expect(screen.queryByRole("button", { name: "Back to today" })).toBeNull()
    fireEvent.click(screen.getByRole("button", { name: "Previous month" }))
    expect(screen.getByRole("button", { name: "Back to today" })).toBeInTheDocument()
  })
})

it("opening it again loads the month again, so new scores show", async () => {
  const at = (open: boolean) => (
    <ShellStatusProvider value={{ mode: "demo", sync: { state: "ok", lastSuccessAt: 1 }, connection: "connected", today: "2026-10-03", firstDay: "2026-04-06" }}>
      <Dialog open={open}>
        <CalendarPanel selected="2026-10-03" context="recovery" onSelect={vi.fn()} />
      </Dialog>
    </ShellStatusProvider>
  )
  load.mockClear()
  const { rerender } = render(at(true))
  await waitFor(() => expect(load).toHaveBeenCalledTimes(1))
  rerender(at(false))
  await waitFor(() => expect(screen.queryByRole("grid")).toBeNull())
  load.mockResolvedValueOnce({ days: [{ day: "2026-10-02", recovery: 71, strain: null, sleep: null }] })
  rerender(at(true))
  expect(await screen.findByRole("button", { name: /Oct.* 2.*Recovery 71%/ })).toBeInTheDocument()
  expect(load).toHaveBeenCalledTimes(2)
})
