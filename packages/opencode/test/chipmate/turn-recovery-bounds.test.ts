import { expect, spyOn } from "bun:test"
import { Effect, Exit } from "effect"
import { Database } from "@opencode-ai/core/database/database"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { SessionProjector } from "@opencode-ai/core/session/projector"
import { Session } from "../../src/session/session"
import { MessageV2 } from "../../src/session/message-v2"
import { MessageID, PartID } from "../../src/session/schema"
import { ProviderV2 } from "@opencode-ai/core/provider"
import { ModelV2 } from "@opencode-ai/core/model"
import { finish } from "../../src/chipmate/session/turn-recovery"
import { ChipMateCompactionStatus } from "../../src/chipmate/session/compaction-status"
import { ChipMateSessionPromptQueue } from "../../src/chipmate/session/prompt-queue"
import { testEffect } from "../lib/effect"

const it = testEffect(LayerNode.compile(LayerNode.group([Session.node, SessionProjector.node, Database.node])))

for (const queued of [false, true]) {
  it.instance(
    `${queued ? "队列内" : "直接执行"}失败只结束本轮，跳过旧正文并保留排队输入`,
    () =>
      Effect.gen(function* () {
        const sessions = yield* Session.Service
        const database = yield* Database.Service
        const chat = yield* sessions.create({ title: "失败收尾读取边界" })
        const model = { providerID: ProviderV2.ID.make("test"), modelID: ModelV2.ID.make("test") }
        const users: MessageV2.User[] = []
        const answers: MessageV2.Assistant[] = []
        const tools: MessageV2.ToolPart[] = []
        for (let index = 0; index < (queued ? 3 : 2); index++) {
          const user = yield* sessions.updateMessage({
            id: MessageID.ascending(),
            sessionID: chat.id,
            role: "user",
            time: { created: index * 2 + 1 },
            agent: "code",
            model,
          } satisfies MessageV2.User)
          users.push(user)
          yield* sessions.updatePart({
            id: PartID.ascending(),
            sessionID: chat.id,
            messageID: user.id,
            type: "text",
            text: "既有正文".repeat(10000),
          })
          const answer = yield* sessions.updateMessage({
            id: MessageID.ascending(),
            sessionID: chat.id,
            parentID: user.id,
            role: "assistant",
            time: { created: index * 2 + 2 },
            agent: "code",
            mode: "code",
            ...model,
            path: { cwd: "/tmp", root: "/tmp" },
            cost: 0,
            tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
          } satisfies MessageV2.Assistant)
          answers.push(answer)
          tools.push(
            yield* sessions.updatePart({
              id: PartID.ascending(),
              sessionID: chat.id,
              messageID: answer.id,
              type: "tool",
              tool: "bash",
              callID: `工具-${index}`,
              state: { status: "running", input: { command: "任务" }, time: { start: 1 } },
            } satisfies MessageV2.ToolPart),
          )
        }
        const marker = yield* sessions.updatePart(
          ChipMateCompactionStatus.create({ sessionID: chat.id, messageID: users[1]!.id, source: "manual" }),
        )
        const all = spyOn(sessions, "messages")
        const body = spyOn(MessageV2, "parts")
        try {
          const work = finish({ sessionID: chat.id, exit: Exit.fail(new Error("确定性故障")), sessions }).pipe(
            Effect.provideService(Database.Service, database),
          )
          if (queued) yield* ChipMateSessionPromptQueue.enqueue(chat.id, users[1]!.id, work, Effect.void)
          else yield* work
          expect(all).not.toHaveBeenCalled()
          expect(body).not.toHaveBeenCalled()
        } finally {
          all.mockRestore()
          body.mockRestore()
        }
        expect(ChipMateCompactionStatus.value(yield* sessions.getPart({ ...marker, partID: marker.id }))?.state).toBe(
          "failed",
        )
        for (const [index, tool] of tools.entries()) {
          expect(yield* sessions.getPart({ ...tool, partID: tool.id })).toMatchObject({
            state: { status: index === 1 ? "error" : "running" },
          })
          const answer = yield* MessageV2.get({ sessionID: chat.id, messageID: answers[index]!.id })
          expect(answer.info.role === "assistant" && answer.info.finish).toBe(index === 1 ? "error" : undefined)
        }
      }),
    { git: true },
  )
}
