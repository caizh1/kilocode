import { readHistoryBody } from "../../src/chipmate/session/history-body"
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

it.instance("有效压缩边界外的旧附件不进入正文解析器", () => Effect.gen(function* () {
  yield* seedProject
  const session = yield* (yield* Session.Service).create({ title: "压缩边界正文隔离" })
  const { db } = yield* Database.Service
  const ids = Array.from({ length: 3 }, () => MessageID.ascending())
  const providerID = ProviderV2.ID.make("test")
  const modelID = ModelV2.ID.make("test")
  for (const [index, id] of ids.entries()) {
    const data: Stored<MessageV2.Info> = index === 2
      ? { role: "assistant", time: { created: index, completed: index }, parentID: ids[1]!, modelID, providerID, mode: "code", agent: "code", path: { cwd: "/tmp", root: "/tmp" }, cost: 0, tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } }, summary: true, finish: "stop" }
      : { role: "user", time: { created: index }, agent: "code", model: { providerID, modelID } }
    yield* db.insert(MessageTable).values({ id, session_id: session.id, time_created: index, data }).run().pipe(Effect.orDie)
    // 旧格式附件故意不能被当前 URL 解析器读取；有效摘要已替代它，读取新上下文不应触碰它。
    const part: Stored<MessageV2.Part> = index === 0 ? { type: "file", mime: "text/plain", url: "file://[", filename: "old.txt" }
      : index === 1 ? { type: "compaction", auto: true } : { type: "text", text: "完整有效摘要" }
    yield* db.insert(PartTable).values({ id: PartID.ascending(), message_id: id, session_id: session.id, time_created: index, data: part }).run().pipe(Effect.orDie)
  }
  const bounded = yield* MessageV2.stream(session.id, true)
  expect(bounded.map((message) => message.info.id)).toEqual([ids[2]!, ids[1]!])
  expect(bounded[0]?.parts[0]).toMatchObject({ type: "text", text: "完整有效摘要" })
}), { git: true })

