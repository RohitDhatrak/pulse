import { beforeEach, expect, it, vi } from "vitest";

const toast = vi.hoisted(() => vi.fn());
vi.mock("sonner", () => ({ toast }));
const { UnrecognizedActionError } = await import("next/dist/client/components/unrecognized-action-error");
const { failed, STALE } = await import("./action");

beforeEach(() => toast.mockReset());

it("an action the server no longer knows offers a reload instead of blaming the connection", () => {
  const stale = new UnrecognizedActionError('Server Action "abc" was not found on the server.');
  expect(failed("Couldn’t reach Pulse.")(stale)).toEqual({ ok: false, error: STALE });
  expect(toast).toHaveBeenCalledWith("New version available", expect.objectContaining({ id: "stale-build", duration: Infinity }));
});

it("a dropped connection keeps the caller's own message", () => {
  expect(failed("Couldn’t reach Pulse.")(new TypeError("Failed to fetch"))).toEqual({ ok: false, error: "Couldn’t reach Pulse." });
  expect(toast).not.toHaveBeenCalled();
});
