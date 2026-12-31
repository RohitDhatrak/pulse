import { cleanup, fireEvent, render, screen } from "@testing-library/react"
import { afterEach, expect, it, vi } from "vitest"
import { LoginForm } from "./AuthForm"

const h = vi.hoisted(() => ({ email: vi.fn() }))
vi.mock("next/navigation", () => ({ useRouter: () => ({ replace: vi.fn(), refresh: vi.fn() }), useSearchParams: () => new URLSearchParams() }))
vi.mock("@/lib/auth-client", () => ({ authClient: { signIn: { email: h.email, username: h.email }, signUp: { email: vi.fn() } } }))
afterEach(cleanup)

it.each([
  [{ status: 401, code: "INVALID_EMAIL_OR_PASSWORD" }, /password is incorrect/, true],
  [{ status: 403, code: "INVALID_ORIGIN" }, /Open https:\/\/pulse\.example\.com/, false],
  [{ status: 500 }, /problem on its server/, false],
])("sign-in says what went wrong: %o", async (error, text, invalid) => {
  h.email.mockResolvedValue({ error })
  const { container } = render(<LoginForm appUrl="https://pulse.example.com" />)
  const inputs = container.querySelectorAll("input")
  fireEvent.change(inputs[0], { target: { value: "a@example.com" } })
  fireEvent.change(inputs[1], { target: { value: "some-password" } })
  fireEvent.submit(container.querySelector("form")!)
  expect((await screen.findByRole("alert")).textContent).toMatch(text)
  expect(inputs[1].getAttribute("aria-invalid")).toBe(invalid ? "true" : null)
})
