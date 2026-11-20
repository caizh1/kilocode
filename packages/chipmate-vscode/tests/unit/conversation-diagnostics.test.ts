import { expect, test } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import { join } from "node:path"
import { DiagnosticStore, snapshot, type DiagnosticRecord } from "@opencode-ai/core/chipmate/diagnostics/store"
import { buildBundle } from "../../src/services/diagnostics/bundle"
import { conversationReports, validateTraceBatch } from "../../src/services/diagnostics/conversation"
import type { ConversationStage } from "../../src/shared/conversation-trace"

function sendWithVisibleText() {
  const now = Date.now()
  const rows: DiagnosticRecord[] = []
  const row = (stage: ConversationStage, producer: string, data: Record<string, unknown> = {}) => {
    rows.push({
      event: "对话诊断",
      level: "INFO",
      source: `conversation.${producer}`,
      runId: producer,
      workspaceId: "测试项目",
      time: new Date(now + rows.length).toISOString(),
      sequence: rows.filter((event) => event.runId === producer).length + 1,
      data: { stage, sessionID: "会话乙", ...data },
    })
  }
  const operation = { operationId: "操作甲" }
  const surface = { surfaceId: "输入框甲" }
  const draft = { ...operation, ...surface, clientSeq: 27, draftKind: "write" }
  const user = { messageID: "用户甲" }
  const assistant = { messageID: "助手甲", parentID: user.messageID }
  const request = { ...assistant, requestId: "请求甲", attempt: 1 }
  row("send-click", "webview", { ...operation, ...surface })
  row("draft-request", "webview", draft)
  row("draft-received", "host", draft)
  row("draft-queue", "host", draft)
  row("draft-write", "host", { ...draft, elapsed: 1400 })
  row("draft-ack", "host", draft)
  row("draft-delivery", "host", draft)
  row("draft-consumed", "webview", draft)
  row("send-posted", "webview", { ...operation, ...surface, ...user })
  row("send-received", "host", { ...operation, ...user })
  row("send-cli-start", "host", user)
  row("cli-received", "cli", user)
  row("user-created", "cli", { ...user, role: "user" })
  row("queue-enter", "cli", user)
  row("queue-start", "cli", user)
  row("assistant-linked", "cli", assistant)
  row("provider-start", "cli", request)
  row("provider-headers", "cli", request)
  row("provider-first-byte", "cli", request)
  row("provider-first-content", "cli", request)
  row("provider-finished", "cli", { ...request, result: "stop" })
  row("queue-finished", "cli", user)
  return { rows, row, assistant, user, request, operation, surface }
}

test("模型已产出正文时，整段回显证据与落盘记录同时丢失仍可识别", () => {
  const { rows } = sendWithVisibleText()
  const [report] = conversationReports(rows.filter((record) => (record.data as { stage: string }).stage !== "draft-write"))
  expect(report?.issue).toBe(true)
  expect(report?.text).toMatch(/缺少证据[^\n]*草稿落盘/)
  expect(report?.text).toMatch(/缺少证据[^\n]*扩展收到首段流式回复/)
  expect(report?.text).toMatch(/缺少证据[^\n]*界面显示首段回复/)
})

test("本地时钟快一分钟时，已完成的 CLI 阶段仍在发出消息之后", () => {
  const { rows } = sendWithVisibleText()
  for (const row of rows) {
    if (row.source === "conversation.webview") row.time = new Date(Date.parse(row.time) + 60_000).toISOString()
  }
  const [report] = conversationReports(rows)
  expect(report?.text).toMatch(/最后观测到的操作阶段[^\n]*CLI 执行结束/)
})

test("重试各自保留模型请求编号，过往失败不会覆盖下一次尝试的当前阶段", () => {
  const fixture = sendWithVisibleText()
  const pending = fixture.rows.filter((row) => (row.data as { stage: string }).stage !== "queue-finished")
  fixture.row("provider-failed", "cli", { ...fixture.request, result: "已取消，发起方待核对" })
  const retry = { ...fixture.request, requestId: "另一模型请求", attempt: 2 }
  fixture.row("provider-start", "cli", retry)
  fixture.row("provider-headers", "cli", retry)
  const [report] = conversationReports([...pending, ...fixture.rows.slice(-3)])
  expect(report?.text).toMatch(/最后观测到的操作阶段[^\n]*收到模型响应头/)
  expect(report?.text).toContain("取消来源 未确认")
  expect(report?.text).toContain("模型请求 另一模型请求（第 2 次）")
})

test("后台标签和纯工具请求按各自证据决定是否需要回显", () => {
  const fixture = sendWithVisibleText()
  fixture.row("stream-received", "host", { ...fixture.assistant, ...fixture.surface, visibility: "background" })
  fixture.row("stream-finished", "host", { ...fixture.assistant, ...fixture.surface })
  const [background] = conversationReports(fixture.rows)
  expect(background?.text).toContain("标签当时不可见")
  expect(background?.text).not.toMatch(/缺少证据[^\n]*界面显示首段回复/)
  const tools = fixture.rows.filter((record) => {
    const { stage } = record.data as { stage: string }
    return stage !== "provider-first-content" && !stage.startsWith("stream-")
  }).map((record) => {
    const data = record.data as { stage: string }
    return data.stage === "provider-finished" ? { ...record, data: { ...data, result: "tool-calls", hasText: false } } : record
  })
  const [toolOnly] = conversationReports(tools)
  expect(toolOnly?.text).toContain("未产生正文，无需正文回显")
  expect(toolOnly?.text).not.toMatch(/缺少证据[^\n]*首段.*回复/)
})

