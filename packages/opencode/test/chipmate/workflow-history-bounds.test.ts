import { eq } from "drizzle-orm"
import { readHistoryBody } from "../../src/chipmate/session/history-body"
import { syncWorkflowHistory } from "../../src/chipmate/session/workflow-history"
import { expect, spyOn } from "bun:test"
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

import * as Guard from "../../src/chipmate/skill/workflow-guard"

it.instance("继续恢复只投影最后声明及必要尾部，旧历史不逐页进入宿主", () => Effect.gen(function* () {
  yield* seedProject
  const sessions = yield* Session.Service
  const session = yield* sessions.create({ title: "继续恢复读取边界" })
  const { db } = yield* Database.Service
  const providerID = ProviderV2.ID.make("test")
  const modelID = ModelV2.ID.make("test")
  const ids = Array.from({ length: 604 }, () => MessageID.ascending())
  for (const [index, id] of ids.entries()) {
    const data: Stored<MessageV2.Info> = index === 601 ? {
      role: "assistant", time: { created: index, completed: index }, parentID: ids[600]!,
      modelID, providerID, mode: "code", agent: "code", path: { cwd: "/tmp", root: "/tmp" },
      cost: 0, tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } }, finish: "stop",
    } : { role: "user", time: { created: index }, agent: "code", model: { providerID, modelID } }
    yield* db.insert(MessageTable).values({ id, session_id: session.id, time_created: index, data }).run().pipe(Effect.orDie)
    const contents: Stored<MessageV2.Part> = index === 601 ? {
      type: "tool", tool: "declare_artifact", callID: "test-declaration", state: {
        status: "completed", input: {}, output: "已声明", title: "声明", metadata: { artifactDir: "artifacts/test" }, time: { start: index, end: index },
      },
    } : { type: "text", text: index === 0 ? "SBDD_JOB_REVISION=2026-08-chunked-v1" : index > 601 ? "继续" : "旧历史正文".repeat(1024) }
    yield* db.insert(PartTable).values({ id: PartID.ascending(), message_id: id, session_id: session.id, time_created: index, data: contents }).run().pipe(Effect.orDie)
  }
  const read = spyOn(db, "all")
  let reads = 0
  yield* syncWorkflowHistory(session.id).pipe(Effect.ensuring(Effect.sync(() => { reads = read.mock.calls.length; read.mockRestore() })))
  expect(Guard.root(session.id, [])).toBe("artifacts/test")
  expect(Guard.figures(session.id, [])).toBe(true)
  expect(reads).toBeLessThanOrEqual(8)
  // 非继续输入中断后，不得借旧声明错误恢复任务。
  const interruption: Stored<MessageV2.Part> = { type: "text", text: "另一个任务" }
  yield* db.update(PartTable).set({ data: interruption }).where(eq(PartTable.message_id, ids[602]!)).run().pipe(Effect.orDie)
  yield* syncWorkflowHistory(session.id)
  expect(Guard.root(session.id, [])).toBeUndefined()
}), { git: true })
