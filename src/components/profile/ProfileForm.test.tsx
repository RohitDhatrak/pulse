import { fireEvent, render, screen, waitFor } from "@testing-library/react"
import { describe, expect, it, vi } from "vitest"
import { ProfileForm, type ProfileDefaults } from "./ProfileForm"

const save = vi.hoisted(() => vi.fn())
vi.mock("@/server/actions/profile", () => ({ saveProfileAction: save }))
const toast = vi.hoisted(() => vi.fn())
vi.mock("sonner", () => ({ toast }))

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

describe("ProfileForm: a save that fails", () => {
  const submit = () => {
    fireEvent.change(screen.getByLabelText(/^Height/), { target: { value: "181" } })
    fireEvent.click(screen.getByRole("radio", { name: "Female" }))
    fireEvent.click(screen.getByRole("button", { name: "Save" }))
  }
  const kept = () => {
    expect(screen.getByLabelText(/^Height/)).toHaveValue(181)
    expect(screen.getByRole("radio", { name: "Female" })).toBeChecked()
  }

  it("a refused field keeps everything typed", async () => {
    save.mockResolvedValue({ ok: false, fields: { maxHr: "Between 100 and 240 bpm" } })
    render(<ProfileForm defaults={defaults} footer={() => <button>Save</button>} />)
    submit()
    expect(await screen.findByText("Between 100 and 240 bpm")).toBeInTheDocument()
    expect((save.mock.calls[0][1] as FormData).get("heightCm")).toBe("181")
    kept()
  })

  it("so does a page older than the server, which offers a reload", async () => {
    save.mockRejectedValue(Object.assign(new Error("not found on the server"), { name: "UnrecognizedActionError" }))
    render(<ProfileForm defaults={defaults} footer={() => <button>Save</button>} />)
    submit()
    expect(await screen.findByRole("alert")).toHaveTextContent("Pulse was updated.")
    await waitFor(() => expect(toast).toHaveBeenCalledWith("New version available", expect.anything()))
    kept()
  })
})

describe("TimeZoneCombobox in a sheet", () => {
  it("Escape closes the open list and never reaches the sheet's own listener on document", () => {
    const sheet = vi.fn()
    document.addEventListener("keydown", sheet, true)
    render(<ProfileForm defaults={defaults} footer={() => null} />)
    const zone = screen.getByRole("combobox", { name: "Time zone" })
    fireEvent.focus(zone)
    expect(zone).toHaveAttribute("aria-expanded", "true")
    fireEvent.keyDown(zone, { key: "Escape" })
    expect(zone).toHaveAttribute("aria-expanded", "false")
    expect(sheet).not.toHaveBeenCalled()
    fireEvent.keyDown(zone, { key: "Escape" })
    expect(sheet).toHaveBeenCalledOnce()
    document.removeEventListener("keydown", sheet, true)
  })
})
