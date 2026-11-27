import { syncWorkflowHistory } from "../../src/chipmate/session/workflow-history"
import { expect } from "bun:test"
import { Effect } from "effect"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { Database } from "@opencode-ai/core/database/database"
import { SessionProjector } from "@opencode-ai/core/session/projector"
import { MessageTable, PartTable } from "@opencode-ai/core/session/sql"
import { Session } from "../../src/session/session"
import { MessageV2 } from "../../src/session/message-v2"
import { MessageID, PartID } from "../../src/session/schema"
import { ProviderV2 } from "@opencode-ai/core/provider"
import { ModelV2 } from "@opencode-ai/core/model"
import { seedProject } from "../fixture/fixture"
import { testEffect } from "../lib/effect"

type Stored<T> = T extends unknown ? Omit<T, "id" | "sessionID" | "messageID"> : never

const it = testEffect(LayerNode.compile(LayerNode.group([Session.node, SessionProjector.node, Database.node])))

for (const count of [1000, 10000, 50000]) it.instance(
  `固定有效上下文，${count} 条历史最近页保持有界`,
  () =>
    Effect.gen(function* () {
      yield* seedProject
      const sessions = yield* Session.Service
      const session = yield* sessions.create({ title: "历史分页资源回归" })
      const { db } = yield* Database.Service
      const providerID = ProviderV2.ID.make("test")
      const modelID = ModelV2.ID.make("test")
      const ids = Array.from({ length: count + 2 }, () => MessageID.ascending())
      for (const [index, id] of ids.entries()) {
        const data: Stored<MessageV2.Info> =
          index === count + 1
            ? {
                role: "assistant",
                time: { created: index, completed: index },
                parentID: ids[count]!,
                modelID,
                providerID,
                mode: "code",
                agent: "code",
                path: { cwd: "/tmp", root: "/tmp" },
                cost: 0,
                tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
                summary: true,
                finish: "stop",
              }
            : { role: "user", time: { created: index }, agent: "code", model: { providerID, modelID } }
        yield* db
          .insert(MessageTable)
          .values({ id, session_id: session.id, time_created: index, data })
          .run()
          .pipe(Effect.orDie)
        const contents: Stored<MessageV2.Part> =
          index === count
            ? { type: "compaction", auto: true }
            : { type: "text", text: index === count + 1 ? "压缩摘要" : "旧工具输出及历史正文".repeat(32) }
        const part: typeof PartTable.$inferInsert = {
          id: PartID.ascending(),
          message_id: id,
          session_id: session.id,
          time_created: index,
          data: contents,
        }
        yield* db.insert(PartTable).values(part).run().pipe(Effect.orDie)
      }
      const started = performance.now()
      yield* syncWorkflowHistory(session.id)
      const bounded = yield* MessageV2.stream(session.id, true)
      expect(bounded.map((item) => item.info.id)).toEqual([ids[count + 1]!, ids[count]!])
      const page = yield* MessageV2.page({ sessionID: session.id, limit: 80, bodyLimit: 32768 })
      expect(page.items).toHaveLength(80)
      expect(page.more).toBe(true)
      expect(JSON.stringify(bounded).length).toBeLessThan(4096)
      console.log(JSON.stringify({ 历史条数: count, 有效消息数: bounded.length, 最近页条数: page.items.length, 读取耗时毫秒: performance.now() - started, 堆字节: process.memoryUsage().heapUsed, 进程RSS字节: process.memoryUsage().rss, 边界: "真实 SQLite 读取测试进程，包含夹具构造；不作为 VS Code 内存预算验收" }))
    }),
  { git: true },
)
