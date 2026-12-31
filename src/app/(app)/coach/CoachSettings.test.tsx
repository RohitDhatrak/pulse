import { fireEvent, render, screen, waitFor } from "@testing-library/react"
import { expect, it, vi } from "vitest"
import { CoachSettings } from "./CoachSettings"

const prefs = vi.hoisted(() => vi.fn(async () => ({ ok: true, data: undefined })))
vi.mock("@/server/actions/coach", () => ({ deleteAllChatsAction: vi.fn(), removeProviderAction: vi.fn(), setConsentAction: vi.fn(), saveProviderAction: vi.fn(), setPreferencesAction: prefs }))
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: vi.fn() }) }))

it("the brief time saves once, when it is finished, and not when it is unchanged", async () => {
  const setup = { provider: "mock", model: "m", last4: null, consent: true, instructions: null, briefMinute: 420 }
  render(<CoachSettings setup={setup} providers={[{ id: "mock", label: "Mock", model: "m", needsKey: false, keyUrl: null } as never]} providerLabel="Mock" notifications />)
  const time = screen.getByLabelText(/^Morning brief/)
  fireEvent.blur(time)
  for (const value of ["01:00", "10:00", "10:30"]) fireEvent.change(time, { target: { value } })
  expect(prefs).not.toHaveBeenCalled()
  fireEvent.blur(time)
  await waitFor(() => expect(prefs).toHaveBeenCalledExactlyOnceWith({ briefMinute: 630 }))
})
