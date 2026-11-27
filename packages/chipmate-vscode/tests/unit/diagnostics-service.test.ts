import { test, expect, afterEach } from "bun:test"
import * as vscode from "vscode"
import { createHash } from "node:crypto"
import { mkdtemp, rm } from "node:fs/promises"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { DiagnosticsService } from "../../src/services/diagnostics/service"
import { initializeDiagnostics } from "../../src/services/diagnostics/record"
import { conversationDiagnostic, readConversation } from "../../src/services/diagnostics/conversation"
import { buildBundle } from "../../src/services/diagnostics/bundle"
import type { DiagnosticResponse, DiagnosticRequest } from "../../src/shared/diagnostics"
import type { ChipMateConnectionService } from "../../src/services/cli-backend"
const configuration = vscode.workspace.getConfiguration
const workspace = vscode.workspace as unknown as { getConfiguration: typeof configuration }
afterEach(() => {
  workspace.getConfiguration = configuration
})

async function fixture(options: { lost?: boolean; mismatch?: boolean; unsupported?: boolean; pause?: boolean } = {}) {
  let uploaded = 0
  let credential = "test-diagnostic-access"
  let secretChanged: ((event: { key: string }) => void) | undefined
  let markReading: (() => void) | undefined
  const reading = new Promise<void>((resolve) => {
    markReading = resolve
  })
  let receipt: { id: string; sha256: string; size: number; status: string } | undefined
  let resume: (() => void) | undefined
  const paused = new Promise<void>((resolve) => {
    resume = resolve
  })
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(request) {
      const url = new URL(request.url)
      if (url.pathname === "/api/v1/capabilities")
        return Response.json({ diagnostics: { enabled: !options.unsupported, schemaVersion: 1 } })
      if (url.pathname === "/indexing/status") {
        markReading!()
        if (options.pause) await paused
        return Response.json({ pipelines: { documents: { diagnosticRunId: "run-1" } } })
      }
      if (url.pathname === "/indexing/documents/diagnostics/run-1")
        return Response.json({
          diagnostics: Array.from({ length: 12 }, () => ({ message: "ENOENT", category: "extractor-runtime" })),
        })
      if (url.pathname === "/api/v1/diagnostics/bundles" && request.method === "POST") {
        const body = await request.arrayBuffer()
        uploaded++
        expect(request.headers.get("authorization")).toBe("Bearer test-diagnostic-access")
        expect(createHash("sha256").update(Buffer.from(body)).digest("hex")).toBe(
          request.headers.get("x-content-sha256"),
        )
        receipt = {
          id: request.headers.get("idempotency-key")!,
          size: body.byteLength,
          sha256: options.mismatch ? "0".repeat(64) : request.headers.get("x-content-sha256")!,
          status: "submitted",
        }
        return Response.json(options.lost ? { message: "提交后响应失败" } : receipt, {
          status: options.lost ? 503 : 201,
        })
      }
      if (url.pathname.startsWith("/api/v1/diagnostics/bundles/"))
        return Response.json(receipt ?? {}, { status: receipt ? 200 : 404 })
      return Response.json({}, { status: 404 })
    },
  })
  const base = server.url.origin
  workspace.getConfiguration = (() => ({
    get: (_key: string, fallback: unknown) => fallback,
    inspect: () => ({ globalValue: base }),
  })) as typeof configuration
  const root = await mkdtemp(join(tmpdir(), "chipmate-diagnostics-service-"))
  const context = {
    globalStorageUri: { fsPath: root },
    extension: { packageJSON: { version: "1.2.19" } },
    subscriptions: [],
    secrets: {
      get: async (key: string) =>
        key.endsWith("active-origin")
          ? base
          : JSON.stringify({
              accessToken: credential,
              refreshToken: "test-refresh",
              accessExpiresAt: Date.now() + 3600000,
              refreshExpiresAt: Date.now() + 86400000,
              user: { name: "测试用户" },
            }),
      store: async () => {},
      delete: async () => {},
      onDidChange: (callback: (event: { key: string }) => void) => {
        secretChanged = callback
        return { dispose() {} }
      },
    },
  } as unknown as vscode.ExtensionContext
  initializeDiagnostics(context)
  const connection = {
    getServerConfig: () => ({ baseUrl: base, password: "test-cli" }),
    getConnectionState: () => "connected",
  } as unknown as ChipMateConnectionService
  const service = new DiagnosticsService(context, connection)
  const messages: DiagnosticResponse[] = []
  const surface = { directory: "/repo", post: (message: DiagnosticResponse) => messages.push(message) }
  const start: DiagnosticRequest = {
    type: "diagnostics.start",
    options: { requestId: "测试任务", mode: "submit", hours: 24, description: "诊断验收", includeSession: false },
  }
  return {
    service,
    reading,
    changeCredential: (value: string) => {
      credential = value
      secretChanged?.({ key: "chipmate.v2.marketplace.ldap.test" })
    },
    messages,
    surface,
    start,
    resume: () => resume!(),
    uploaded: () => uploaded,
    async close() {
      service.dispose()
      context.subscriptions.forEach((item) => item.dispose())
      server.stop(true)
      await rm(root, { recursive: true, force: true })
    },
  }
}

