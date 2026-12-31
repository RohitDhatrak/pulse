import { fireEvent, render, screen, waitFor, within } from "@testing-library/react"
import { describe, expect, it, vi } from "vitest"
import type { SettingsVM } from "@/server/queries/types"
import { SettingsView } from "./SettingsView"

// The Disconnect button's server action touches the database; the view only needs its shape.
vi.mock("./actions", () => ({ disconnectGoogle: vi.fn() }))
vi.mock("@/server/actions/profile", () => ({ saveProfileAction: vi.fn() }))
const removeAvatar = vi.hoisted(() => vi.fn(async () => ({ ok: true, data: undefined })))
vi.mock("@/server/actions/avatar", () => ({ uploadAvatar: vi.fn(), removeAvatar }))
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: vi.fn() }), usePathname: () => "/settings", useSearchParams: () => new URLSearchParams() }))

const NOW = Date.parse("2026-10-02T10:00:00Z")
const base: SettingsVM = {
  mode: "google",
  source: { label: "Google Health", status: "connected" },
  import: null,
  dataFrom: { day: null, suggestion: null },
  sync: [
    { key: "heart-rate", label: "Heart rate", lastSuccessAt: NOW - 12 * 60_000, status: "ok", error: null },
    { key: "sleep", label: "Sleep", lastSuccessAt: NOW - 3 * 3600_000, status: "stale", error: null },
    { key: "steps", label: "Steps", lastSuccessAt: null, status: "error", error: "HTTP 429" },
  ],
  profile: { birthDate: "1990-01-01", age: 36, sex: "male", maxHr: 186, maxHrSource: "estimated", timeZone: "Asia/Kolkata", rezoned: false, heightCm: null },
  version: "0.1.0",
  scoringVersion: 2,
}
const account = { email: "me@example.com", avatar: null, customPhoto: false }
const source = () => screen.getByRole("region", { name: "Data source" })

