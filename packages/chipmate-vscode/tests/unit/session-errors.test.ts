import { describe, expect, it } from "bun:test"
import { errorIDs, sessionErrorMessage, visibleError } from "../../webview-ui/src/context/session-errors"
import type { Message } from "../../webview-ui/src/types/messages"

const base = {
  sessionID: "session",
  createdAt: "2026-01-01T00:00:00.000Z",
  time: { created: 1 },
}

const assistant = (id: string, error?: Message["error"]): Message => ({
  ...base,
  id,
  role: "assistant",
  error,
})

it("错误优先关联原请求，其次使用当前执行项，最后兼容旧服务端", () => {
  const event = { type: "sessionError" as const, error: { name: "UnknownError" }, messageID: "original" }
  const messages: Message[] = [{ ...base, id: "latest", role: "user" }]
  expect(sessionErrorMessage(event, "session", messages, "active")?.parentID).toBe("original")
  expect(sessionErrorMessage({ ...event, messageID: undefined }, "session", messages, "active")?.parentID).toBe("active")
  expect(sessionErrorMessage({ ...event, messageID: undefined }, "session", messages)?.parentID).toBe("latest")
  expect(sessionErrorMessage(event, undefined, messages)).toBeUndefined()
  expect(sessionErrorMessage({ ...event, error: { name: "MessageAbortedError" } }, "session", messages)).toBeUndefined()
})

describe("errorIDs", () => {
  it("returns only message IDs with errors", () => {
    const messages = [
      assistant("message_1"),
      assistant("message_2", { name: "ProviderError" }),
      assistant("message_3", { name: "RateLimitError" }),
    ]

    expect(errorIDs(messages)).toEqual(["message_2", "message_3"])
  })
})

describe("visibleError", () => {
  it("hides only selected error messages", () => {
    const hidden = new Set(["message_2"])
    const messages = [
      assistant("message_1"),
      assistant("message_2", { name: "ProviderError" }),
      assistant("message_3", { name: "RateLimitError" }),
    ]

    expect(visibleError(messages, (id) => hidden.has(id))).toEqual({ name: "RateLimitError" })
  })

  it("ignores aborted assistant messages", () => {
    const messages = [assistant("message_1", { name: "MessageAbortedError" })]

    expect(visibleError(messages, () => false)).toBeUndefined()
  })
})