test("正式消息入口到真实 HTTP 上传及收据；响应丢失只查询原编号，不重复上传", async () => {
  const f = await fixture({ lost: true })
  try {
    await f.service.handle(f.start, f.surface)
    const states = f.messages.filter((message) => message.type === "diagnostics.state").map((message) => message.state)
    expect(states.map((state) => state.phase)).toEqual([
      "collecting",
      "packaging",
      "login",
      "uploading",
      "verifying",
      "submitted",
    ])
    expect(f.uploaded()).toBe(1)
    expect(states.at(-1)?.id).toBeDefined()
  } finally {
    await f.close()
  }
})

test("收据不匹配和旧服务端不能显示成功，完整包仍可保存", async () => {
  for (const options of [{ mismatch: true }, { unsupported: true }]) {
    const f = await fixture(options)
    try {
      await f.service.handle(f.start, f.surface)
      const last = f.messages.at(-1)
      expect(last?.type).toBe("diagnostics.state")
      if (last?.type === "diagnostics.state") {
        expect(last.state.phase).toBe("failed")
        expect(last.state.canSave).toBe(true)
      }
    } finally {
      await f.close()
    }
  }
})

test("收集中重复点击复用原任务；取消不会推进上传", async () => {
  const f = await fixture({ pause: true })
  try {
    const running = f.service.handle(f.start, f.surface)
    await f.reading
    await f.service.handle({ ...f.start, options: { ...f.start.options, requestId: "重复任务" } }, f.surface)
    const latest = f.messages.at(-1)
    expect(latest?.type === "diagnostics.state" && latest.state.requestId).toBe("测试任务")
    await f.service.handle({ type: "diagnostics.cancel", requestId: "测试任务" }, f.surface)
    f.resume()
    await running
    expect(f.uploaded()).toBe(0)
    const last = f.messages.at(-1)
    expect(last?.type === "diagnostics.state" && last.state.phase).toBe("cancelled")
  } finally {
    f.resume()
    await f.close()
  }
})

test("正常凭据通知不取消任务，真实账号变化终止旧任务", async () => {
  for (const changed of [false, true]) {
    const f = await fixture({ pause: true })
    try {
      const running = f.service.handle(f.start, f.surface)
      await f.reading
      f.changeCredential(changed ? "another-account-access" : "test-diagnostic-access")
      await Promise.resolve()
      f.resume()
      await running
      const last = f.messages.at(-1)
      expect(last?.type === "diagnostics.state" && last.state.phase).toBe(changed ? "cancelled" : "submitted")
      expect(f.uploaded()).toBe(changed ? 0 : 1)
    } finally {
      f.resume()
      await f.close()
    }
  }
})

test("批次重放只确认一次记录，命令可复制中文证据摘要", async () => {
  const f = await fixture()
  const picker = vscode.window.showQuickPick
  const originalClipboard = vscode.env.clipboard
  const replies: unknown[] = []
  let copied = ""
  try {
    Object.assign(vscode.window, { showQuickPick: async (items: PromiseLike<unknown[]> | unknown[]) => (await items)[0] })
    Object.assign(vscode.env, { clipboard: { writeText: async (text: string) => { copied = text } } })
    const time = new Date().toISOString()
    const surface = { directory: "", post: (event: unknown) => replies.push(event) }
    const batch: DiagnosticRequest = {
      type: "diagnostics.conversation", runId: "run-copy",
      records: [
        { stage: "send-click", operationId: "operation-copy", sessionID: "session-test", time, sequence: 1 },
        { stage: "draft-request", operationId: "operation-copy", time, sequence: 2, clientSeq: 7 },
        { stage: "draft-timeout", operationId: "operation-copy", time, sequence: 3, clientSeq: 7, elapsed: 5000 },
      ],
    }
    await f.service.handle(batch, surface)
    await f.service.handle(batch, surface)
    expect(replies).toEqual([
      { type: "diagnostics.conversationAck", runId: "run-copy", sequence: 3 },
      { type: "diagnostics.conversationAck", runId: "run-copy", sequence: 3 },
    ])
    await f.service.copyConversation()
    expect(copied).toContain("草稿等待超时 5000 ms")
    expect(copied.match(/界面.*触发发送|触发发送/g)).toHaveLength(1)
    expect(copied).not.toContain("session-test")
  } finally {
    Object.assign(vscode.window, { showQuickPick: picker })
    Object.assign(vscode.env, { clipboard: originalClipboard })
    await f.close()
  }
})