it.instance(
  "有效历史读取在完成的压缩边界停止，完整历史仍可读取",
  () =>
    Effect.gen(function* () {
      yield* seedProject
      const sessions = yield* Session.Service
      const session = yield* sessions.create({ title: "历史分页资源回归" })
      const { db } = yield* Database.Service
      const providerID = ProviderV2.ID.make("test")
      const modelID = ModelV2.ID.make("test")
      const ids = Array.from({ length: 302 }, () => MessageID.ascending())
      for (const [index, id] of ids.entries()) {
        const data: Stored<MessageV2.Info> =
          index === 301
            ? {
                role: "assistant",
                time: { created: index, completed: index },
                parentID: ids[300]!,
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
          index === 300
            ? { type: "compaction", auto: true }
            : { type: "text", text: index === 301 ? "压缩摘要" : "旧历史正文".repeat(1024) }
        const part: typeof PartTable.$inferInsert = {
          id: PartID.ascending(),
          message_id: id,
          session_id: session.id,
          time_created: index,
          data: contents,
        }
        yield* db.insert(PartTable).values(part).run().pipe(Effect.orDie)
      }
      yield* syncWorkflowHistory(session.id)
      const bounded = yield* MessageV2.stream(session.id, true)
      expect(bounded.map((item) => item.info.id)).toEqual([ids[301]!, ids[300]!])
      const full = yield* MessageV2.stream(session.id)
      expect(full).toHaveLength(302)
      expect(yield* MessageV2.filterCompactedEffect(session.id)).toEqual(MessageV2.filterCompacted(full))
    }),
  { git: true },
)


it.instance("大正文在查询阶段折叠，分页重组与完整历史一致", () => Effect.gen(function* () {
  yield* seedProject
  const sessions = yield* Session.Service
  const session = yield* sessions.create({ title: "大正文分页回归" })
  const { db } = yield* Database.Service
  const messageID = MessageID.ascending()
  const partID = PartID.ascending()
  const data = { type: "text" as const, text: "中文与😀跨页内容\n".repeat(10000) }
  const user: Stored<MessageV2.Info> = { role: "user", time: { created: 1 }, agent: "code", model: { providerID: ProviderV2.ID.make("test"), modelID: ModelV2.ID.make("test") } }
  yield* db.insert(MessageTable).values({ id: messageID, session_id: session.id, time_created: 1, data: user }).run().pipe(Effect.orDie)
  yield* db.insert(PartTable).values({ id: partID, message_id: messageID, session_id: session.id, time_created: 1, data }).run().pipe(Effect.orDie)
  const bounded = yield* MessageV2.page({ sessionID: session.id, limit: 80, bodyLimit: 1024 })
  expect(JSON.stringify(bounded).length).toBeLessThan(2048)
  expect(bounded.items[0]?.parts[0]).toMatchObject({ type: "text", metadata: { chipmateBody: { type: "text" } } })
  let offset: number | null = 0
  let text = ""
  while (offset !== null) {
    const chunk: { text: string; total: number; offset: number; next: number | null } = yield* readHistoryBody({ sessionID: session.id, messageID, partID, offset, limit: 1024 })
    expect([...chunk.text].length).toBeLessThanOrEqual(1024)
    text += chunk.text
    offset = chunk.next
  }
  expect(JSON.parse(text)).toEqual(data)
  const plain = yield* readHistoryBody({ sessionID: session.id, messageID, partID, offset: 7, limit: 1024, format: "text" })
  expect(plain.text).toBe([...data.text].slice(7, 1031).join(""))
  expect(plain.total).toBe([...data.text].length)
  const full = yield* MessageV2.page({ sessionID: session.id, limit: 80 })
  expect(full.items[0]?.parts[0]).toMatchObject(data)
}), { git: true })

it.instance("单条消息的海量 parts 在查询阶段折叠，按需页读取不遗漏正文", () => Effect.gen(function* () {
  yield* seedProject
  const sessions = yield* Session.Service
  const session = yield* sessions.create({ title: "单消息分页回归" })
  const { db } = yield* Database.Service
  const messageID = MessageID.ascending()
  const user: Stored<MessageV2.Info> = { role: "user", time: { created: 1 }, agent: "code", model: { providerID: ProviderV2.ID.make("test"), modelID: ModelV2.ID.make("test") } }
  yield* db.insert(MessageTable).values({ id: messageID, session_id: session.id, time_created: 1, data: user }).run().pipe(Effect.orDie)
  const parts = Array.from({ length: 1000 }, (_, index) => ({ id: PartID.ascending(), message_id: messageID, session_id: session.id, time_created: index, data: { type: "text" as const, text: `完整正文 ${index}` } }))
  for (let index = 0; index < parts.length; index += 100) yield* db.insert(PartTable).values(parts.slice(index, index + 100)).run().pipe(Effect.orDie)
  const bounded = yield* MessageV2.page({ sessionID: session.id, limit: 80, bodyLimit: 1024 })
  expect(bounded.items[0]?.parts).toHaveLength(1)
  expect(bounded.items[0]?.parts[0]).toMatchObject({ metadata: { chipmateBody: { type: "message" } } })
  let offset: number | null = 0
  const seen: string[] = []
  while (offset !== null) {
    const page: { text: string; next: number | null } = yield* readHistoryBody({ sessionID: session.id, messageID, partID: parts[0]!.id, offset, limit: 32768, format: "parts" })
    const items = JSON.parse(page.text) as { text: string }[]
    expect(items.length).toBeLessThanOrEqual(32)
    seen.push(...items.map((part) => part.text))
    offset = page.next
  }
  expect(seen).toEqual(parts.map((part) => part.data.text))
  const full = yield* MessageV2.page({ sessionID: session.id, limit: 80 })
  expect(full.items[0]?.parts).toHaveLength(1000)
}), { git: true })
