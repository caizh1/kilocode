import { expect } from "bun:test"
import { eq } from "drizzle-orm"
import { Deferred, Effect, Scope } from "effect"
import { EventV2 } from "@opencode-ai/core/event"
import { Database } from "@opencode-ai/core/database/database"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { ProviderV2 } from "@opencode-ai/core/provider"
import { ModelV2 } from "@opencode-ai/core/model"
import { MessageTable } from "@opencode-ai/core/session/sql"
import { ChipMatePromptReceiptTable as Receipt } from "@opencode-ai/core/chipmate/session/prompt-receipt.sql"
import { MessageID } from "../../src/session/schema"
import { Session } from "../../src/session/session"
import { SessionProjector } from "@opencode-ai/core/session/projector"
import { promptSubmissionStatus, stopPromptSubmission, submitPrompt } from "../../src/chipmate/session/prompt-submission"
import { testEffect } from "../lib/effect"

const it = testEffect(LayerNode.compile(LayerNode.group([Session.node, SessionProjector.node, Database.node, EventV2.node])))

for (const boundary of ["派发前", "派发后", "旧版记录", "用户已追问", "失败后停止"] as const) {
  it.instance(`${boundary}中断后按同一消息编号核对执行与落盘`, () =>
    Effect.gen(function* () {
      const sessions = yield* Session.Service
      const database = yield* Database.Service
      const events = yield* EventV2.Service
      const scope = yield* Scope.Scope
      const session = yield* sessions.create({})
      const target = { sessionID: session.id, messageID: MessageID.ascending() }
      const payload = { test: "同一条提问" }
      const failed = yield* Deferred.make<void>()
      let dispatched = 0
      const initial = yield* submitPrompt(database.db, events, scope, target, payload, (submission) =>
        Effect.gen(function* () {
          yield* submission.commit(sessions.updateMessage({
            id: target.messageID, sessionID: target.sessionID, role: "user", agent: "code",
            model: { providerID: ProviderV2.ID.make("test"), modelID: ModelV2.ID.make("test") },
            time: { created: Date.now() },
          }).pipe(Effect.asVoid))
          if (boundary === "派发后") {
            expect(yield* submission.claimDispatch).toBe(true)
            dispatched++
          }
          return yield* Effect.die("验收注入的失败")
        }), () => Deferred.succeed(failed, undefined).pipe(Effect.asVoid))
      expect(initial.saved).toBe(true)
      yield* Deferred.await(failed)
      yield* Effect.yieldNow
      if (boundary === "旧版记录") {
        yield* database.db.update(Receipt).set({ dispatched: null })
          .where(eq(Receipt.message_id, target.messageID)).run().pipe(Effect.orDie)
      }
      const expected = [target.messageID]
      if (boundary === "用户已追问") {
        const id = MessageID.ascending()
        yield* sessions.updateMessage({ id, sessionID: target.sessionID, role: "user", agent: "code",
          model: { providerID: ProviderV2.ID.make("test"), modelID: ModelV2.ID.make("test") },
          time: { created: Date.now() + 1 },
        })
        expected.push(id)
      }
      const failedStatus = yield* promptSubmissionStatus(database.db, target)
      expect(failedStatus.state).toBe("failed")
      expect(failedStatus.recoverable).toBe(boundary === "派发前" || boundary === "失败后停止" ? true : undefined)
      if (boundary === "失败后停止") {
        expect(yield* stopPromptSubmission(database.db, target)).toEqual({ state: "stopped", saved: true })
      }
      const continued = yield* Deferred.make<void>()
      const retry = submitPrompt(database.db, events, scope, target, payload, (submission) =>
        Effect.gen(function* () {
          expect(submission.resumed).toBe(true)
          expect(yield* submission.claimDispatch).toBe(true)
          expect(yield* submission.claimDispatch).toBe(false)
          dispatched++
          yield* Deferred.succeed(continued, undefined)
        }), () => Effect.void)
      yield* Effect.all([retry, retry], { concurrency: "unbounded" })
      if (boundary === "派发前") yield* Deferred.await(continued)
      expect(dispatched).toBe(boundary === "派发前" || boundary === "派发后" ? 1 : 0)
      const messages = yield* database.db.select().from(MessageTable)
        .where(eq(MessageTable.session_id, target.sessionID)).all().pipe(Effect.orDie)
      expect(messages.map((message) => message.id).sort()).toEqual(expected.sort())
    }),
  )
}
