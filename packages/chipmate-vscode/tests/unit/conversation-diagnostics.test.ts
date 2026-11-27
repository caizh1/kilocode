import { expect, test } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import { join } from "node:path"
import { DiagnosticStore, snapshot, type DiagnosticRecord } from "@opencode-ai/core/chipmate/diagnostics/store"
import { buildBundle } from "../../src/services/diagnostics/bundle"
import { conversationReports, validateTraceBatch } from "../../src/services/diagnostics/conversation"
import { conversationTracePendingLimit, type ConversationStage, type WebviewTraceBatch } from "../../src/shared/conversation-trace"
import { createConversationRecorder } from "../../webview-ui/src/context/conversation-trace"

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

test("立即关面板也会交付停止记录，并保留该批的证据缺口", () => {
  const sent: WebviewTraceBatch[] = []
  let state: unknown
  const recorder = createConversationRecorder({
    getState: () => state,
    setState: (value) => { state = value },
    postMessage: (message) => { sent.push(message) },
  })
  try {
    for (let index = 0; index < conversationTracePendingLimit; index++) recorder.record({ stage: "send-click" })
    recorder.record({ stage: "cancel-request", operationId: "fixture-stop", messageID: "msg_fixture" })
    expect(sent).toHaveLength(1)
    expect(validateTraceBatch(sent[0])?.records.at(-1)).toMatchObject({ stage: "cancel-request", operationId: "fixture-stop" })
    expect(sent[0]?.lostThrough).toBe(1)
  } finally {
    recorder.dispose()
  }
})

test("仅有同号宿主草稿记录时仍能找到操作和最后确认阶段", () => {
  const { rows } = sendWithVisibleText()
  const records = rows.filter((row) => row.source === "conversation.host" &&
    ["draft-received", "draft-queue", "draft-write", "draft-ack"].includes((row.data as { stage: string }).stage))
  const [report] = conversationReports(records)
  expect(report?.label).toContain("草稿")
  expect(report?.issue).toBe(true)
  expect(report?.text).toMatch(/最后观测到的操作阶段[^\n]*确认/)
  expect(report?.text).toMatch(/缺少证据[^\n]*界面/)
})

test("提交前超时和快速附件失败进入故障候选，正常结束不报错", () => {
  for (const [elapsed, result, issue] of [[10004, undefined, true], [4, "终端上下文读取失败", true], [4, undefined, false]] as const) {
    const f = sendWithVisibleText()
    f.row("send-abandoned", "webview", { ...f.operation, elapsed, result })
    const [report] = conversationReports([f.rows[0]!, f.rows.at(-1)!])
    expect(report?.issue).toBe(issue)
    if (issue) expect(report?.text).toContain(elapsed + " ms")
  }
})

test("完整成功回复中的长停顿也进入慢操作候选", () => {
  const f = sendWithVisibleText()
  f.row("send-accepted", "host", f.user)
  for (const stage of ["stream-received", "stream-rendered", "stream-finished"] as const)
    f.row(stage, stage === "stream-rendered" ? "webview" : "host", { ...f.assistant, ...f.surface, elapsed: 5600 })
  const rows = f.rows.map((row) => {
    const data = row.data as { stage: string }
    return data.stage === "draft-write" ? { ...row, data: { ...data, elapsed: 3 } } : row
  })
  const [report] = conversationReports(rows)
  expect(report?.text).toContain("当前分支的预期阶段均已观察到")
  expect(report?.issue).toBe(true)
})

test("成功发送前的附件和回执等待进入慢操作候选", () => {
  for (const [stage, label] of [
    ["terminal-context-read", "读取终端上下文"],
    ["git-context-read", "读取 Git 变更"],
    ["draft-consumed", "界面消费草稿回执"],
  ] as const) {
    const f = sendWithVisibleText()
    for (const record of f.rows) {
      const data = record.data as { stage: string; elapsed?: number }
      if (data.stage === "draft-write") data.elapsed = 1
      if (stage === "draft-consumed" && data.stage === stage) data.elapsed = 3656
    }
    if (stage !== "draft-consumed") f.row(stage, "webview", { ...f.operation, elapsed: 3656 })
    f.row("send-accepted", "host", f.user)
    for (const step of ["stream-received", "stream-rendered", "stream-finished"] as const)
      f.row(step, step === "stream-rendered" ? "webview" : "host", { ...f.assistant, ...f.surface })
    const [report] = conversationReports(f.rows)
    expect(report?.text).toContain("当前分支的预期阶段均已观察到")
    expect(report?.text).toContain("最长已测阶段 " + label + " 3656 ms")
    expect(report?.issue).toBe(true)
  }
})