test("写入和保存屏障共用序号时，复制摘要和 ZIP 均报告缺失的落盘和回显", async () => {
  const f = await fixture()
  const output = await mkdtemp(join(tmpdir(), "chipmate-diagnostics-copy-"))
  const picker = vscode.window.showQuickPick
  const clipboard = vscode.env.clipboard
  let copied = ""
  try {
    Object.assign(vscode.window, { showQuickPick: async (items: unknown[]) => items[0] })
    Object.assign(vscode.env, { clipboard: { writeText: async (text: string) => { copied = text } } })
    const operation = { operationId: "fixture-copy", sessionID: "fixture-session", surfaceId: "fixture-surface" }
    const directory = "/repo"
    const time = new Date().toISOString()
    await f.service.handle({
      type: "diagnostics.conversation", runId: "fixture-run", timeZone: "Asia/Shanghai",
      records: [
        { ...operation, stage: "send-click", time, sequence: 1 },
        { ...operation, stage: "draft-request", time, sequence: 2, clientSeq: 2, draftKind: "write" },
        { ...operation, stage: "draft-request", time, sequence: 3, clientSeq: 2, draftKind: "barrier" },
        { ...operation, stage: "send-posted", time, sequence: 4, messageID: "fixture-user" },
      ],
    }, { ...operation, directory, post: () => undefined })
    conversationDiagnostic({ ...operation, stage: "send-received", messageID: "fixture-user" }, directory)
    conversationDiagnostic({
      ...operation, stage: "draft-ack", clientSeq: 2, draftKind: "write",
    }, directory)
    conversationDiagnostic({
      ...operation, stage: "draft-delivery", clientSeq: 2, draftKind: "barrier", result: "已交给 Webview 通道",
    }, directory)
    const request = { sessionID: "fixture-session", messageID: "fixture-assistant", parentID: "fixture-user", requestId: "fixture-model" }
    conversationDiagnostic({ ...request, stage: "provider-first-content" }, directory, "conversation.cli")
    conversationDiagnostic({ ...request, stage: "provider-finished" }, directory, "conversation.cli")
    for (let index = 0; index < 500; index++) await f.service.handle({
      type: "diagnostics.event", event: "error", message: "ResizeObserver loop completed with undelivered notifications.",
    }, { directory, post: () => undefined })
    await f.service.copyConversation()
    expect(copied).toContain("界面时区 Asia/Shanghai")
    const missing = copied.split("\n").find((line) => line.startsWith("缺少证据"))!
    expect(missing).toMatch(/写入 草稿落盘/)
    expect(missing).not.toMatch(/保存屏障 草稿落盘/)
    expect(missing).toMatch(/扩展收到首段流式回复.*界面显示首段回复/)
    expect(missing).toContain("回执已发出，未观察到界面接收")
    expect(copied).not.toContain("fixture-user")
    expect(copied).toMatch(/布局通知告警汇总[^\n]*×500/)
    const end = Date.now()
    const signal = AbortSignal.timeout(5000)
    const traces = await readConversation(directory, 0, end, signal)
    const bundle = await buildBundle({
      root: output, salt: "测试盐", version: "测试", platform: process.platform, from: new Date(0).toISOString(),
      to: new Date(end).toISOString(), description: "", environment: {}, records: traces.records, sources: [],
    }, signal)
    const zipped = await Bun.$`unzip -p ${bundle.path} conversation-summary.md`.text()
    const jsonl = await Bun.$`unzip -p ${bundle.path} "*conversation.webview.jsonl"`.text()
    expect(zipped).toContain(missing)
    expect(jsonl).toContain('"draftKind":"write"')
    expect(jsonl).toContain('"draftKind":"barrier"')
    expect(jsonl).toContain('"timeZone":"Asia/Shanghai"')
    expect(jsonl).not.toContain("fixture-user")
  } finally {
    Object.assign(vscode.window, { showQuickPick: picker })
    Object.assign(vscode.env, { clipboard })
    await f.close()
    await rm(output, { recursive: true, force: true })
  }
})

test("宿主在收到请求前被阻塞也会保留同期停顿证据", async () => {
  const f = await fixture()
  try {
    const directory = "/repo"
    const since = Date.now()
    Bun.sleepSync(420)
    await Bun.sleep(25)
    const { records } = await readConversation(directory, since, Date.now(), AbortSignal.timeout(2500))
    expect(records.some((record) => {
      const data = record.data as { stage?: string; elapsed?: number } | undefined
      return data?.stage === "host-event-loop" && (data.elapsed ?? 0) >= 100
    })).toBe(true)
  } finally {
    await f.close()
  }
})

test("界面中断时只保留已知的发送原因", async () => {
  const f = await fixture()
  try {
    const reasons = ["后端连接尚未恢复", "登录状态正在恢复", "原提交正在恢复", "输入页面已关闭", "当前输入已切换会话", "会话写权已换代", "当前页面未持有会话写权"]
    const time = new Date().toISOString()
    await f.service.handle({
      type: "diagnostics.conversation", runId: "send-interrupted", timeZone: "Asia/Shanghai",
      records: [...reasons, "用户输入的任意正文"].map((result, index) => ({
        stage: "send-abandoned", sequence: index + 1, time, operationId: "interrupted", result,
      })),
    }, f.surface)
    const traces = await readConversation(f.surface.directory, 0, Date.now(), AbortSignal.timeout(5000))
    const events = traces.records.filter(record => record.data.stage === "send-abandoned")
    expect(events).toHaveLength(reasons.length + 1)
    expect(events.map(record => record.data.result).filter(Boolean).sort()).toEqual([...reasons].sort())
  } finally {
    await f.close()
  }
})