test("背景日志洪峰下按操作保留诊断阶段、匿名用户消息及导出证据", async () => {
  const root = await mkdtemp(join(import.meta.dir, "../../../../tmp/conversation-trace-"))
  try {
    const shared = { workspace: "/测试工作区", salt: "测试盐", batch: true }
    const records = new DiagnosticStore({ ...shared, root: join(root, "background"), source: "cli" })
    const traces = new DiagnosticStore({ ...shared, root: join(root, "conversation"), source: "conversation.host" })
    const operationId = "操作甲"
    const record = (stage: ConversationStage, data: Record<string, unknown> = {}, source?: string) =>
      traces.append("对话诊断", { stage, operationId, ...data }, "INFO", source)
    const from = Date.now() - 100
    record("send-click", { sessionID: "会话乙" }, "conversation.webview")
    record("draft-request", { clientSeq: 27 }, "conversation.webview")
    record("draft-received", { clientSeq: 27 })
    record("draft-queue", { clientSeq: 27, elapsed: 18 })
    record("draft-write", { clientSeq: 27, elapsed: 1400, text: "此提示词不能导出" })
    record("draft-ack", { clientSeq: 27, revision: 3 })
    record("draft-delivery", { clientSeq: 27, result: "已交给 Webview 通道" })
    record("draft-consumed", { clientSeq: 27 }, "conversation.webview")
    record("send-posted", { messageID: "用户甲" }, "conversation.webview")
    record("send-received", { messageID: "用户甲" })
    for (let index = 0; index < 30_000; index++)
      records.append("重复后台事件", { count: index, reason: "测试噪音".repeat(50) })
    traces.append("对话诊断", { stage: "user-created", messageID: "用户甲", role: "user" }, "INFO", "conversation.cli")
    traces.append(
      "对话诊断",
      { stage: "assistant-linked", messageID: "助手甲", parentID: "用户甲" },
      "INFO",
      "conversation.cli",
    )
    traces.append(
      "对话诊断",
      { stage: "provider-start", messageID: "助手甲", requestId: "请求甲", attempt: 1 },
      "INFO",
      "conversation.cli",
    )
    const status = await traces.flush()
    expect(status.dropped).toBe(0)
    await records.flush()
    const signal = AbortSignal.timeout(10_000)
    const saved = await snapshot(traces.context.root, traces.workspaceId, from, Date.now(), signal)
    const [report] = conversationReports(saved.records)
    expect(report?.text).toContain("草稿落盘 1400 ms")
    expect(report?.text).toContain("已观察到的后端用户消息数 1")
    expect(report?.text).toContain("缺少证据")
    expect(report?.text).toContain("收到模型响应头")
    expect(report?.text).not.toContain("此提示词不能导出")
    const receipt = saved.records.filter((entry) => (entry.data as { stage?: string })?.stage === "send-received")
    const [receiptReport] = conversationReports(receipt)
    expect(receiptReport?.issue).toBe(true)
    expect(receiptReport?.text).toMatch(/缺少证据[^\n]*界面发出消息[^\n]*CLI 开始接收用户消息/)
    const withoutDelivery = saved.records.filter(
      (entry) => (entry.data as { stage?: string })?.stage !== "draft-delivery",
    )
    expect(conversationReports(withoutDelivery)[0]?.text).toMatch(/缺少证据[^\n]*宿主投递回执/)
    const bundle = await buildBundle(
      {
        root: join(root, "bundle"),
        salt: shared.salt,
        version: "1.2.44",
        platform: process.platform,
        from: new Date(from).toISOString(),
        to: new Date().toISOString(),
        description: "",
        environment: {},
        records: saved.records,
        sources: [],
      },
      signal,
    )
    const exportText = await Bun.$`unzip -p ${bundle.path} conversation-summary.md`.text()
    expect(exportText).toContain("草稿落盘 1400 ms")
    expect(exportText).not.toContain("此提示词不能导出")
    const archive = await Bun.$`unzip -p ${bundle.path} "*conversation.cli.jsonl"`.text()
    expect(archive).toContain('"parentID":"用户甲"')
    expect(archive).toContain('"role":"user"')
    expect(archive).toContain('"attempt":1')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}, 15_000)

test("拒绝批次中的未知阶段和乱序事件", () => {
  const time = new Date().toISOString()
  const batch = {
    type: "diagnostics.conversation",
    runId: "run-1",
    records: [
      { time, sequence: 2, stage: "send-click" },
      { time, sequence: 1, stage: "draft-request" },
    ],
  }
  expect(validateTraceBatch(batch)).toBeUndefined()
  expect(validateTraceBatch({ ...batch, records: [{ time, sequence: 1, stage: "未知阶段" }] })).toBeUndefined()
  expect(validateTraceBatch({ ...batch, records: [batch.records[0]] })).toBeDefined()
})