test("提交往返和宿主检查点的五秒等待进入慢操作", () => {
  for (const [stage, label] of [["send-receipt", "宿主收件确认往返"], ["checkpoint-wait", "等待会话检查点"]] as const) {
    const f = sendWithVisibleText()
    f.row(stage, stage === "send-receipt" ? "webview" : "host", { ...f.operation, ...f.user, elapsed: 5300 })
    const [report] = conversationReports(f.rows)
    expect(report?.text).toContain(label + " 5300 ms")
  }
})

test("等待 Git 时摘要显示已完成的终端读取", () => {
  const f = sendWithVisibleText()
  f.row("terminal-context-read", "webview", f.operation)
  f.row("git-context-start", "webview", f.operation)
  const [report] = conversationReports([f.rows[0]!, ...f.rows.slice(-2)])
  expect(report?.text).toContain("最后观测到的操作阶段 读取终端上下文")
  expect(report?.text).toContain("当前等待 读取 Git 变更")
})

test("业务先结束时单独迟到的收件回执不占用慢阶段，丢失回执说明证据缺口", () => {
  const f = sendWithVisibleText()
  const dispatch = { ...f.operation, requestId: "dispatch-1" }
  f.row("send-posted", "webview", dispatch)
  f.row("send-outcome", "webview", { ...dispatch, elapsed: 20 })
  expect(conversationReports(f.rows)[0]?.text).toContain("宿主收件回执未在界面观察到")
  f.row("send-receipt", "webview", { ...dispatch, elapsed: 5300 })
  const report = conversationReports(f.rows)[0]!.text
  expect(report).toContain("界面派发到业务结果 20 ms")
  expect(report).toContain("宿主收件确认往返 5300 ms")
  expect(report.split("\n").find(line => line.startsWith("最长已测阶段"))).not.toContain("收件")
  expect(report).not.toContain("宿主收件回执未在界面观察到")
})

function fastSend() {
  const f = sendWithVisibleText()
  const write = f.rows.find((row) => (row.data as { stage: string }).stage === "draft-write")
  if (write) (write.data as { elapsed: number }).elapsed = 1
  f.row("send-accepted", "host", f.user)
  f.row("stream-received", "host", { ...f.assistant, ...f.surface, visibility: "background" })
  f.row("stream-finished", "host", { ...f.assistant, ...f.surface, elapsed: 20 })
  return f
}

test("同一消息重试时，逐次匹配 HTTP 收件并保留无法确认的第一次尝试", () => {
  const f = fastSend()
  const first = { ...f.user, requestId: "尝试甲", attempt: 1 }
  const second = { ...f.user, requestId: "尝试乙", attempt: 2 }
  f.row("send-cli-start", "host", first)
  f.row("prompt-http-wait", "host", { ...first, elapsed: 1100 })
  f.row("prompt-http-result", "host", { ...first, elapsed: 1300, result: "未收到 HTTP 响应" })
  f.row("send-cli-start", "host", second)
  f.row("prompt-http-received", "cli", second)
  f.row("prompt-http-handled", "cli", { ...second, elapsed: 12 })
  f.row("prompt-http-result", "host", { ...second, elapsed: 20, result: "HTTP 204" })
  f.row("user-created", "cli", { ...f.user, role: "user" })
  const [report] = conversationReports(f.rows)
  expect(report?.text).toContain("第 1 次提交（尝试甲） 未观察到 CLI 请求入口")
  expect(report?.text).toContain("第 2 次提交（尝试乙） CLI 已观察到请求入口")
  expect(report?.text).toContain("第 1 次提交缺少 CLI HTTP 入口记录")
  expect(report?.text).toContain("已观察到的后端用户消息数 1")
  expect(report?.text).not.toContain("已等待 CLI HTTP 响应至少")
  expect(report?.issue).toBe(true)
})

