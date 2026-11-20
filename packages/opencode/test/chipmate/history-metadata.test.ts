import { expect } from "bun:test"
import { Effect } from "effect"
import { Database } from "@opencode-ai/core/database/database"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { SessionProjector } from "@opencode-ai/core/session/projector"
import { MessageTable, PartTable } from "@opencode-ai/core/session/sql"
import { Session } from "../../src/session/session"
import { MessageV2 } from "../../src/session/message-v2"
import { MessageID, PartID } from "../../src/session/schema"
import { ProviderV2 } from "@opencode-ai/core/provider"
import { ModelV2 } from "@opencode-ai/core/model"
import { lastUserAgent, planWrites } from "../../src/chipmate/session/history-metadata"
import { pruneHistory } from "../../src/chipmate/session/prune-history"
import { recentMessages } from "../../src/chipmate/branch-name"
import { testEffect } from "../lib/effect"

const it = testEffect(LayerNode.compile(LayerNode.group([Session.node, SessionProjector.node, Database.node])))

it.instance("手动压缩选择最后用户的 agent，无需解析旧附件，按时间和 ID 排序且隔离会话", () => Effect.gen(function* () {
  const sessions = yield* Session.Service
  const session = yield* sessions.create({ title: "压缩元数据回归" })
  const other = yield* sessions.create({ title: "另一会话" })
  const { db } = yield* Database.Service
  expect(yield* lastUserAgent(session.id)).toBeUndefined()
  const ids = [MessageID.ascending(), MessageID.ascending(), MessageID.ascending()]
  const model = { providerID: ProviderV2.ID.make("test"), modelID: ModelV2.ID.make("test") }
  for (const [index, id] of ids.entries()) {
    const sessionID = index === 2 ? other.id : session.id
    const data: Omit<MessageV2.User, "id" | "sessionID"> = { role: "user", time: { created: 1 }, agent: ["code", "architect", "other"][index]!, model }
    const part: Omit<MessageV2.FilePart, "id" | "messageID" | "sessionID"> = { type: "file", mime: "text/plain", filename: "old.txt", url: "file://[" }
    yield* db.insert(MessageTable).values({ id, session_id: sessionID, time_created: 1,
      data,
    }).run().pipe(Effect.orDie)
    yield* db.insert(PartTable).values({ id: PartID.ascending(), message_id: id, session_id: sessionID, time_created: 1,
      data: part,
    }).run().pipe(Effect.orDie)
  }
  expect(yield* lastUserAgent(session.id)).toBe("architect")
  expect(yield* lastUserAgent(other.id)).toBe("other")
}), { git: true })

it.instance("计划路径投影跨页不丢同消息内的写入，排除未完成与非规划 agent", () => Effect.gen(function* () {
  const sessions = yield* Session.Service
  const session = yield* sessions.create({ title: "计划路径分页回归" })
  const { db } = yield* Database.Service
  const id = MessageID.ascending()
  const user: Omit<MessageV2.User, "id" | "sessionID"> = { role: "user", time: { created: 1 }, agent: "custom-plan", model: { providerID: ProviderV2.ID.make("test"), modelID: ModelV2.ID.make("test") } }
  yield* db.insert(MessageTable).values({ id, session_id: session.id, time_created: 1, data: user }).run().pipe(Effect.orDie)
  for (let index = 0; index < 61; index++) {
    const data: Omit<MessageV2.ToolPart, "id" | "messageID" | "sessionID"> = { type: "tool", tool: "write", callID: `路径-${index}`, state: { status: "completed", input: { filePath: `.plans/plan-${index}.md` }, output: "不需要读取的工具正文".repeat(100), title: "完成", metadata: {}, time: { start: 1, end: 1 } } }
    yield* db.insert(PartTable).values({ id: PartID.ascending(), session_id: session.id, message_id: id, time_created: 1, data }).run().pipe(Effect.orDie)
  }
  const first = yield* planWrites({ sessionID: session.id, agent: "custom-plan" })
  const second = yield* planWrites({ sessionID: session.id, agent: "custom-plan", before: first.at(-1)! })
  expect(first).toHaveLength(50)
  expect(second).toHaveLength(11)
  expect([...first, ...second].map((row) => row.path)).toEqual(Array.from({ length: 61 }, (_, index) => `.plans/plan-${60 - index}.md`))
  expect(yield* planWrites({ sessionID: session.id, agent: "code" })).toEqual([])
  expect(JSON.stringify(first).length).toBeLessThan(10000)
}), { git: true })

