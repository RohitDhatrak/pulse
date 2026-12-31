import { act, render } from "@testing-library/react"
import { expect, it, vi } from "vitest"
import { Coach } from "./Coach"

type Finish = (e: { message: unknown; isError: boolean; isAbort: boolean; isDisconnect: boolean }) => void
const h = vi.hoisted(() => ({ replace: vi.fn(), options: null as null | { onFinish: unknown } }))
vi.mock("next/navigation", () => ({ useRouter: () => ({ replace: h.replace, refresh: vi.fn(), push: vi.fn() }) }))
vi.mock("@/server/actions/coach", () => ({ deleteChatAction: vi.fn(), moreChatsAction: vi.fn() }))
vi.mock("@ai-sdk/react", () => ({
  useChat: (o: { onFinish: unknown }) => {
    h.options = o
    return { messages: [], sendMessage: vi.fn(), regenerate: vi.fn(), status: "ready", stop: vi.fn() }
  },
}))

it("a failed first answer stays on screen; a finished one opens the saved chat", () => {
  render(<Coach id="chat-0001" initial={[]} groups={[]} next={null} prefill="" auto={false} providerLabel="Mock" suggestions={[]} />)
  const finish = (isError: boolean) => act(() => (h.options!.onFinish as Finish)({ message: { id: "a", role: "assistant", parts: [] }, isError, isAbort: false, isDisconnect: false }))
  finish(true)
  expect(h.replace).not.toHaveBeenCalled()
  finish(false)
  expect(h.replace).toHaveBeenCalledWith("/coach?c=chat-0001", { scroll: false })
})
