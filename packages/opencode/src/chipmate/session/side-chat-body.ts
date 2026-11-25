import { Effect } from "effect"
import { MessageV2 } from "@/session/message-v2"
import type { MessageID, PartID, SessionID } from "@/session/schema"
import type { NotFoundError } from "@/storage/storage"
import { getSnapshot } from "./side-chat-history"

export function readInheritedBody(input: {
  sessionID: SessionID
  messageID: MessageID
  partID: PartID
  format?: "text" | "json" | "parts"
  offset: number
  limit: number
}, missing: NotFoundError) {
  return Effect.gen(function* () {
    if (!(yield* getSnapshot(input.sessionID))) return yield* Effect.fail(missing)
    const message = yield* MessageV2.get(input)
    const { offset } = input
    if (input.format === "parts") {
      const total = message.parts.length
      const end = offset + Math.min(input.limit, 32)
      return { text: JSON.stringify(message.parts.slice(offset, end)), total, offset, next: end < total ? end : null }
    }
    const part = message.parts.find(({ id }) => id === input.partID)
    if (!part) return yield* Effect.fail(missing)
    const { id, messageID, sessionID, ...data } = part
    const raw = input.format === "text" && "text" in data ? data.text : JSON.stringify(data)
    const characters = Array.from(raw)
    const end = offset + input.limit
    return { text: characters.slice(offset, end).join(""), total: characters.length, offset,
      next: end < characters.length ? end : null }
  })
}
