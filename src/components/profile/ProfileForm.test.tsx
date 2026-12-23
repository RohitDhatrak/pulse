import { fireEvent, render, screen } from "@testing-library/react"
import { describe, expect, it, vi } from "vitest"
import { ProfileForm, type ProfileDefaults } from "./ProfileForm"

vi.mock("@/server/actions/profile", () => ({ saveProfileAction: vi.fn() }))

const defaults: ProfileDefaults = { birthDate: "1990-01-01", sex: "male", maxHr: null, heightCm: null, timeZone: "Asia/Kolkata" }
const choice = () => screen.queryByRole("group", { name: "Use this time zone" })

describe("ProfileForm: what a new time zone applies to", () => {
  it("asks only once the zone changed, and defaults to today", async () => {
    render(<ProfileForm defaults={defaults} footer={() => null} />)
    expect(choice()).toBeNull()
    const zone = screen.getByRole("combobox", { name: "Time zone" })
    fireEvent.focus(zone)
    fireEvent.change(zone, { target: { value: "New York" } })
    fireEvent.click((await screen.findAllByRole("option"))[0])
    expect(choice()).toBeInTheDocument()
    expect(screen.getByRole("radio", { name: "From today on" })).toBeChecked()
    expect(screen.getByRole("radio", { name: "For all my history" })).not.toBeChecked()
  })

  it("stays available after an earlier change, and never shows in onboarding", () => {
    const { unmount } = render(<ProfileForm defaults={{ ...defaults, rezoned: true }} footer={() => null} />)
    expect(choice()).toBeInTheDocument()
    unmount()
    render(<ProfileForm defaults={{ ...defaults, timeZone: null }} onboarding footer={() => null} />)
    expect(choice()).toBeNull()
  })
})
