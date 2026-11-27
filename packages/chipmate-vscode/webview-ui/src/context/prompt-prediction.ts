import { createStore } from "solid-js/store"
import type { ExtensionMessage } from "../types/messages"

export function createCompletedSources(session: () => string | undefined) {
  const [sources, setSources] = createStore<Record<string, string | undefined>>({})
  return {
    source: () => sources[session() ?? ""],
    handle(message: ExtensionMessage) {
      if (message.type === "sessionStatus" && message.status !== "idle") setSources(message.sessionID, undefined)
      if (message.type === "sessionTurnClosed")
        setSources(message.sessionID, message.reason === "completed" ? message.sourceMessageID : undefined)
      if (message.type !== "messagesLoaded" || message.mode === "prepend") return
      const last = message.messages.at(-1)
      if (
        last?.role === "assistant" &&
        last.time?.completed &&
        !last.error &&
        !last.summary &&
        last.finish !== "tool-calls"
      )
        setSources(message.sessionID, last.id)
    },
  }
}
