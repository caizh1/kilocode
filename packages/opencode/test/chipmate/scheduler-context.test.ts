import path from "node:path"
import { afterAll, expect, test } from "bun:test"
import { Effect } from "effect"
import { sql } from "drizzle-orm"
import { Database } from "@opencode-ai/core/database/database"
import { normalizeDefinition } from "@opencode-ai/core/chipmate/scheduler/session"
import type { ScheduledTask, SchedulerCommand, TaskDefinition } from "@opencode-ai/core/chipmate/scheduler/types"
import { Server } from "../../src/server/server"
import { makeStore } from "../../src/chipmate/scheduler/store"
import { disposeTestRuntime, tmpdir } from "../fixture/fixture"

afterAll(disposeTestRuntime)
const model = { providerID: "alibaba", modelID: "qwen-plus" }
const definition = (): TaskDefinition => ({
  name: "上下文检查",
  prompt: "执行上下文检查",
  agent: "ask",
  model,
  timezone: "Asia/Shanghai",
  timeoutMinutes: 60,
  schedule: { kind: "interval", minutes: 1, anchor: new Date(Date.now() + 60_000).toISOString() },
})
function response(delta: object, finish = "stop") {
  const chunk = (value: object) =>
    `data: ${JSON.stringify({ id: "验收", object: "chat.completion.chunk", choices: [value] })}\n\n`
  return new Response(
    chunk({ delta: { role: "assistant", ...delta } }) +
      chunk({ delta: {}, finish_reason: finish }) +
      "data: [DONE]\n\n",
    { headers: { "content-type": "text/event-stream" } },
  )
}
test("旧定义、客户端编辑和模式切换保留语义，快照不回写", async () => {
  const legacy = { ...definition(), sessionID: "ses_旧会话" }
  expect(normalizeDefinition(legacy).sessionMode).toBe("bound")
  expect(normalizeDefinition(definition(), legacy).sessionID).toBe(legacy.sessionID)
  expect(normalizeDefinition({ ...legacy, sessionMode: "new" }).sessionID).toBeUndefined()
  await using directory = await tmpdir()
  await Effect.runPromise(
    Effect.gen(function* () {
      const { db } = yield* Database.Service
      const store = makeStore(db)
      const scope = { key: "配置一", directory: directory.path }
      const task = (yield* store.command(scope, {
        action: "create",
        definition: legacy,
        key: "旧任务",
      })) as ScheduledTask
      yield* db.run(sql`UPDATE chipmate_scheduled_task SET definition=${JSON.stringify(legacy)} WHERE id=${task.id}`)
      expect((yield* store.tasks(scope))[0].sessionMode).toBe("bound")
      expect((yield* store.tasks(scope))[0].sessionID).toBe(legacy.sessionID)
      const queued = yield* store.command(scope, { action: "run_now", taskID: task.id, key: "原始快照" })
      const edited = (yield* store.command(scope, {
        action: "update",
        taskID: task.id,
        version: 1,
        definition: definition(),
      })) as ScheduledTask
      expect(edited.sessionMode).toBe("bound")
      expect(edited.sessionID).toBe(legacy.sessionID)
      const independent = (yield* store.command(scope, {
        action: "update",
        taskID: task.id,
        version: 2,
        definition: { ...definition(), sessionMode: "new" },
      })) as ScheduledTask
      expect(independent.sessionID).toBeUndefined()
      expect((yield* store.tasks(scope))[0].sessionID).toBeUndefined()
      const snapshot = (yield* store.runs(scope)).find((run) => run.id === queued.id)!
      expect(snapshot.snapshot.sessionID).toBe(legacy.sessionID)
      expect(snapshot.status).toBe("cancelled")
      const restored = (yield* store.command(scope, {
        action: "update",
        taskID: task.id,
        version: 3,
        definition: { ...definition(), sessionMode: "bound", sessionID: legacy.sessionID },
      })) as ScheduledTask
      expect(restored.sessionID).toBe(legacy.sessionID)
      // 历史快照保留原始字段，不把兼容归一化写回历史。
      const historical = JSON.stringify({ ...snapshot, snapshot: legacy })
      yield* db.run(sql`UPDATE chipmate_scheduled_run SET data=${historical} WHERE id=${snapshot.id}`)
      expect((yield* store.runs(scope))[0].snapshot.sessionMode).toBeUndefined()
      expect(
        (yield* Effect.exit(
          store.command({ ...scope, key: "配置二" }, { action: "create", key: "跨配置", definition: legacy }),
        ))._tag,
      ).toBe("Failure")
      expect((yield* Effect.exit(store.command(scope, { action: "pause", taskID: task.id, version: 1 })))._tag).toBe(
        "Failure",
      )
      yield* store.command(scope, { action: "run_now", taskID: task.id, key: "已领取快照" })
      const claimed = (yield* store.tick(scope, "执行窗口"))[0]
      yield* store.command(scope, {
        action: "update",
        taskID: task.id,
        version: restored.version,
        definition: { ...definition(), sessionMode: "new" },
      })
      expect(claimed.snapshot.sessionID).toBe(legacy.sessionID)
      expect((yield* store.runs(scope)).find((run) => run.id === claimed.id)?.status).toBe("running")
      expect(yield* store.invalidate(scope, claimed, "旧目标失效")).toBe(false)
      expect((yield* store.tasks(scope))[0].status).toBe("enabled")
    }).pipe(Effect.provide(Database.layerFromPath(path.join(directory.path, "context.db")))),
  )
})

