import type { ExtensionMessage, Message } from "../types/messages"
import { Identifier } from "../utils/id"

type Entry = { id: string; error?: Message["error"] }
type Error = NonNullable<Message["error"]>

export function errorIDs(messages: Entry[]) {
  return messages.filter((msg) => !!msg.error).map((msg) => msg.id)
}

export function visibleError(messages: Entry[], hidden: (id: string) => boolean): Error | undefined {
  return messages.find((msg) => msg.error && msg.error.name !== "MessageAbortedError" && !hidden(msg.id))?.error
}

export function sessionErrorMessage(
  event: Extract<ExtensionMessage, { type: "sessionError" }>,
  sessionID: string | undefined,
  messages: readonly Message[],
  active?: string,
): Message | undefined {
  if (!sessionID || event.error?.name === "MessageAbortedError") return
  return {
    id: Identifier.ascending("message"),
    sessionID,
    role: "assistant",
    createdAt: new Date().toISOString(),
    parentID: event.messageID ?? active ?? messages.findLast((message) => message.role === "user")?.id,
    error: event.error,
  }
}
