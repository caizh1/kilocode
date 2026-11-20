import { describe, expect } from "bun:test"
import { Effect } from "effect"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { CrossSpawnSpawner } from "@opencode-ai/core/cross-spawn-spawner"
import { Database } from "@opencode-ai/core/database/database"
import { SessionProjector } from "@opencode-ai/core/session/projector"
import { ProviderV2 } from "@opencode-ai/core/provider"
import { ModelV2 } from "@opencode-ai/core/model"
import { readRecallPage, readRecallPart } from "@/chipmate/session/recall-page"
import { MessageID, PartID } from "@/session/schema"
import { Session } from "@/session/session"
import { provideTmpdirInstance } from "../../fixture/fixture"
import { testEffect } from "../../lib/effect"

const it = testEffect(LayerNode.compile(LayerNode.group([Session.node, SessionProjector.node, Database.node, CrossSpawnSpawner.node])))
const budget = { maxBytes: 8 * 1024, maxLines: 50 }

const add = Effect.fn("测试写入历史轮次")(function* (session: Session.Info, text: string, time: number) {
  const sessions = yield* Session.Service
  const message = yield* sessions.updateMessage({
    id: MessageID.ascending(), sessionID: session.id, role: "user",
    agent: "ask", model: { providerID: ProviderV2.ID.make("test"), modelID: ModelV2.ID.make("test") },
    time: { created: time },
  })
  return yield* sessions.updatePart({
    id: PartID.ascending(), messageID: message.id, sessionID: session.id, type: "text", text,
  })
})

describe("历史会话续读", () => {
  it.live("同一时间戳的多页历史可以完整读出，中间长正文可以继续展开", provideTmpdirInstance(() =>
    Effect.gen(function* () {
      const sessions = yield* Session.Service
      const session = yield* sessions.create({ title: "长会话验收" })
      const middle = `<&>棋🧩${"原始讨论".repeat(30_000)}最后的结论`
      const time = Date.now()
      const parts = yield* Effect.forEach(Array.from({ length: 12 }, (_, i) => i),
        (i) => add(session, i === 4 ? middle : `轮次 ${i}`, time))
      const read = (cursor?: string) => readRecallPage({
        session, cursor, turnLimit: 3, includeOutputs: false, maxOutputCharsPerItem: 600, budget,
      })
      const seen: string[] = []
      let page = yield* read()
      yield* add(session, "开始翻页之后的新消息", time + 1)
      for (let index = 0; index < 4; index++) {
        const data = JSON.parse(page.output.split("\n")[1]!)
        for (const item of data.items) seen.push(item.partID)
        if (index < 3) {
          expect(page.nextCursor).toBeTruthy()
          page = yield* read(page.nextCursor!)
        }
      }
      expect(page.complete).toBe(true)
      expect(seen).toEqual(parts.map((part) => part.id).reverse())

      const part = parts[4]!
      const input = { session, messageID: part.messageID, partID: part.id, limit: 1200, budget }
      const first = yield* readRecallPart({ ...input, offset: 0 })
      expect(JSON.parse(first.output).text).toStartWith("<&>棋🧩")
      const end = yield* readRecallPart({ ...input, offset: Array.from(middle).length - 5, revision: first.revision })
      expect(JSON.parse(end.output).text).toBe("最后的结论")
      expect(end.complete).toBe(true)

      yield* sessions.updatePart({ ...part, text: middle.replace("结论", "意见") })
      const changed = yield* Effect.exit(readRecallPart({ ...input, offset: first.nextOffset!, revision: first.revision }))
      expect(changed._tag).toBe("Failure")
      const restarted = yield* readRecallPart({ ...input, offset: 0, revision: first.revision })
      expect(restarted.revision).not.toBe(first.revision)
    })))

  it.live("超大单轮按照片段续读，页面预算不会丢掉后续片段", provideTmpdirInstance(() =>
    Effect.gen(function* () {
      const sessions = yield* Session.Service
      const session = yield* sessions.create({})
      const first = yield* add(session, "第一片段", Date.now())
      const later = yield* Effect.forEach(Array.from({ length: 43 }, (_, i) => i), (i) =>
        sessions.updatePart({ ...first, id: PartID.ascending(), text: `${i} ${"信息".repeat(150)}` }))
      const ids: string[] = []
      let cursor: string | undefined
      for (let page = 0; page < 45; page++) {
        const result = yield* readRecallPage({
          session, cursor, turnLimit: 1, includeOutputs: false, maxOutputCharsPerItem: 100, budget: { ...budget, maxBytes: 2400 },
        })
        expect(Buffer.byteLength(result.output)).toBeLessThanOrEqual(2400)
        const data = JSON.parse(result.output.split("\n")[1]!)
        ids.push(...data.items.map((item: { partID: string }) => item.partID))
        if (!result.nextCursor) break
        expect(result.nextCursor).not.toBe(cursor)
        cursor = result.nextCursor
      }
      expect(ids).toEqual([first, ...later].map((part) => part.id).reverse())
    })))

  it.live("工具输出按需读取且正文接口无法读取推理", provideTmpdirInstance((dir) =>
    Effect.gen(function* () {
      const sessions = yield* Session.Service
      const session = yield* sessions.create({})
      const request = yield* add(session, "检查构建记录", Date.now())
      const reply = yield* sessions.updateMessage({
        id: MessageID.ascending(), sessionID: session.id, role: "assistant", parentID: request.messageID,
        mode: "ask", agent: "ask", modelID: ModelV2.ID.make("test"), providerID: ProviderV2.ID.make("test"),
        path: { cwd: dir, root: dir }, cost: 0,
        tokens: { input: 1, output: 1, reasoning: 0, cache: { read: 0, write: 0 } },
        time: { created: Date.now() }, finish: "stop",
      })
      const part = yield* sessions.updatePart({
        id: PartID.ascending(), messageID: reply.id, sessionID: session.id, type: "tool",
        callID: "fixture", tool: "read",
        state: {
          status: "completed", input: { hidden: "私有工具参数" }, metadata: {}, title: "构建日志",
          output: "构建验证已通过", time: { start: 1, end: 2 },
        },
      })
      const thought = yield* sessions.updatePart({
        id: PartID.ascending(), messageID: reply.id, sessionID: session.id, type: "reasoning",
        text: "隐藏推理测试", time: { start: 1, end: 2 },
      })
      const defaults = { session, budget, turnLimit: 1, maxOutputCharsPerItem: 1000 }
      const compact = yield* readRecallPage({ ...defaults, includeOutputs: false })
      expect(compact.output).toContain('"outputOmitted":true')
      expect(compact.output).not.toContain("构建验证已通过")
      const detail = yield* readRecallPage({ ...defaults, includeOutputs: true })
      expect(detail.output).toContain("构建验证已通过")
      expect(detail.output).not.toContain("私有工具参数")
      const input = { session, messageID: reply.id, offset: 0, limit: 100, budget }
      expect(JSON.parse((yield* readRecallPart({ ...input, partID: part.id })).output).text).toBe("构建验证已通过")
      expect((yield* Effect.exit(readRecallPart({ ...input, partID: thought.id })))._tag).toBe("Failure")
      expect((yield* Effect.exit(readRecallPart({ ...input, messageID: request.messageID, partID: part.id })))._tag).toBe("Failure")
    })))

})