describe("Settings view", () => {
  it("journey 9: not connected offers Connect Google to /oauth/start", () => {
    render(<SettingsView vm={{ ...base, source: { label: "Google Health", status: "not_connected" } }} now={NOW} account={account} />)
    expect(within(source()).getByText("Not connected")).toBeInTheDocument()
    expect(within(source()).getByRole("link", { name: "Connect Google" })).toHaveAttribute("href", "/oauth/start")
  })

  it("journey 9: importing shows backfill progress", () => {
    render(<SettingsView vm={{ ...base, import: { done: 42, total: 180 } }} now={NOW} account={account} />)
    expect(screen.getByText("Importing history… 42 of 180 days")).toBeInTheDocument()
    expect(screen.getByRole("progressbar", { name: "Import progress" })).toBeInTheDocument()
  })

  it("journey 10: revoked asks to reconnect", () => {
    render(<SettingsView vm={{ ...base, source: { label: "Google Health", status: "revoked" } }} now={NOW} account={account} />)
    expect(within(source()).getByText("Access revoked")).toBeInTheDocument()
    expect(within(source()).getByRole("link", { name: "Reconnect Google" })).toHaveAttribute("href", "/oauth/start")
  })

  it("a grant from before the write scopes asks for new permissions with Reconnect Google, and keeps syncing", () => {
    render(<SettingsView vm={{ ...base, source: { label: "Google Health", status: "connected", needsPermissions: true } }} now={NOW} account={account} />)
    const note = within(source()).getByRole("note", { name: "Pulse needs new permissions" })
    expect(within(note).getByRole("link", { name: "Reconnect Google" })).toHaveAttribute("href", "/oauth/start")
    expect(within(source()).getByRole("button", { name: "Sync now" })).toBeInTheDocument()
  })

  it("no paired device explains how to pair, and keeps Sync now and Disconnect", () => {
    render(<SettingsView vm={{ ...base, source: { label: "Google Health", status: "no_device" } }} now={NOW} account={account} />)
    expect(within(source()).getByText("No Fitbit device")).toBeInTheDocument()
    expect(within(source()).getByText(/Pair your Fitbit Air in the Google Health app/)).toBeInTheDocument()
    expect(within(source()).getByRole("button", { name: "Sync now" })).toBeInTheDocument()
    expect(within(source()).getByRole("button", { name: "Disconnect" })).toBeInTheDocument()
  })

  it("connected offers Sync now and Disconnect; failing types open the per-type list", () => {
    render(<SettingsView vm={base} now={NOW} account={account} />)
    expect(within(source()).getByRole("button", { name: "Sync now" })).toBeInTheDocument()
    expect(within(source()).getByRole("button", { name: "Disconnect" })).toBeInTheDocument()
    expect(within(source()).getByText("1 failing")).toBeInTheDocument()
    expect(source().querySelector("details")).toHaveAttribute("open")
    expect(screen.getByText("12 minutes ago")).toBeInTheDocument()
    expect(screen.getByText("HTTP 429")).toBeInTheDocument()
  })

  it("demo mode has no actions and names the switch; Settings is configuration only (About lives in More)", () => {
    render(<SettingsView vm={{ ...base, mode: "demo", source: { label: "Demo data", status: "demo" } }} now={NOW} account={account} />)
    expect(within(source()).queryByRole("link")).not.toBeInTheDocument()
    expect(screen.getByText(/DATA_SOURCE=google/)).toBeInTheDocument()
    expect(screen.queryByRole("region", { name: "About" })).not.toBeInTheDocument()
    expect(screen.getAllByRole("region").map((r) => r.getAttribute("aria-labelledby"))).toEqual(["account-title", "source-title", "data-from-title", "profile-title", "appearance-title"])
  })

  it("profile is editable and the account can sign out with a plain form post", () => {
    render(<SettingsView vm={base} now={NOW} account={account} />)
    const profile = screen.getByRole("region", { name: "Profile" })
    expect(within(profile).getByRole("button", { name: "Edit profile" })).toBeInTheDocument()
    expect(within(profile).getByText("Not set")).toBeInTheDocument()
    expect(within(screen.getByRole("region", { name: "Account" })).getByText("me@example.com")).toBeInTheDocument()
    const out = screen.getByRole("button", { name: "Sign out" })
    expect(out.closest("form")).toHaveAttribute("action", "/logout")
    expect(out.closest("form")).toHaveAttribute("method", "post")
  })

  it("Switch Google account is named for what it does", () => {
    render(<SettingsView vm={base} now={NOW} account={account} />)
    expect(within(source()).getByRole("button", { name: "Switch Google account" })).toBeInTheDocument()
    expect(screen.getAllByRole("button", { name: "Change password" })).toHaveLength(1)
  })

  it("only an uploaded photo can be removed", async () => {
    const { unmount } = render(<SettingsView vm={base} now={NOW} account={account} />)
    expect(screen.queryByRole("button", { name: "Remove photo" })).toBeNull()
    unmount()
    render(<SettingsView vm={base} now={NOW} account={{ ...account, avatar: "/avatar?v=1", customPhoto: true }} />)
    fireEvent.click(screen.getByRole("button", { name: "Remove photo" }))
    await waitFor(() => expect(removeAvatar).toHaveBeenCalledOnce())
  })

  it("Google's height is shown as Google's and never filled in as the user's own", async () => {
    render(<SettingsView vm={{ ...base, profile: { ...base.profile, heightCm: 178, heightFromGoogle: true } }} now={NOW} account={account} />)
    expect(screen.getByText(/178\s?cm, from Google/)).toBeInTheDocument()
    fireEvent.click(screen.getByRole("button", { name: "Edit profile" }))
    expect(await screen.findByLabelText(/^Height/)).toHaveValue(null)
    expect(screen.getByText("In cm. Leave blank to use Google’s 178 cm.")).toBeInTheDocument()
  })
})
