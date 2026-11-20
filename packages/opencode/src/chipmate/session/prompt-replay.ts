import { MessageV2 } from "@/session/message-v2"
import type { MessageID, SessionID } from "@/session/schema"
import { Effect } from "effect"

const active = new Set<string>()

/** 异步提交的响应可能丢失。相同编号只触发一次处理，并使用已保存消息识别迟到的重放。 */
export function acceptPrompt<A, E, R>(sessionID: SessionID, messageID: MessageID, run: Effect.Effect<A, E, R>) {
  const key = `${sessionID}:${messageID}`
  return Effect.acquireUseRelease(
    Effect.sync(() => {
      if (active.has(key)) return false
      active.add(key)
      return true
    }),
    (owner) =>
      Effect.gen(function* () {
        if (!owner) return
        const saved = yield* MessageV2.get({ sessionID, messageID }).pipe(
          Effect.as(true),
          Effect.catchTag("NotFoundError", () => Effect.succeed(false)),
        )
        if (!saved) yield* run
      }),
    (owner) => Effect.sync(() => { if (owner) active.delete(key) }),
  )
}