test("QA 绑定最新上下文，独立运行隔离，失效暂停及作用域校验", async () => {
  const before = process.env.CHIPMATE_CLIENT
  process.env.CHIPMATE_CLIENT = "vscode"
  const requests: { messages: { role: string; content?: unknown }[]; tools?: { function: { name: string } }[] }[] = []
  let rateLimited = 0
  let limitScheduledCalls = false
  let limitScheduledCompaction = false
  let compactionRequests = 0
  let current: ScheduledTask | undefined
  const provider = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const body = await request.json()
      requests.push(body)
      const lastUser = body.messages.findLast((item: { role: string }) => item.role === "user")
      const prompt = JSON.stringify(lastUser?.content) ?? ""
      if (limitScheduledCompaction && prompt.includes("执行上下文检查")) {
        return Response.json({ error: { code: "context_length_exceeded", message: "上下文超限" } }, { status: 400 })
      }
      if (limitScheduledCompaction && prompt.includes("anchored summary")) {
        compactionRequests++
        return Response.json({ error: { code: "rate_limit_exceeded", message: "模型限流" } }, {
          status: 429, headers: { "retry-after-ms": "1" },
        })
      }
      if (limitScheduledCalls && JSON.stringify(lastUser?.content).includes("执行上下文检查")) {
        rateLimited++
        return Response.json({ error: { code: "rate_limit_exceeded", message: "模型限流" } }, {
          status: 429, headers: { "retry-after-ms": "1" },
        })
      }
      if (!body.tools?.length) {
        const contents = JSON.stringify(body.messages)
        return response({
          content: `## 当前工作\n检查项目提交，创建和管理定时任务。\n## 已确认约束\n${contents.includes("排除 vendor") ? "只处理 src 目录，排除 vendor，报告使用 Markdown。" : "沿用任务指令。"}\n${contents.includes("只统计已经合并的提交") ? "只统计已经合并的提交。" : ""}\n## 继续执行\n保留既有任务标识和会话绑定，后续按当前计划执行并报告结果。`,
        })
      }
      const index = body.messages.findLastIndex((item: { role: string }) => item.role === "user")
      const text = JSON.stringify(body.messages[index]?.content)
      const done = body.messages.slice(index + 1).some((item: { role: string }) => item.role === "tool")
      let command: object | undefined
      if (!done && text.includes("创建上下文计划")) command = { action: "create", definition: definition() }
      if (!done && text.includes("创建独立计划"))
        command = {
          action: "create",
          sessionTarget: "new",
          definition: {
            ...definition(),
            name: "独立检查",
            prompt: "独立执行摘要，排除 vendor，输出 Markdown。",
            resources: { files: ["requirements.md"] },
          },
        }
      if (!done && text.includes("修改计划时间"))
        command = {
          action: "update",
          taskID: current?.id,
          version: current?.version,
          definition: { ...definition(), sessionMode: "new", sessionID: "ses_模型错误ID" },
        }
      if (command)
        return response(
          {
            tool_calls: [
              {
                index: 0,
                id: "调用计划",
                type: "function",
                function: { name: "scheduled_task", arguments: JSON.stringify(command) },
              },
            ],
          },
          "tool_calls",
        )
      return response({ content: "已完成当前请求" })
    },
  })
  await using directory = await tmpdir({
    git: true,
    init: async (dir) => {
      await Bun.write(path.join(dir, "requirements.md"), "输出 Markdown，排除 vendor。")
      await Bun.write(
        path.join(dir, "chipmate.json"),
        JSON.stringify({
          enabled_providers: [model.providerID],
          provider: { alibaba: { options: { apiKey: "fixture-key", baseURL: `${provider.url.origin}/v1` } } },
          permission: { scheduled_task: "allow" },
          indexing: { enabled: false },
        }),
      )
    },
  })
  const api = async (url: string, body?: unknown, project = directory.path, method?: string) => {
    const result = await Server.Default().app.request(url, {
      method: method ?? (body === undefined ? "GET" : "POST"),
      headers: { "content-type": "application/json", "x-chipmate-directory": project },
      body: JSON.stringify(body),
    })
    const text = await result.text()
    if (!result.ok) throw new Error(text)
    return text ? JSON.parse(text) : undefined
  }
  const command = (value: SchedulerCommand) =>
    api("/scheduled-task/command", { clientID: "上下文窗口", command: value })
  const say = (id: string, text: string, interactive = false) =>
    api(`/session/${id}/message`, { agent: "ask", model, parts: [{
      type: "text", text, metadata: interactive ? { chipmateRetryModelRateLimit: true } : undefined,
    }] })
  const execute = async (taskID: string, key: string) => {
    const created = await command({ action: "run_now", taskID, key })
    await api("/scheduled-task/tick", { clientID: "上下文窗口" })
    for (let index = 0; index < 160; index++) {
      const state = await command({ action: "runs" })
      const run = state.state.runs.find((item: { id: string }) => item.id === created.result.id)
      if (["completed", "failed", "cancelled"].includes(run.status)) return run
      await Bun.sleep(25)
    }
    throw new Error("运行未结束")
  }
  try {
    await api("/scheduled-task/register", { clientID: "上下文窗口", profile: "上下文配置", active: true })
    const chat = await api("/session", { title: "项目约束" })
    await say(chat.id, "后续检查只处理 src 目录，排除 vendor，报告必须使用 Markdown。")
    await say(chat.id, "创建上下文计划")
    current = (await command({ action: "list" })).state.tasks[0]
    expect(current!.sessionMode).toBe("bound")
    expect(current!.sessionID).toBe(chat.id)
    expect(current!.source?.sessionID).toBe(chat.id)
    expect(current!.source?.messageID).toBeTruthy()
    const first = await execute(current!.id, "第一轮")
    expect(first.status).toBe("completed")
    expect(first.sessionID).toBe(chat.id)
    let execution = requests.findLast((body) =>
      JSON.stringify(body.messages.at(-1)?.content).includes("执行上下文检查"),
    )!
    expect(JSON.stringify(execution.messages)).toContain("排除 vendor")
    expect(execution.tools?.some((tool) => tool.function.name === "scheduled_task")).toBe(false)
    await say(chat.id, "补充约束，只统计已经合并的提交。")
    await say(chat.id, "修改计划时间", true)
    current = (await command({ action: "list" })).state.tasks[0]
    expect(current!.sessionMode).toBe("bound")
    expect(current!.sessionID).toBe(chat.id)
    expect(requests.at(-1)!.tools?.some((tool) => tool.function.name === "scheduled_task")).toBe(true)
    const second = await execute(current!.id, "第二轮")
    expect(second.sessionID).toBe(chat.id)
    execution = requests.findLast((body) => JSON.stringify(body.messages.at(-1)?.content).includes("执行上下文检查"))!
    expect(JSON.stringify(execution.messages)).toContain("只统计已经合并的提交")
    limitScheduledCalls = true
    const failed = await execute(current!.id, "绑定会话限流")
    expect(failed.status).toBe("failed")
    expect(failed.sessionID).toBe(chat.id)
    expect(rateLimited).toBe(4)
    limitScheduledCalls = false
    limitScheduledCompaction = true
    expect((await execute(current!.id, "绑定会话自动压缩限流")).status).toBe("failed")
    expect(compactionRequests).toBe(3)
    limitScheduledCompaction = false
    await api(`/session/${chat.id}/summarize`, { ...model, auto: false })
    const compacted = await api(`/session/${chat.id}/message`)
    expect(compacted.some((item: { info: { summary?: boolean } }) => item.info.summary)).toBe(true)
    expect((await execute(current!.id, "压缩后继续")).sessionID).toBe(chat.id)
    execution = requests.findLast((body) => JSON.stringify(body.messages.at(-1)?.content).includes("执行上下文检查"))!
    expect(JSON.stringify(execution.messages)).toContain("只统计已经合并的提交")
    await say(chat.id, "创建独立计划")
    const separate = (await command({ action: "list" })).state.tasks.find(
      (task: ScheduledTask) => task.name === "独立检查",
    )
    expect(separate.sessionMode).toBe("new")
    expect(separate.sessionID).toBeUndefined()
    const independent1 = await execute(separate.id, "独立一")
    const independent2 = await execute(separate.id, "独立二")
    expect(independent1.sessionID).not.toBe(chat.id)
    expect(independent2.sessionID).not.toBe(independent1.sessionID)
    const independentRequest = requests.findLast((body) =>
      JSON.stringify(body.messages.at(-1)?.content).includes("独立执行摘要"),
    )!
    expect(JSON.stringify(independentRequest.messages)).toContain("requirements.md")
    expect(JSON.stringify(independentRequest.messages)).not.toContain("只统计已经合并的提交")
    expect(separate.source.sessionID).toBe(chat.id)
    expect(
      (
        await command({
          action: "create",
          key: "不存在",
          definition: { ...definition(), sessionMode: "bound", sessionID: "ses_missing" },
        })
      ).error,
    ).toBeTruthy()
    expect(
      (
        await command({
          action: "create",
          key: "越界资源",
          definition: { ...definition(), resources: { files: ["../"] } },
        })
      ).error,
    ).toContain("参考文件")
    const forged = await api("/scheduled-task/command", {
      clientID: "上下文窗口",
      command: {
        action: "create",
        key: "伪造来源",
        definition: { ...definition(), source: { sessionID: "伪造", messageID: "伪造" } },
      },
    })
    expect(forged.result.source).toBeUndefined()
    await using foreign = await tmpdir({ git: true })
    const other = await api("/session", { title: "另一项目" }, foreign.path)
    expect(
      (
        await command({
          action: "create",
          key: "跨项目",
          definition: { ...definition(), sessionMode: "bound", sessionID: other.id },
        })
      ).error,
    ).toBeTruthy()
    await api(`/session/${chat.id}`, undefined, directory.path, "DELETE")
    const deleted = await execute(current!.id, "已删除目标")
    expect(deleted.status).toBe("failed")
    const paused = (await command({ action: "list" })).state.tasks.find(
      (task: ScheduledTask) => task.id === current!.id,
    )
    expect(paused.status).toBe("paused")
    expect(paused.nextAt).toBeNull()
    expect(paused.pauseReason).toContain("绑定会话已失效")
  } finally {
    process.env.CHIPMATE_CLIENT = before
    await provider.stop(true)
  }
}, 60_000)
