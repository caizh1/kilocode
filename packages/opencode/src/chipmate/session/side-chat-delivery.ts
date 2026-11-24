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
          parts: [{ type: "text", text: `来自侧聊\n\n${text}`, metadata: { sideChatSource: source } }],
          sideDelivery: { source, expected: active, accepted },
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