it.instance("分支命名只投影用户文本，跨空输入页保留最近四条且不读取附件和工具输出", () => Effect.gen(function* () {
  const sessions = yield* Session.Service
  const session = yield* sessions.create({ title: "分支命名历史回归" })
  const { db } = yield* Database.Service
  const model = { providerID: ProviderV2.ID.make("test"), modelID: ModelV2.ID.make("test") }
  for (let index = 0; index < 60; index++) {
    const id = MessageID.ascending()
    const user: Omit<MessageV2.User, "id" | "sessionID"> = { role: "user", time: { created: index }, agent: "code", model }
    yield* db.insert(MessageTable).values({ id, session_id: session.id, time_created: index, data: user }).run().pipe(Effect.orDie)
    const body: Omit<MessageV2.TextPart, "id" | "messageID" | "sessionID"> = { type: "text", text: index === 59 ? "最后   任务" : `任务 ${index}`, synthetic: index >= 4 && index < 59 }
    const file: Omit<MessageV2.FilePart, "id" | "messageID" | "sessionID"> = { type: "file", mime: "text/plain", filename: "old.txt", url: "file://[" }
    for (const data of [body, file]) yield* db.insert(PartTable).values({ id: PartID.ascending(), message_id: id, session_id: session.id, time_created: index, data }).run().pipe(Effect.orDie)
  }
  expect(yield* recentMessages(session.id, "最后 任务")).toEqual(["任务 1", "任务 2", "任务 3", "最后   任务"])
  expect(yield* recentMessages(session.id, "新的任务")).toEqual(["任务 2", "任务 3", "最后   任务", "新的任务"])
}), { git: true })

it.instance("工具清理跨元数据页保持阈值，遇摘要停止且不解析更早的损坏附件", () => Effect.gen(function* () {
  const sessions = yield* Session.Service
  const session = yield* sessions.create({ title: "工具清理分页回归" })
  const { db } = yield* Database.Service
  const ids = Array.from({ length: 56 }, () => MessageID.ascending())
  const model = { providerID: ProviderV2.ID.make("test"), modelID: ModelV2.ID.make("test") }
  for (const [index, id] of ids.entries()) {
    const user: Omit<MessageV2.User, "id" | "sessionID"> = { role: "user", time: { created: index }, agent: "code", model }
    const assistant: Omit<MessageV2.Assistant, "id" | "sessionID"> = { role: "assistant", time: { created: index }, parentID: ids[0]!, ...model, agent: "code", mode: "code", path: { cwd: "/tmp", root: "/tmp" }, cost: 0, tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } }, finish: "stop", summary: index === 1 }
    yield* db.insert(MessageTable).values({ id, session_id: session.id, time_created: index, data: index === 1 || index === 2 ? assistant : user }).run().pipe(Effect.orDie)
    const part: Omit<MessageV2.FilePart, "id" | "messageID" | "sessionID"> | Omit<MessageV2.ToolPart, "id" | "messageID" | "sessionID"> = index === 0
      ? { type: "file", mime: "text/plain", filename: "old.txt", url: "file://[" }
      : { type: "tool", tool: "bash", callID: `工具-${index}`, state: { status: "completed", input: {}, output: "输出".repeat(200), title: "完成", metadata: {}, time: { start: index, end: index } } }
    if (index === 0 || index === 2) yield* db.insert(PartTable).values({ id: PartID.ascending(), message_id: id, session_id: session.id, time_created: index, data: part }).run().pipe(Effect.orDie)
  }
  const options = { sessionID: session.id, protect: 1, minimum: 1, protectedTools: ["skill"], updatePart: sessions.updatePart }
  const first = yield* pruneHistory(options)
  expect(first).toEqual({ count: 1, total: 100, pruned: 100 })
  const parts = yield* MessageV2.parts(ids[2]!)
  expect(parts[0]).toMatchObject({ type: "tool", state: { output: "输出".repeat(200), time: { compacted: expect.any(Number) } } })
  expect(yield* pruneHistory(options)).toEqual({ count: 0, total: 0, pruned: 0 })
}), { git: true })
