import { Deferred, Effect, Exit, Option, Scope } from "effect"
import type { Session } from "@/session/session"
import type { SessionPrompt } from "@/session/prompt"
import type { MessageID, SessionID } from "@/session/schema"
import type { MessageV2 } from "@/session/message-v2"
import { ChipMateSessionPromptQueue } from "./prompt-queue"

export type SideChatDelivery = (input: {
  target: Session.Info
  source: SessionID
  id: MessageID
  text: string
}) => Effect.Effect<boolean>

export function sideChatDelivery(input: {
  sessions: Session.Interface
  prompt: SessionPrompt.Interface["prompt"]
  scope: Scope.Scope
}): SideChatDelivery {
  return Effect.fn("SideChat.deliver")(
    function* ({ target, source, id, text }) {
      const active = ChipMateSessionPromptQueue.active(target.id)
      const cancellation = ChipMateSessionPromptQueue.cancellation(target.id)
      const model = yield* input.sessions.findMessage(
        target.id,
        ({ info }) => info.role === "user" && (!active || info.id === active),
      )
      const user = Option.getOrUndefined(model)?.info
      const accepted = yield* Deferred.make<boolean>()
      const submit = input
        .prompt({
          sessionID: target.id,
          messageID: id,
          ...(user?.role === "user" && { model: user.model, agent: user.agent, variant: user.model.variant }),
          parts: [{ type: "text", text: `来自侧聊\n\n${text}`, ignored: true, metadata: { sideChatSource: source, sideChatDelivery: "unconfirmed" } }],
          sideDelivery: { source, expected: active, cancellation, accepted },
        })
        .pipe(Effect.onExit((exit) => (Exit.isFailure(exit) ? Deferred.succeed(accepted, false) : Effect.void)))
      yield* Effect.acquireUseRelease(
        Effect.sync(() => ChipMateSessionPromptQueue.reserve(target.id, id)),
        () => submit,
        () => Effect.sync(() => ChipMateSessionPromptQueue.release(target.id, id)),
      ).pipe(Effect.forkIn(input.scope, { startImmediately: true }))
      return yield* Deferred.await(accepted)
    },
    Effect.catchTag("NotFoundError", () => Effect.succeed(false)),
  )
}

export function delivered(parts: MessageV2.Part[], source: SessionID) {
  return parts.some((part) => part.type === "text" && part.metadata?.sideChatSource === source)
}

// 精简或裁剪可能移除早于摘要的回传，按接收顺序补回本次请求。
export const withPendingSteering = Effect.fnUntraced(function* (
  messages: MessageV2.WithParts[], pending: ReadonlySet<MessageID>, target: SessionID, sessions: Session.Interface,
) {
  const entries: MessageV2.WithParts[] = []
  for (const id of [...pending]) {
    const entry = messages.find((item) => item.info.id === id) ??
      Option.getOrUndefined(yield* sessions.findMessage(target, (item) => item.info.id === id))
    if (!entry) return yield* Effect.die("侧聊回传消息无法恢复")
    // 轮次已接收但持久化回执仍在进行时，当前执行器也能读到正文。
    entries.push({ ...entry, parts: entry.parts.map((part) =>
      part.type === "text" && part.ignored && part.metadata?.sideChatDelivery === "unconfirmed"
        ? { ...part, ignored: false }
        : part,
    ) })
  }
  const ids = new Set(entries.map((item) => item.info.id))
  return [...messages.filter((item) => !ids.has(item.info.id)), ...entries]
})
