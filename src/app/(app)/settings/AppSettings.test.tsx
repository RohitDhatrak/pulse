import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { AppSettings, SignOutForm } from "./AppSettings"

const h = vi.hoisted(() => ({ disable: vi.fn(), refresh: vi.fn() }))
vi.mock("@/lib/push-client", () => ({ pushSupported: () => true, disablePush: h.disable, refreshPush: h.refresh, enablePush: vi.fn() }))
beforeEach(() => vi.stubGlobal("Notification", { permission: "granted" }))
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

it("sign out holds the browser's own post back until notifications are off", async () => {
  let off = () => {}
  h.disable.mockReturnValue(new Promise<void>((r) => (off = r)))
  const post = vi.spyOn(HTMLFormElement.prototype, "submit").mockImplementation(() => {})
  const { container } = render(<SignOutForm>Sign out</SignOutForm>)
  expect(fireEvent.submit(container.querySelector("form")!)).toBe(false) // default prevented, synchronously
  expect(post).not.toHaveBeenCalled()
  off()
  await waitFor(() => expect(post).toHaveBeenCalledOnce())
})

it.each([true, false])("notifications show on only when the server has them (%s)", async (stored) => {
  h.refresh.mockResolvedValue(stored)
  render(<AppSettings pushKey="k" />)
  expect((await screen.findByRole("switch")).getAttribute("aria-checked")).toBe(String(stored))
})