test("同一 HTTP 往返耗时可区分 CLI 内部慢和宿主见到消息后 HTTP 才返回", () => {
  for (const [handled, observed, expected] of [
    [5200, 5240, "观察到 CLI 入口处理耗时较长"],
    [10, 40, "宿主已观察到用户消息，HTTP 响应随后到达"],
    [10, 5290, "等待位于宿主与 CLI 的交接区间，无法细分去程和回程"],
  ] as const) {
    const f = fastSend()
    const request = { ...f.user, requestId: "尝试甲", attempt: 1 }
    f.row("send-cli-start", "host", request)
    f.row("prompt-http-received", "cli", request)
    f.row("prompt-http-handled", "cli", { ...request, elapsed: handled })
    f.row("prompt-user-observed", "host", { ...f.user, elapsed: observed })
    f.row("prompt-http-result", "host", { ...request, elapsed: 5310, result: "HTTP 204" })
    expect(conversationReports(f.rows)[0]?.text).toContain(expected)
  }
})

test("旧记录的普通发送仍按界面总等待识别慢操作，正常发送和迟到的宿主回执不误报", () => {
  for (const delay of [25, 5314]) {
    const f = fastSend()
    const dispatch = { ...f.operation, ...f.user, requestId: "投递甲" }
    f.row("send-posted", "webview", { ...dispatch, result: "普通消息" })
    f.row("send-outcome", "webview", { ...dispatch, elapsed: delay })
    f.row("send-receipt", "webview", { ...dispatch, elapsed: 5400 })
    const [report] = conversationReports(f.rows)
    expect(report?.issue).toBe(delay >= 1000)
    expect(report?.text).toContain("该记录未采集宿主与 CLI 提交往返耗时")
  }
  const f = fastSend()
  f.row("send-posted", "webview", { ...f.operation, ...f.user, result: "普通消息" })
  f.row("send-outcome-wait", "webview", { ...f.operation, ...f.user, elapsed: 1200 })
  const [waiting] = conversationReports(f.rows)
  expect(waiting?.issue).toBe(true)
  expect(waiting?.text).toContain("界面派发后已等待至少 1200 ms，未观察到业务结果")
})

test("模型首字节慢仍归到模型阶段，快速的 CLI 交接保持独立", () => {
  const f = fastSend()
  const request = { ...f.user, requestId: "快速交接", attempt: 1 }
  f.row("send-cli-start", "host", request)
  f.row("prompt-http-received", "cli", request)
  f.row("prompt-http-handled", "cli", { ...request, elapsed: 7 })
  f.row("prompt-http-result", "host", { ...request, elapsed: 14, result: "HTTP 204" })
  f.row("provider-first-byte", "cli", { ...f.request, elapsed: 5000 })
  const [report] = conversationReports(f.rows)
  expect(report?.text).toContain("最长已测阶段 收到模型首字节 5000 ms")
  expect(report?.text).toContain("宿主与 CLI 提交往返 14 ms")
  expect(report?.text).not.toContain("等待位于宿主与 CLI 的交接区间")
  expect(report?.issue).toBe(true)
})

test("切换诊断只使用同次切换的时间戳，旧记录显示实际可测区间", () => {
  const f = fastSend()
  f.row("switch-click", "webview", { operationId: "切换一" })
  f.row("switch-input-queue", "webview", { operationId: "切换一", elapsed: 5303, result: "键盘切换" })
  f.row("input-ready", "webview", { operationId: "切换一", elapsed: 5319 })
  f.row("switch-click", "webview", { operationId: "切换二" })
  f.row("input-ready", "webview", { operationId: "切换二", elapsed: 22 })
  const reports = conversationReports(f.rows)
  expect(reports.find((report) => report.text.includes("## 切换会话 切换一"))?.text).toContain("从按键到可输入 5319 ms")
  const latest = reports.find((report) => report.text.includes("## 切换会话 切换二"))?.text
  expect(latest).toContain("开始处理到可输入 22 ms，点击前等待未知")
  expect(latest).not.toContain("5303")
})
