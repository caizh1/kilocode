import * as vscode from "vscode"
import { chromium, expect, type Locator, type Page } from "@playwright/test"
import { test } from "bun:test"
import { join, resolve } from "node:path"
import { Database } from "bun:sqlite"
import { anonymous } from "@opencode-ai/core/chipmate/diagnostics/redact"
import { snapshot } from "@opencode-ai/core/chipmate/diagnostics/store"
import { createChipMateClient } from "@chipmate/sdk/v2/client"
import { mkdtemp, realpath, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { SessionSurfaceCoordinator } from "../../src/services/session-surface/coordinator"
import { ChipMateProvider, unwrapSyncEvent } from "../../src/ChipMateProvider"
import { conversationStore, initializeDiagnostics } from "../../src/services/diagnostics/record"
import type { ConversationTrace } from "../../src/shared/conversation-trace"
import { abortSession } from "../../src/chipmate-provider/abort"
import { DiagnosticsService } from "../../src/services/diagnostics/service"
import { buildBundle } from "../../src/services/diagnostics/bundle"
import { conversationReports, readConversation } from "../../src/services/diagnostics/conversation"
import { SessionQueueCache } from "../../src/services/cli-backend/session-queue-cache"
import { reviewQueueModel, verifyReviewQueue } from "../helpers/review-queue-flow"

const imageData = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNwaDjwHwAFBAKAPJ4DgAAAAABJRU5ErkJggg=="

async function pasteImage(input: Locator) {
  await input.evaluate((element, encoded) => {
    const data = new DataTransfer()
    data.items.add(new File([Uint8Array.from(atob(encoded), (char) => char.charCodeAt(0))], "fixture-image.png", { type: "image/png" }))
    element.dispatchEvent(new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }))
  }, imageData)
}

async function inputDuringStall(page: Page, target: Locator, enter = false) {
  if (enter) await target.focus()
  const box = (await target.boundingBox())!
  const mouse = { x: box.x + box.width / 2, y: box.y + box.height / 2, button: "left", clickCount: 1 } as const
  const cdp = await page.context().newCDPSession(page)
  const blocked = Promise.withResolvers<void>()
  await page.exposeFunction("tabTestBlocked", () => blocked.resolve())
  await page.evaluate((enter) => {
    const fixture = window as typeof window & { tabTestBlocked(): Promise<void>; tabTestDelay?: number }
    document.addEventListener(enter ? "keydown" : "click", (event) => {
      if (event.isTrusted) fixture.tabTestDelay = performance.now() - event.timeStamp
    }, { capture: true, once: true })
    setTimeout(() => {
      void fixture.tabTestBlocked()
      const until = performance.now() + 5300
      while (performance.now() < until) {
        // 模拟模型输出期间的主线程阻塞。
      }
    }, 50)
  }, enter)
  await blocked.promise
  const start = performance.now()
  try {
    if (enter) {
      await cdp.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 })
      await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 })
    } else await Promise.all([
      cdp.send("Input.dispatchMouseEvent", { type: "mousePressed", buttons: 1, ...mouse }),
      cdp.send("Input.dispatchMouseEvent", { type: "mouseReleased", buttons: 0, ...mouse }),
    ])
    const queued = await page.evaluate(() => (window as typeof window & { tabTestDelay?: number }).tabTestDelay)
    return { start, queued: queued ?? 0 }
  } finally {
    await cdp.detach()
  }
}

const scenarios = [
  ["草稿", "切到输出中会话旁的标签并连点发送，后端只接受一份草稿"],
  ["切换", "标签点击等待主线程五秒，摘要应计入排队时间"],
  ["交接", "普通文本交给 CLI 前等待五秒，摘要和 ZIP 应指出该阶段"],
  ["回程", "CLI 已创建消息，HTTP 回应晚到时摘要应保留两端证据"],
  ["重试", "HTTP 重试保持用户消息 ID，两次收件证据独立"],
  ["已入库错误回执", "入库后收到 503 时按原编号确认，只派发一次"],
  ["兼容", "旧 CLI 缺少 HTTP 收件记录时仍接收普通消息"],
  ["发送点击", "鼠标发送在界面排队五秒，复制和 ZIP 均能定位"],
  ["发送回车", "Enter 发送在界面排队五秒，复制和 ZIP 均能定位"],
  ["停止关闭", "发送在途时点停止立即关面板，保留用户消息并阻止模型执行"],
  ["写入中断", "入库前中断真实 CLI，未确认时保留图片和正文"],
  ["写入时终止", "正文已入事务而附件尚未写入时终止进程，恢复完整草稿"],
  ["写入回滚", "附件写入失败时用户消息与入库回执一起回滚"],
  ["推理写入失败", "推理落盘失败后，多次重发保留一份原稿，恢复后只执行一次继续"],
  ["入库重连", "完整入库后丢回执，重启后按原编号确认历史且保留后写草稿"],
  ["退避耗时", "实际 HTTP 重试退避参与摘要和 ZIP 的慢操作排名"],
  ["入库耗时", "CLI 附件入库慢时，复制摘要与 ZIP 指向入库阶段"],
  ["运行停止", "按消息停止运行中的回复，之后的新一条不受迟到停止影响"],
  ["新会话停止重连", "新会话转正前按 Escape，关闭并重载宿主后只停止目标消息"],
  ["图片回执关闭", "发送图片入库后关闭面板，下一条只有文字"],
  ["重建后停止", "重建界面后停止指定消息，后一条队列消息照常完成"],
  ["迟到单停", "点击后目标自然结束，迟到的停止不会误伤已开始的下一条"],
  ["旧版单条停止", "旧 CLI 的单条停止不会清除队列"],
  ["旧版确认整停", "旧 CLI 只在用户明确选择后停止整个会话"],
  ["按轮次停止", "停止本轮时保留上一轮的后台任务与后一条队列消息"],
  ["停止审批", "停止后过期审批自动消失，下一条消息可直接发送"],
  ["审查建议与排队", "发送跳过可选审查，回答或批准后才继续原任务及队列"],
  ["停止后取回", "停止先送达而原发送丢失，重启后取回图文和下一稿"],
] as const
type Scenario = (typeof scenarios)[number][0]
const selected = process.env.CHIPMATE_TEST_CONVERSATION_CASE
if (selected) {
  const row = scenarios.find(([name]) => name === selected)
  if (!row) throw new Error("未知的对话诊断测试场景")
  test.skipIf(row[0] === "写入时终止" && process.platform === "win32")(row[1], () => conversation(row[0]), 75_000)
} else {
  // 每个场景单独持有扩展诊断状态、浏览器和 CLI，避免前一个的待回调进入下一个场景。
  test.each(scenarios)("%s · %s", async (scenario) => {
    const child = Bun.spawn([process.execPath, "test", import.meta.path], {
      env: { ...process.env, CHIPMATE_TEST_CONVERSATION_CASE: scenario },
      stdout: "inherit",
      stderr: "inherit",
      windowsHide: true,
    })
    expect(await child.exited).toBe(0)
  }, 85_000)
}

async function conversation(scenario: Scenario) {
  const root = resolve(import.meta.dir, "../..")
  const tmp = await realpath(await mkdtemp(join(tmpdir(), "chipmate-session-send-")))
  let coord = new SessionSurfaceCoordinator({ globalStorageUri: { fsPath: tmp } })
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      const p = new URL(req.url).pathname
      if (p === "/")
        return new Response(
          '<html lang="zh"><meta charset="utf-8"><link rel="stylesheet" href="/webview.css"><body class="vscode-dark"><div id="root"></div><script type="module" src="/webview.js"></script></body></html>',
          { headers: { "content-type": "text/html" } },
        )
      const f = Bun.file(join(root, "dist", p))
      return (await f.exists()) ? new Response(f) : new Response(null, { status: 404 })
    },
  })
  const browser = await chromium.launch({ headless: true })
  let page = await browser.newPage({ viewport: { width: 800, height: 900 } })
  const post = (m) =>
    page.evaluate((m) => window.dispatchEvent(new MessageEvent("message", { data: m })), m).catch(() => {})
  const asks: string[] = [],
    sends: Array<{ id: string; session: string; 内容: string; 授权: boolean }> = []
  const traceEvents: ConversationTrace[] = []
  const held: Array<{ type: "sessionSurface.draft.ack"; clientSeq: number; operationId?: string }> = []
  let returned = 0
  const storage = join(tmp, "host")
  const diagnostics = join(storage, "diagnostics", "records")
  const salt = anonymous(storage)
  let startedA = false
  const releaseA = Promise.withResolvers<void>()
  const releaseB = Promise.withResolvers<void>()
  const releaseRequest = Promise.withResolvers<void>()
  const releaseCreation = Promise.withResolvers<void>()
  const releaseStop = Promise.withResolvers<void>()
  const releaseFollowup = Promise.withResolvers<void>()
  let stopWaiting = false
  let authorizingCreation = false
  let creatingSession = false
  let blockStops = false
  let storedStops = 0
  let modelStartsB = 0
  let modelCancelsB = 0
  const txt = "同一份待确认草稿"
  const scopedStop = scenario === "按轮次停止"
  const approvalStop = scenario === "停止审批"
  const reviewWait = scenario === "审查建议与排队"
  const showQuestion = Promise.withResolvers<void>()
  const previousPrompt = "上一轮启动独立统计"
  let earlierChild: string | undefined
  const children = new Map(["上一轮后台统计", "本轮后台统计", "本轮追加统计"].map((text) => [text, {
    release: Promise.withResolvers<void>(), started: false, cancelled: false,
  }]))
  const modelServer = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    idleTimeout: 0,
    async fetch(request) {
      const waiting = request.signal
      const payload = await request.json()
      const body = JSON.stringify(payload)
      const tail = payload.messages.at(-1)
      const requestText = tail?.role === "user" ? JSON.stringify(tail) : ""
      const child = scopedStop && [...children].find(([name]) => requestText.includes(name))?.[1]
      const long = body.includes("让甲持续输出")
      if (reviewWait && !long) return reviewQueueModel(payload.messages, join(tmp, "sample.txt"), showQuestion.promise)
      const measureB = (scopedStop ? !child && body.includes(txt) && !requestText.includes("排队的乙第二条") : body.includes(txt))
      if (measureB) {
        modelStartsB++
        waiting.addEventListener("abort", () => modelCancelsB++, { once: true })
      }
      const chunk = (delta: object, finish_reason: string | null) =>
        "data: " +
        JSON.stringify({
          id: "测试",
          object: "chat.completion.chunk",
          created: 1,
          model: "test",
          choices: [{ index: 0, delta, finish_reason }],
        }) +
        "\n\n"
      if (scenario === "推理写入失败" && requestText.includes(txt)) {
        return new Response(
          chunk({ reasoning_content: "流式推理片段" }, null) + chunk({ content: "准备作答" }, null) +
            chunk({}, "stop") + "data: [DONE]\n\n",
          { headers: { "content-type": "text/event-stream" } },
        )
      }
      const tool = (name: string, ...argumentsList: object[]) => new Response(
        chunk({ tool_calls: argumentsList.map((args, index) =>
          ({ index, id: `call_${name}_${index}`, type: "function", function: { name, arguments: JSON.stringify(args) } })) }, null) +
        chunk({}, "tool_calls") + "data: [DONE]\n\n",
        { headers: { "content-type": "text/event-stream" } },
      )
      if (approvalStop && measureB && modelStartsB === 1) return tool("read", { filePath: join(tmp, "sample.txt") })
      if (scopedStop && (requestText.includes(previousPrompt) || requestText.includes(txt))) {
        const prompt = requestText.includes(previousPrompt) ? "上一轮后台统计" : "本轮后台统计"
        const task = { description: prompt, prompt, subagent_type: "explore", background: true }
        if (prompt === "本轮后台统计" && earlierChild) {
          return tool("task", task, { ...task, description: "本轮追加统计", prompt: "本轮追加统计", task_id: earlierChild })
        }
        return tool("task", task)
      }
      return new Response(
        new ReadableStream({
          async start(controller) {
            controller.enqueue(new TextEncoder().encode(chunk({ content: "受控输出" }, null)))
            if (child) {
              child.started = true
              waiting.addEventListener("abort", () => {
                child.cancelled = true
                child.release.resolve()
              }, { once: true })
              await child.release.promise
            }
            if (long) {
              startedA = true
              await releaseA.promise
            }
            if (measureB) {
              await Bun.sleep(221)
              if (!waiting.aborted) controller.enqueue(new TextEncoder().encode(chunk({ content: "下一段" }, null)))
              await releaseB.promise
            }
            if (scenario === "迟到单停" && body.includes("排队的乙第二条")) await releaseFollowup.promise
            if (!waiting.aborted) controller.enqueue(new TextEncoder().encode(chunk({}, "stop") + "data: [DONE]\n\n"))
            controller.close()
          },
        }),
        { headers: { "content-type": "text/event-stream" } },
      )
    },
  })
  const config = {
    model: "test/test",
    formatter: false,
    lsp: false,
    snapshot: false,
    ...(scopedStop && { permission: { "*": "allow" } }),
    ...((approvalStop || reviewWait) && { permission: { read: "ask" } }),
    provider: {
      test: {
        name: "测试",
        npm: "@ai-sdk/openai-compatible",
        options: { baseURL: modelServer.url.origin + "/v1", apiKey: "qa-placeholder" },
        models: { test: { name: "测试", attachment: true, modalities: { input: ["text", "image"], output: ["text"] }, limit: { context: 128000, output: 2000 } } },
      },
    },
  }
  if (approvalStop || reviewWait) await Bun.write(join(tmp, "sample.txt"), "复审用本地样本")
  const gate = join(tmp, "before-part.json")
  const preloader = join(tmp, "before-part.ts")
  const gateReached = join(tmp, "part-wait.txt")
  if (scenario === "写入时终止" || scenario === "入库耗时") {
    // 只拦截指定会话的实际 SQLite 附件写入。没有替换路由、数据库或确认逻辑。
    await Bun.write(preloader, `
      import { Database } from "bun:sqlite"
      import { existsSync, readFileSync, unlinkSync, writeFileSync } from "node:fs"
      const gate = ${JSON.stringify(gate)}
      const reached = ${JSON.stringify(gateReached)}
      const seen = new WeakSet()
      for (const method of ["query", "prepare"]) {
        const prepare = Database.prototype[method]
        Database.prototype[method] = function (sql, ...args) {
          const statement = prepare.call(this, sql, ...args)
          const normalized = sql.trim().toLowerCase().replaceAll('"', "").replaceAll(String.fromCharCode(96), "")
          if (!normalized.startsWith("insert into part") || seen.has(statement))
            return statement
          seen.add(statement)
          for (const name of ["all", "values", "run", "get"]) {
            const execute = statement[name].bind(statement)
            statement[name] = (...params) => {
              if (existsSync(gate)) {
                const config = JSON.parse(readFileSync(gate, "utf8"))
                const values = params.flat()
                if (values.includes(config.sessionID) && values.some((value) => typeof value === "string" && value.includes('"type":"file"'))) {
                  unlinkSync(gate)
                  if (config.pause) {
                    const { total } = this.query("SELECT count(*) AS total FROM message WHERE session_id = ?").get(config.sessionID)
                    writeFileSync(reached, String(total))
                    process.kill(process.pid, "SIGSTOP")
                  } else {
                    const start = performance.now()
                    Bun.sleepSync(5300)
                    writeFileSync(reached, String(performance.now() - start))
                  }
                }
              }
              return execute(...params)
            }
          }
          return statement
        }
      }
    `)
  }
  const legacy = scenario === "旧版单条停止" || scenario === "旧版确认整停"
  const oldCLI = legacy && process.env.CHIPMATE_TEST_LEGACY_CLI
  const launch = () => {
    const child = Bun.spawn([
      "bun", "--conditions=node",
      ...(scenario === "写入时终止" || scenario === "入库耗时" ? [`--preload=${preloader}`] : []),
      "src/index.ts", "serve", "--port", "0",
    ], {
      cwd: oldCLI || resolve(root, "../opencode"),
      windowsHide: true,
      stdout: "pipe",
      stderr: "ignore",
      env: {
        ...globalThis.process.env,
        CHIPMATE_CLIENT: "cli",
        ...(scopedStop && { CHIPMATE_EXPERIMENTAL_BACKGROUND_SUBAGENTS: "true" }),
        XDG_CONFIG_HOME: join(tmp, "config"),
        XDG_DATA_HOME: join(tmp, "data"),
        XDG_CACHE_HOME: join(tmp, "cache"),
        XDG_STATE_HOME: join(tmp, "state"),
        CHIPMATE_SERVER_PASSWORD: "",
        CHIPMATE_DISABLE_MODELS_FETCH: "1",
        CHIPMATE_DISABLE_DEFAULT_PLUGINS: "1",
        CHIPMATE_CONFIG_CONTENT: JSON.stringify(config),
        CHIPMATE_DB: join(tmp, "conversation.sqlite"),
        CHIPMATE_DIAGNOSTICS_DIR: diagnostics,
        CHIPMATE_DIAGNOSTICS_SALT: salt,
        CHIPMATE_DIAGNOSTICS_WORKSPACE: tmp,
      },
    })
    let address: string | undefined
    void (async () => {
      const decoder = new TextDecoder()
      let buffer = ""
      for await (const bytes of child.stdout) {
        if (address) continue
        buffer = (buffer + decoder.decode(bytes, { stream: true })).slice(-4096)
        address = /chipmate server listening on (http:\/\/[^\s]+)\r?\n/.exec(buffer)?.[1]
      }
    })().catch((error) => console.log("无法读取测试 CLI 的启动信息", error.name))
    return { child, address: () => address }
  }
  let cli = launch()
  let idA = "",
    idB = ""
  let promotedSession = ""
  let handoff = 0
  const attempts: string[] = []
  let startedRequest = false
  let accepted = false
  let stopped = false
  let retryWait = 0
  let receivedBeforeLoss = false
  let lastAttempt = 0
  let lostBody: string | undefined
  const transport = (baseUrl: string) => createChipMateClient({
    baseUrl, directory: tmp, headers: { connection: "close" },
    async fetch(request) {
      const path = new URL(request.url).pathname
      if (legacy && !oldCLI && path === "/experimental/capabilities") return Response.json({ backgroundSubagents: false })
      if (legacy && !oldCLI && path.startsWith("/session/" + idB + "/prompt_async/")) return new Response(null, { status: 404 })
      if (legacy && !oldCLI && path === "/session/" + idB + "/prompt_async" && request.method === "POST") {
        const headers = new Headers(request.headers)
        headers.delete("x-chipmate-prompt-receipt")
        return fetch(new Request(request, { headers }))
      }
      if (authorizingCreation && path === "/session" && request.method === "POST") {
        creatingSession = true
        await releaseCreation.promise
        const result = await fetch(request)
        promotedSession = (await result.clone().json()).id
        return result
      }
      if (promotedSession && path.startsWith("/session/" + promotedSession + "/prompt_async")) {
        if (path.endsWith("/stop") && blockStops) throw new TypeError("测试中停止传输暂不可用")
        if (path.endsWith("/prompt_async")) {
          startedRequest = true
          await releaseRequest.promise
        }
      }
      if (scenario === "兼容" && path.startsWith("/session/" + idB + "/prompt_async/"))
        return new Response(null, { status: 404 })
      if (path.startsWith("/session/" + idB + "/prompt_async/") && path.endsWith("/stop")) {
        if (scenario === "迟到单停") {
          stopWaiting = true
          await releaseStop.promise
        }
        const result = await fetch(request)
        if (result.ok) stopped = true
        return result
      }
      if (path !== "/session/" + idB + "/prompt_async") return fetch(request)
      startedRequest = true
      if (scenario === "停止关闭") await releaseRequest.promise
      if (scenario === "停止后取回" && !releaseRecovered) {
        lostBody ??= await request.clone().text()
        await releaseRequest.promise
        throw new TypeError("受控丢弃原发送，停止请求正常送达")
      }
      const attempt = request.headers.get("x-chipmate-trace-attempt")
      if (attempt) attempts.push(attempt)
      if (scenario === "退避耗时") {
        if (!lastAttempt) {
          lastAttempt = performance.now()
          return Response.json({ message: "测试中的短暂不可用" }, { status: 503, headers: { "retry-after": "5.3" } })
        }
        retryWait = performance.now() - lastAttempt
      }
      if (scenario === "重试" && attempts.length === 1)
        return Response.json({ name: "UnknownError", data: { message: "测试中的短暂不可用" } }, {
          status: 503, headers: { "retry-after": "0.02" },
        })
      if (scenario === "兼容") {
        const headers = new Headers(request.headers)
        headers.delete("x-chipmate-trace-attempt")
        headers.delete("x-chipmate-prompt-receipt")
        return fetch(new Request(request, { headers }))
      }
      if (scenario === "交接") {
        const started = performance.now()
        await Bun.sleep(5300)
        handoff = performance.now() - started
        return fetch(request)
      }
      const response = await fetch(request)
      if (scenario === "已入库错误回执" && !receivedBeforeLoss) {
        receivedBeforeLoss = response.headers.get("x-chipmate-prompt-saved") === "1"
        if (!receivedBeforeLoss) throw new Error("测试没有真实完整入库的原回执")
        return Response.json({ message: "受控丢弃已入库的 HTTP 回执" }, { status: 503 })
      }
      if (scenario === "图片回执关闭" && !receivedBeforeLoss) {
        receivedBeforeLoss = response.headers.get("x-chipmate-prompt-saved") === "1"
        await releaseRequest.promise
      }
      if (scenario === "入库重连" && !receivedBeforeLoss) {
        receivedBeforeLoss = response.headers.get("x-chipmate-prompt-saved") === "1"
        await releaseRequest.promise
        throw new Error("测试中丢弃已经入库的 HTTP 回执")
      }
      if (scenario === "回程") await Bun.sleep(1600)
      return response
    },
  })
  let releaseRecovered = false
  let client: ReturnType<typeof transport>
  const connectCLI = async () => {
    await expect.poll(() => {
      if (cli.child.exitCode !== null) throw new Error(`测试 CLI 启动失败，退出码 ${cli.child.exitCode}`)
      return cli.address()
    }, { timeout: 25_000 }).toBeTruthy()
    client = transport(cli.address()!)
  }
  let hold = false,
    closing = false,
    holdB = scenario === "草稿"
  const bSnapshots = []
  const info = (k) => ({
    id: k,
    title: k === idA ? "测试甲" : "测试乙",
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  })
  const model = { providerID: "test", modelID: "test" }
  const providers = {
    type: "providersLoaded",
    providers: {
      test: {
        id: "test",
        name: "测试",
        env: [],
        models: { test: { id: "test", name: "测试", limit: { context: 128000, output: 2000 } } },
      },
    },
    connected: ["test"],
    defaults: { test: "test" },
    defaultSelection: model,
    authMethods: {},
    authStates: {},
  }
  const subscriptions: Array<{ dispose(): void }> = []
  const context = {
    globalStorageUri: { fsPath: storage }, extension: { packageJSON: { version: "测试" } }, subscriptions,
    secrets: { onDidChange: () => ({ dispose() {} }) },
  }
  const background = initializeDiagnostics(context as never)
  const hostStore = conversationStore()!
  const signal = new AbortController()
  let consume: Promise<void> | undefined
  type SubmissionEvent = { type: string; properties?: unknown }
  const submissionEvents = new Set<(event: SubmissionEvent) => void>()
  const connection = {
    getClient: () => client,
    onStateChange: () => () => {},
    onEvent: (listener: (event: SubmissionEvent) => void) => {
      submissionEvents.add(listener)
      return () => { submissionEvents.delete(listener) }
    },
    recordPermissionDirectory: () => undefined,
    getPermissionDirectory: () => undefined,
    clearPermissionDirectory: () => undefined,
    prunePermissionDirectories: () => undefined,
    recordQuestionDirectory: () => undefined,
    getQuestionDirectory: () => undefined,
    clearQuestionDirectory: () => undefined,
    pruneQuestionDirectories: () => undefined,
    getQuestionRevision: () => 0,
    recordMessageSessionId: () => undefined,
    resolveEventSessionId: (event: { properties?: { sessionID?: string } }) => event.properties?.sessionID,
    registerVisible: () => undefined,
    registerAttached: () => undefined,
    unregisterVisible: () => undefined,
    unregisterAttached: () => undefined,
  }
  coord.connectSubmissions(connection)
  const folders = vscode.workspace.workspaceFolders
  Object.assign(vscode.workspace, { workspaceFolders: [{ name: "测试", index: 0, uri: vscode.Uri.file(tmp) }] })
  let delayHost = false
  const createProvider = () => new ChipMateProvider({} as never, connection as never, undefined, {
    surface: { id: "sidebar", kind: "sidebar", coordinator: coord },
    beforePrompt: async () => { if (delayHost) await Bun.sleep(1250) },
  })
  let provider = createProvider()
  const service = new DiagnosticsService(context as never, connection as never)
  type Host = {
    handleEvent: (event: NonNullable<ReturnType<typeof unwrapSyncEvent>>, directory: string) => void
    setupWebviewMessageHandler(view: Pick<vscode.Webview, "onDidReceiveMessage">): void
    trackedSessionIds: Set<string>
    contextSessionID: string
    isWebviewReady: boolean
    webview: { postMessage: (message: unknown) => Promise<boolean> }
  }
  let host = provider as unknown as Host
  const queue = new SessionQueueCache()
  const connectHost = () => {
    host.webview = { postMessage: async (message) => {
      if ((message as { type: string }).type === "sendMessageAccepted") accepted = true
      await post(message)
      return true
    } }
    host.trackedSessionIds.add(idA).add(idB)
    host.contextSessionID = idA
    host.isWebviewReady = true
  }
  try {
    await connectCLI()
    idA = (await client.session.create({ title: "测试甲" }, { throwOnError: true })).data.id
    idB = (await client.session.create({ title: "测试乙" }, { throwOnError: true })).data.id
    connectHost()
    const listening = Promise.withResolvers<void>()
    const sse = await client.global.event({ signal: signal.signal, sseMaxRetryAttempts: 1 })
    consume = (async () => {
      for await (const item of sse.stream) {
        listening.resolve()
        const event = unwrapSyncEvent(item.payload as Parameters<typeof unwrapSyncEvent>[0])
        if (event) for (const listener of submissionEvents) listener(event)
        if (event) queue.accept(event, tmp, () => undefined)
        if (event && (["message.updated", "message.part.updated", "message.part.delta", "session.queue.changed", "session.status", "session.error", "permission.asked"].includes(event.type) ||
          (reviewWait && /^(question|suggestion|permission)\./.test(event.type))))
          host.handleEvent(event, tmp)
      }
    })()
    void consume.catch(() => undefined)
    await Promise.race([
      listening.promise,
      new Promise<never>((_, reject) =>
        AbortSignal.timeout(5000).addEventListener("abort", () => reject(new Error("未收到 CLI 流式连接事件")), { once: true }),
      ),
    ])
    const mountView = async (active = idA) => {
      await page.route("**/*", (route) =>
        new URL(route.request().url()).hostname === "127.0.0.1" ? route.continue() : route.abort(),
      )
      page.setDefaultTimeout(5000)
      page.on("pageerror", (e) => console.log("界面异常", e.message.slice(0, 130)))
      const ready = Promise.withResolvers<void>()
      let dispatch: (message: unknown) => Promise<void>
      host.setupWebviewMessageHandler({ onDidReceiveMessage: (listener) => {
        dispatch = listener
        return { dispose() {} }
      } })
      await page.exposeFunction("probeHost", async (m) => {
        if (closing) return
        asks.push(m.type)
        if (m.type === "webviewReady") ready.resolve()
        if (m.type === "enterpriseAuthStatus") await post({ type: "enterpriseAuthState", state: { authenticated: true } })
        if (m.type === "requestProviders") await post(providers)
        if (m.type === "loadSessions") await post({ type: "sessionsLoaded", sessions: [info(idA), info(idB)] })
        if (m.type === "loadMessages")
          await post({ type: "messagesLoaded", sessionID: m.sessionID, mode: "replace", messages: [] })
        if (m.type === "sessionSurface.active" && m.key.kind === "session") host.contextSessionID = m.key.id
        if (m.type.startsWith("sessionSurface.")) await coord.handleMessage("sidebar", m)
        if (m.type === "sendMessage") {
          const authorized = coord.authorize("sidebar", m)
          sends.push({ id: m.messageID, session: m.sessionID, 内容: m.text, 授权: authorized })
          if (sends.length === 3) await Bun.sleep(1250)
          delayHost = sends.length === 4
          try {
            await dispatch(m)
          } finally {
            returned++
          }
        }
        if (m.type === "abort" || m.type === "stopSubmission") {
          await dispatch(m)
          if (m.type === "stopSubmission") storedStops++
        }
        if (reviewWait && ["questionReply", "permissionResponse", "suggestionAccept", "suggestionDismiss"].includes(m.type))
          await dispatch(m)
        if (m.type === "diagnostics.conversation") {
          traceEvents.push(...m.records)
          await service.handle(m, { directory: tmp, surfaceId: "sidebar", post: (message) => provider.postMessage(message) })
        }
      })
      await page.addInitScript(
        ({ idA, idB, active }) => {
          let state = { sidebarSessionTabIDs: [idA, idB], sidebarActiveSessionTabID: active }
          window.acquireVsCodeApi = () => ({
            postMessage: (m) => {
              void window.probeHost(m)
            },
            getState: () => state,
            setState: (s) => {
              state = s
            },
          })
        },
        { idA, idB, active },
      )
      await page.goto("http://127.0.0.1:" + server.port)
      await ready.promise
      await post({ type: "ready", workspaceDirectory: "/测试项目", vscodeLanguage: "zh", serverInfo: {} })
      await post(providers)
      await post({
        type: "agentsLoaded",
        defaultAgent: "build",
        agents: [{ name: "build", mode: "primary", permission: [] }],
      })
      await post({ type: "sessionsLoaded", sessions: [info(idA), info(idB)] })
      return coord.registerSurface({
        id: "sidebar",
        kind: "sidebar",
        post: (m) => {
          if (closing) return
          if (
            holdB &&
            ((m.type === "sessionSurface.draft.snapshot" && m.draft.key.id === idB) ||
              (m.type === "sessionSurface.binding" && m.state.key.id === idB))
          ) {
            bSnapshots.push(m)
            return
          }
          if (hold && m.type === "sessionSurface.draft.ack" && m.key.id === idB && m.operationId) held.push(m)
          else provider.postMessage(m)
        },
      })
    }
    let registration = await mountView()
    await client.session.promptAsync(
      {
        sessionID: idA,
        messageID: "msg_stream_control_a",
        model,
        parts: [{ type: "text", text: "让甲持续输出" }],
      },
      { throwOnError: true },
    )
    await expect.poll(() => startedA, { timeout: 20_000, message: "受控模型未收到甲的请求" }).toBe(true)
    await post({ type: "sessionStatus", sessionID: idA, status: "busy" })
    const input = page.locator("textarea.prompt-input"),
      button = page.locator('[data-ui="qa-action-submit"]')
    await input.waitFor()
    const tab = (index: number) => page.getByRole("tab").nth(index)
    if (reviewWait) {
      await tab(1).click()
      await verifyReviewQueue(page, client, idB, showQuestion.resolve)
      return
    }
    const read = () => readConversation(tmp, 0, Date.now(), AbortSignal.timeout(4000))
    const summaryFor = async (operation: string) =>
      conversationReports((await read()).records).find((report) => report.text.includes(operation))
    if (scenario === "推理写入失败") {
      await tab(1).click()
      await expect(input).toBeEditable()
      const db = new Database(join(tmp, "conversation.sqlite"))
      const history = async () => (await client.session.messages({ sessionID: idB }, { throwOnError: true })).data
      const users = async () => (await history()).filter(({ info }) => info.role === "user")
      const parked = page.getByText("已暂存一份草稿", { exact: true })
      try {
        db.exec("PRAGMA busy_timeout = 3000")
        db.exec(`CREATE TRIGGER fixture_part BEFORE INSERT ON part WHEN NEW.session_id = '${idB}' AND
          ((json_extract(NEW.data,'$.type') = 'reasoning' AND length(json_extract(NEW.data,'$.text')) > 0) OR
           (json_extract(NEW.data,'$.type') = 'text' AND json_extract(NEW.data,'$.text') = '继续'))
          BEGIN SELECT RAISE(ABORT,'测试中的原始异常正文'); END`)
        await input.fill(txt)
        await button.click()
        const alert = page.locator(".error-card-message").filter({ hasText: "SQLITE_CONSTRAINT" }).first()
        await expect(alert).toBeVisible()
        await expect(alert).not.toContainText("测试中的原始异常正文")
        const initialCalls = modelStartsB
        for (const expected of [2, 3]) {
          await input.fill("继续")
          await button.click()
          await expect.poll(() => returned).toBe(expected)
          const messageID = sends.at(-1)!.id
          expect((await client.session.promptSubmission({ sessionID: idB, messageID })).data)
            .toEqual({ state: "failed", saved: false })
          await expect(input).toHaveValue("继续")
          expect(await users()).toHaveLength(1)
          expect(modelStartsB).toBe(initialCalls)
          await expect(parked).toHaveCount(0)
        }
        db.exec("DROP TRIGGER fixture_part")
        releaseB.resolve()
        await button.click()
        await expect.poll(async () => (await history()).filter(({ info }) =>
          info.role === "assistant" && info.parentID === sends.at(-1)!.id && info.finish === "stop").length).toBe(1)
        expect(await users()).toHaveLength(2)
        expect(modelStartsB).toBe(initialCalls + 1)
        await expect(input).toHaveValue("")
        await expect(parked).toHaveCount(0)
      } finally {
        db.close()
      }
      return
    }
    if (scopedStop || approvalStop) {
      const history = async (sessionID = idB) =>
        (await client.session.messages({ sessionID }, { throwOnError: true })).data
      const previousID = "msg_previous_background"
      if (scopedStop) {
        await client.session.promptAsync({ sessionID: idB, messageID: previousID, model,
          parts: [{ type: "text", text: previousPrompt }],
        }, { throwOnError: true })
        await expect.poll(() => children.get("上一轮后台统计")!.started).toBe(true)
        await expect.poll(async () => (await history()).some(({ info }) =>
          info.role === "assistant" && info.parentID === previousID && info.finish === "stop")).toBe(true)
        earlierChild = (await client.session.children({ sessionID: idB }, { throwOnError: true })).data[0]?.id
        expect(earlierChild).toBeTruthy()
      }
      await tab(1).click()
      await expect(input).toBeEditable()
      await input.fill(txt)
      await button.click()
      await expect.poll(() => sends.length).toBe(1)
      const first = sends[0]!.id
      const dock = page.locator('[data-component="permission-shortcuts"]')
      const pending = async () => (await client.permission.list({ directory: tmp }, { throwOnError: true })).data.filter((x) => x.sessionID === idB)
      if (approvalStop) {
        await expect.poll(async () => (await pending()).length).toBe(1)
        await expect(dock).toBeVisible()
      } else {
        await expect.poll(() => children.get("本轮后台统计")!.started).toBe(true)
        await expect.poll(async () => (await history()).some(({ parts }) => parts.some((part) =>
          part.type === "tool" && part.state.status === "completed" && part.state.output.includes("Background task updated")))).toBe(true)
        await input.fill("排队的乙第二条")
        await button.click()
        await expect.poll(() => sends.length).toBe(2)
        await expect.poll(() => {
          let queued: string[] = []
          queue.replay((event) => { if (event.properties.sessionID === idB) queued = event.properties.queued })
          return queued
        }).toContain(sends[1]!.id)
      }
      await page.getByRole("button", { name: "停止", exact: true }).click()
      await expect.poll(async () => (await client.session.promptSubmission({ sessionID: idB, messageID: first })).data)
        .toEqual({ state: "stopped", saved: true })
      if (approvalStop) {
        await expect.poll(async () => (await pending()).length).toBe(0)
        await expect(dock).toHaveCount(0)
        releaseB.resolve()
        await input.fill("排队的乙第二条")
        await button.click()
        await expect.poll(() => sends.length).toBe(2)
      } else {
        const older = children.get("上一轮后台统计")!
        await expect.poll(() => children.get("本轮后台统计")!.cancelled).toBe(true)
        expect(older.cancelled).toBe(false)
        older.release.resolve()
        await expect.poll(async () => (await history(earlierChild!)).some(({ info }) =>
          info.role === "assistant" && info.finish === "stop" && !info.error)).toBe(true)
        expect(children.get("本轮追加统计")!.started).toBe(false)
        expect((await history(earlierChild!)).filter(({ info }) => info.role === "user")).toHaveLength(1)
      }
      await expect.poll(async () => (await history()).filter(({ info }) => info.role === "user" && info.id === sends[1]!.id).length).toBe(1)
      await expect.poll(async () => (await history()).some(({ info }) =>
        info.role === "assistant" && info.parentID === sends[1]!.id && info.finish === "stop")).toBe(true)
      expect(asks.filter((name) => name === "abort")).toHaveLength(0)
      return
    }
    if (["图片回执关闭", "重建后停止", "迟到单停", "旧版单条停止", "旧版确认整停", "停止后取回"].includes(scenario)) {
      const key = { kind: "session" as const, id: idB }
      const history = async () => (await client.session.messages({ sessionID: idB }, { throwOnError: true })).data
      const users = async () => (await history()).filter(({ info }) => info.role === "user")
      const images = page.locator(".image-attachments img")
      const reopen = async () => {
        page = await browser.newPage({ viewport: { width: 440, height: 900 } })
        registration = await mountView(idB)
        // 和真实扩展初次连接一样，向新页面转发最新的后端队列状态。
        queue.replay((event) => host.handleEvent(event, tmp))
        await expect.poll(() => coord.keyForSurface("sidebar")).toEqual(key)
        await expect(page.locator("textarea.prompt-input")).toBeEditable()
      }
      const closePage = async () => { await page.close(); registration.dispose() }
      await tab(1).click()
      await expect(input).toBeEditable()
      await input.fill(txt)
      if (scenario === "图片回执关闭" || scenario === "停止后取回") {
        await pasteImage(input)
        await expect(images).toHaveCount(1)
      }
      await button.click()
      await expect.poll(() => sends.length).toBe(1)
      const first = sends[0]!.id
      const target = { sessionID: idB, messageID: first }
      const status = async () => (await client.session.promptSubmission(target)).data
      if (scenario === "图片回执关闭") {
        await expect.poll(() => receivedBeforeLoss).toBe(true)
        expect((await users())[0]?.parts.filter((part) => part.type === "file")).toHaveLength(1)
        expect(accepted).toBe(false)
        await closePage()
        releaseRequest.resolve()
        await expect.poll(() => returned).toBe(1)
        await reopen()
        const next = page.locator("textarea.prompt-input")
        await expect(next).toHaveValue("")
        await expect(page.locator(".image-attachments img")).toHaveCount(0)
        releaseB.resolve()
        await next.fill("只发送第二条文字")
        await page.locator('[data-ui="qa-action-submit"]').click()
        await expect.poll(async () => (await users()).length).toBe(2)
        expect((await users()).find(({ info }) => info.id !== first)?.parts.filter((part) => part.type === "file")).toHaveLength(0)
        return
      }
      if (scenario === "停止后取回") {
        await expect.poll(() => !!lostBody).toBe(true)
        const next = "停止前写下的下一条"
        await input.fill(next)
        await input.press("Escape")
        await expect.poll(status).toEqual({ state: "stopping", saved: false, stopBeforeIntake: true })
        await expect.poll(async () => (await coord.draftSnapshot(key)).content.text).toBe(next)
        await closePage()
        releaseRequest.resolve()
        await expect.poll(() => returned, { timeout: 15_000 }).toBe(1)
        provider.dispose()
        coord.dispose()
        signal.abort()
        cli.child.kill("SIGKILL")
        await cli.child.exited
        cli = launch()
        await connectCLI()
        coord = new SessionSurfaceCoordinator({ globalStorageUri: { fsPath: tmp } })
        coord.connectSubmissions(connection)
        provider = createProvider()
        host = provider as unknown as Host
        connectHost()
        await reopen()
        await coord.submissions.recheck()
        expect(await users()).toHaveLength(0)
        expect(modelStartsB).toBe(0)
        const editor = page.locator("textarea.prompt-input")
        const image = page.locator(".image-attachments img")
        await expect(editor).toHaveValue(next)
        await expect(page.getByText("已停止该消息，原稿尚未入库")).toBeVisible()
        await page.setViewportSize({ width: 240, height: 900 })
        const recover = page.getByRole("button", { name: "暂存当前草稿并取回" })
        await expect(recover).toBeVisible()
        expect(await recover.evaluate((node) => node.getBoundingClientRect().right <= window.innerWidth)).toBe(true)
        await recover.press("Enter")
        await expect(editor).toHaveValue(txt)
        await expect(image).toHaveAttribute("src", `data:image/png;base64,${imageData}`)
        await expect(page.getByText("已暂存一份草稿")).toBeVisible()
        // 迟到请求保留原编号，重放不能执行、重复入库或清空已取回的草稿。
        const late = () => fetch(new URL(`/session/${idB}/prompt_async`, cli.address()!), {
          method: "POST", headers: { "content-type": "application/json", "x-chipmate-prompt-receipt": "1" }, body: lostBody,
        })
        const replies = await Promise.all([late(), late()])
        expect(replies.every((reply) => reply.ok)).toBe(true)
        await expect.poll(status).toEqual({ state: "stopped", saved: true })
        await coord.submissions.recheck()
        expect((await users()).map(({ info }) => info.id)).toEqual([first])
        expect((await users())[0]?.parts.filter((part) => part.type === "file")).toHaveLength(1)
        expect(modelStartsB).toBe(0)
        await expect(editor).toHaveValue(txt)
        await closePage()
        await reopen()
        const restored = page.locator("textarea.prompt-input")
        await expect(restored).toHaveValue(txt)
        await page.getByRole("button", { name: "暂存当前草稿并取回" }).click()
        await expect(restored).toHaveValue(next)
        await expect(page.locator(".image-attachments img")).toHaveCount(0)
        await page.getByRole("button", { name: "暂存当前草稿并取回" }).click()
        await expect(restored).toHaveValue(txt)
        releaseRecovered = true
        releaseB.resolve()
        await page.locator('[data-ui="qa-action-submit"]').click()
        await expect.poll(() => sends.length).toBe(2)
        const second = sends[1]!.id
        expect(second).not.toBe(first)
        await expect.poll(async () => (await history()).filter(({ info }) => info.role === "assistant" && info.parentID === second && info.finish === "stop").length).toBe(1)
        expect(modelStartsB).toBe(1)
        await expect(page.getByText("已暂存一份草稿", { exact: true })).toHaveCount(1)
        return
      }

      const snapshot = () => {
        let result: { active?: string; queued: string[] } | undefined
        queue.replay((event) => { if (event.properties.sessionID === idB) result = event.properties })
        return result
      }
      await expect.poll(() => snapshot()?.active).toBe(first)
      await expect.poll(() => returned).toBe(1)
      if (scenario === "重建后停止") {
        await closePage()
        await reopen()
      }
      await page.locator("textarea.prompt-input").fill("排队的乙第二条")
      await page.locator('[data-ui="qa-action-submit"]').click()
      await expect.poll(() => sends.length).toBe(2)
      const second = sends[1]!.id
      await expect.poll(snapshot).toMatchObject({ active: first, queued: [second] })
      await page.getByRole("button", { name: "停止", exact: true }).click()
      if (legacy) {
        await expect(page.getByText("此后台仅支持停止整个会话", { exact: true })).toBeVisible()
        expect(asks.filter((type) => type === "abort")).toHaveLength(0)
        expect(modelCancelsB).toBe(0)
        expect(snapshot()).toMatchObject({ active: first, queued: [second] })
      } else if (scenario === "迟到单停") {
        await expect.poll(() => stopWaiting).toBe(true)
        releaseB.resolve()
        await expect.poll(() => snapshot()?.active).toBe(second)
        releaseStop.resolve()
        await expect.poll(() => stopped).toBe(true)
        expect(await status()).toEqual({ state: "finished", saved: true })
        expect(snapshot()?.active).toBe(second)
        releaseFollowup.resolve()
      } else {
        await expect.poll(status).toEqual({ state: "stopped", saved: true })
        expect(asks.filter((type) => type === "abort")).toHaveLength(0)
      }
      if (scenario === "旧版确认整停") {
        await page.getByRole("button", { name: "停止整个会话（含排队消息）" }).click()
        await expect.poll(() => modelCancelsB).toBe(1)
        await expect.poll(() => snapshot()?.queued.length).toBe(0)
        expect(modelStartsB).toBe(1)
        expect((await history()).some(({ info }) => info.role === "assistant" && info.parentID === second)).toBe(false)
      } else {
        releaseB.resolve()
        await expect.poll(async () => (await history()).filter(({ info }) => info.role === "assistant" && info.parentID === second && info.finish === "stop").length).toBe(1)
      }
      expect((await users()).map(({ info }) => info.id).sort()).toEqual([first, second].sort())
      return
    }
    if (scenario === "新会话停止重连") {
      await post({ type: "action", action: "plusButtonClicked" })
      await expect(page.getByRole("tab")).toHaveCount(3)
      await expect.poll(() => coord.keyForSurface("sidebar")?.kind).toBe("draft")
      await expect(input).toBeEditable()
      await input.fill(txt)
      authorizingCreation = blockStops = true
      await button.click()
      await expect.poll(() => creatingSession).toBe(true)
      const key = coord.keyForSurface("sidebar")!
      expect(key.kind).toBe("draft")
      await expect(page.getByRole("button", { name: "停止", exact: true })).toBeVisible()
      await input.press("Escape")
      await expect(page.getByText("停止待确认", { exact: true })).toBeVisible()
      await input.press("Escape")
      await expect.poll(() => storedStops).toBe(2)
      const messageID = sends[0]!.id
      expect(await coord.submissions.views(key)).toEqual([{ messageID, state: "stopping", canRestore: true }])
      releaseCreation.resolve()
      await expect.poll(() => startedRequest).toBe(true)
      const target = { sessionID: promotedSession, messageID }
      expect((await client.session.promptSubmission(target)).data).toEqual({ state: "missing", saved: false })
      await page.close()
      provider.dispose()
      coord.dispose()
      const reopened = new SessionSurfaceCoordinator({ globalStorageUri: { fsPath: tmp } })
      try {
        const key = { kind: "session" as const, id: promotedSession }
        expect(await reopened.submissions.views(key)).toEqual([{ messageID, state: "stopping", canRestore: true }])
        blockStops = false
        reopened.submissions.connect({ getClient: () => client, onStateChange: () => () => {}, onEvent: () => () => {} })
        await expect.poll(async () => (await client.session.promptSubmission(target)).data)
          .toEqual({ state: "stopping", saved: false, stopBeforeIntake: true })
        releaseRequest.resolve()
        await expect.poll(async () => (await client.session.promptSubmission(target)).data)
          .toEqual({ state: "stopped", saved: true })
        await expect.poll(() => reopened.submissions.views(key)).toEqual([])
        const users = (await client.session.messages({ sessionID: promotedSession }, { throwOnError: true })).data
          .filter(({ info }) => info.role === "user")
        expect(users.map(({ info }) => info.id)).toEqual([messageID])
        expect(modelStartsB).toBe(0)
      } finally {
        reopened.dispose()
      }
      return
    }
    if (scenario === "切换") {
      // 先打开乙再返回甲，确保测量的是已打开标签的真实切换。
      await tab(1).click()
      await expect(tab(1)).toHaveAttribute("aria-selected", "true")
      await expect(input).toBeEditable()
      await tab(0).click()
      await expect(tab(0)).toHaveAttribute("aria-selected", "true")
      await expect(input).toBeEditable()
      await expect.poll(() => traceEvents.some((event) => event.stage === "input-ready" && event.sessionID === idA)).toBe(true)
      const measured = await inputDuringStall(page, tab(1))
      await expect(tab(1)).toHaveAttribute("aria-selected", "true")
      await expect(input).toBeEditable()
      const elapsed = performance.now() - measured.start
      await expect.poll(() => traceEvents.filter((event) => event.stage === "input-ready" && event.sessionID === idB).length).toBe(2)
      const ready = traceEvents.findLast((event) => event.stage === "input-ready" && event.sessionID === idB)!
      const operation = anonymous(ready.operationId!, salt)
      const report = await summaryFor(operation)
      console.log("切换计时对照", { 实际毫秒: elapsed, 事件排队毫秒: measured.queued, 诊断毫秒: ready.elapsed, 慢操作: report?.issue })
      expect(measured.queued).toBeGreaterThan(5000)
      expect(Math.abs(ready.elapsed! - elapsed)).toBeLessThan(300)
      expect(report?.issue).toBe(true)
      const queue = Number(report?.text.match(/^界面事件排队 (\d+) ms/m)?.[1])
      expect(Math.abs(queue - measured.queued)).toBeLessThan(300)
      await tab(1).press("ArrowLeft")
      await expect(tab(0)).toHaveAttribute("aria-selected", "true")
      await expect(input).toBeEditable()
      const keyboard = () => traceEvents.findLast((event) =>
        event.stage === "switch-input-queue" && event.targetSessionID === idA && event.result === "键盘切换")
      await expect.poll(keyboard).toBeDefined()
      const keyboardOperation = anonymous(keyboard()!.operationId!, salt)
      await expect.poll(async () => (await summaryFor(keyboardOperation))?.text.includes("从按键到可输入")).toBe(true)
      return
    }
    if (scenario === "已入库错误回执") {
      await tab(1).click()
      await expect(input).toBeEditable()
      await input.fill(txt)
      await button.click()
      await expect.poll(() => receivedBeforeLoss).toBe(true)
      await expect.poll(() => sends.length).toBe(1)
      const id = sends[0]!.id
      await expect.poll(async () => await coord.submissions.views({ kind: "session", id: idB })).toEqual([])
      const { data } = await client.session.messages({ sessionID: idB }, { throwOnError: true })
      expect(data.filter(({ info }) => info.role === "user").map(({ info }) => info.id)).toEqual([id])
      expect(attempts).toHaveLength(1)
      return
    }
    if (["发送点击", "发送回车", "停止关闭", "写入中断", "写入时终止", "写入回滚", "入库重连", "退避耗时", "入库耗时", "运行停止"].includes(scenario)) {
      await tab(1).click()
      await expect(input).toBeEditable()
      await input.fill(txt)
      const users = async () => (await client.session.messages({ sessionID: idB }, { throwOnError: true }))
        .data.filter(({ info }) => info.role === "user")
      if (scenario === "写入中断" || scenario === "写入时终止" || scenario === "写入回滚" || scenario === "入库重连" || scenario === "入库耗时") {
        await input.evaluate((element) => {
          const data = new DataTransfer()
          const binary = atob("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNwaDjwHwAFBAKAPJ4DgAAAAABJRU5ErkJggg==")
          data.items.add(new File([Uint8Array.from(binary, (char) => char.charCodeAt(0))], "fixture-image.png", { type: "image/png" }))
          element.dispatchEvent(new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }))
        })
        await expect(page.locator(".image-attachments img")).toHaveCount(1)
      }
      if (scenario === "写入中断" || scenario === "写入时终止" || scenario === "写入回滚" || scenario === "入库重连") {
        if (scenario === "入库重连") {
          await button.click()
          await expect.poll(() => receivedBeforeLoss).toBe(true)
          const id = sends[0]!.id
          expect(accepted).toBe(false)
          expect((await users())[0]?.parts.filter((part) => part.type === "file")).toHaveLength(1)
          await input.fill("断线前写好的下一条")
          await expect.poll(() => coord.draftSnapshot({ kind: "session", id: idB }).then((draft) => draft.content.text))
            .toBe("断线前写好的下一条")
          await page.close()
          cli.child.kill("SIGKILL")
          await cli.child.exited
          releaseRequest.resolve()
          await expect.poll(() => returned).toBe(1)
          provider.dispose()
          coord.dispose()
          cli = launch()
          await connectCLI()
          const reopened = new SessionSurfaceCoordinator({ globalStorageUri: { fsPath: tmp } })
          try {
            const key = { kind: "session" as const, id: idB }
            expect(await reopened.submissions.views(key)).toContainEqual({ messageID: id, state: "checking", canRestore: true })
            const view = await browser.newPage()
            await view.route("**/*", (route) =>
              new URL(route.request().url()).hostname === "127.0.0.1" ? route.continue() : route.abort(),
            )
            const ready = Promise.withResolvers<void>()
            const show = (message: unknown) =>
              view.evaluate((message) => window.dispatchEvent(new MessageEvent("message", { data: message })), message)
            await view.exposeFunction("probeHost", async (message) => {
              if (message.type === "webviewReady") ready.resolve()
              if (message.type === "enterpriseAuthStatus") await show({ type: "enterpriseAuthState", state: { authenticated: true } })
              if (message.type === "requestProviders") await show(providers)
              if (message.type === "loadSessions") await show({ type: "sessionsLoaded", sessions: [info(idB)] })
              if (message.type.startsWith("sessionSurface.")) await reopened.handleMessage("sidebar", message)
            })
            await view.addInitScript((id) => {
              let state = { sidebarSessionTabIDs: [id], sidebarActiveSessionTabID: id }
              window.acquireVsCodeApi = () => ({
                postMessage: (message) => { void window.probeHost(message) },
                getState: () => state,
                setState: (next) => { state = next },
              })
            }, idB)
            await view.goto("http://127.0.0.1:" + server.port)
            await ready.promise
            await show({ type: "ready", workspaceDirectory: tmp, vscodeLanguage: "zh", serverInfo: {} })
            await show({ type: "sessionsLoaded", sessions: [info(idB)] })
            reopened.registerSurface({ id: "sidebar", kind: "sidebar", post: (message) => {
              void show(message).catch((error) => {
                if (!view.isClosed()) console.log("重开输入框时消息投递失败", error.name)
              })
            } })
            const next = view.locator("textarea.prompt-input")
            await expect(next).toHaveValue("断线前写好的下一条")
            const checking = view.getByRole("status").filter({ hasText: "正在核对发送结果" })
            await expect(checking).toBeVisible()
            reopened.submissions.connect({ getClient: () => client, onStateChange: () => () => {}, onEvent: () => () => {} })
            await expect.poll(() => reopened.submissions.views(key)).toEqual([])
            expect((await reopened.draftSnapshot(key)).content.text).toBe("断线前写好的下一条")
            await expect(checking).toHaveCount(0)
            await expect(next).toHaveValue("断线前写好的下一条")
            const stored = await users()
            expect(stored.map(({ info }) => info.id)).toEqual([id])
            expect(stored[0]?.parts.filter((part) => part.type === "file")).toHaveLength(1)
          } finally {
            reopened.dispose()
          }
          return
        }
        const db = new Database(join(tmp, "conversation.sqlite"))
        try {
          if (scenario === "写入回滚") {
            db.exec(`CREATE TRIGGER fixture_fail_prompt_part BEFORE INSERT ON part WHEN NEW.session_id = '${idB}'
              BEGIN SELECT RAISE(ABORT, '受控的部件写入失败'); END`)
            await button.click()
            await expect.poll(() => returned).toBe(1)
            expect(accepted).toBe(false)
            expect(await users()).toHaveLength(0)
            expect((await client.session.promptSubmission({ sessionID: idB, messageID: sends[0]!.id })).data)
              .toEqual({ state: "failed", saved: false })
            await expect(input).toHaveValue(txt)
            await expect(page.locator(".image-attachments img")).toHaveCount(1)
            return
          }
          if (scenario === "写入时终止") await Bun.write(gate, JSON.stringify({ sessionID: idB, pause: true }))
          else db.exec("BEGIN IMMEDIATE")
          await button.click()
          await expect.poll(() => startedRequest).toBe(true)
          if (scenario === "写入时终止") {
            await expect.poll(() => Bun.file(gateReached).exists(), { timeout: 10_000 }).toBe(true)
            expect(await Bun.file(gateReached).text()).toBe("1")
            const stored = db.query("SELECT count(*) AS total FROM message WHERE session_id = ?").get(idB)
            expect(stored).toEqual({ total: 0 })
          } else {
            // 旧实现会在锁解除前确认成功并清空草稿。让这个窗口足够被测试观察。
            await Bun.sleep(550)
          }
          cli.child.kill("SIGKILL")
          await cli.child.exited
        } finally {
          db.close()
        }
        cli = launch()
        await connectCLI()
        expect(accepted).toBe(false)
        expect(await users()).toHaveLength(0)
        const reopened = new SessionSurfaceCoordinator({ globalStorageUri: { fsPath: tmp } })
        try {
          const saved = await reopened.draftSnapshot({ kind: "session", id: idB })
          expect(saved.content.text).toBe(txt)
          expect(saved.content.images).toHaveLength(1)
        } finally {
          reopened.dispose()
        }
        return
      }
      if (scenario === "停止关闭") {
        await button.click()
        await expect.poll(() => startedRequest).toBe(true)
        await page.getByRole("button", { name: "停止", exact: true }).click()
        await page.close()
        provider.dispose()
        releaseRequest.resolve()
        await expect.poll(async () => (await users()).map(({ info }) => info.id), { timeout: 8_000 })
          .toEqual([sends[0]!.id])
        expect(stopped).toBe(true)
        const target = { sessionID: idB, messageID: sends[0]!.id }
        await expect.poll(async () => (await client.session.promptSubmission(target)).data)
          .toEqual({ state: "stopped", saved: true })
        expect((await client.session.stopPromptSubmission(target)).data).toEqual({ state: "stopped", saved: true })
        expect(modelStartsB).toBe(0)
        expect(modelCancelsB).toBe(0)
        const id = anonymous(target.messageID, salt)
        await expect.poll(async () => {
          const events = (await read()).records.map(({ data }) => data as ConversationTrace)
          const operation = events.find((event) => event.stage === "cancel-request" && event.messageID === id)?.operationId
          if (!operation) return []
          return [...new Set(events.filter((event) => event.operationId === operation).map((event) => event.stage))]
        }).toEqual(expect.arrayContaining(["cancel-request", "cancel-received", "cli-cancel-received", "cli-cancel-result", "cancel-result"]))
        const a = (await client.session.messages({ sessionID: idA }, { throwOnError: true })).data
        expect(a.filter(({ info }) => info.role === "user").map(({ info }) => info.id)).toEqual(["msg_stream_control_a"])
        return
      }
      if (scenario === "运行停止") {
        await button.click()
        await expect.poll(() => modelStartsB).toBe(1)
        await page.getByRole("button", { name: "停止", exact: true }).click()
        await expect.poll(() => modelCancelsB).toBe(1)
        const target = { sessionID: idB, messageID: sends[0]!.id }
        await expect.poll(async () => (await client.session.promptSubmission(target)).data)
          .toEqual({ state: "stopped", saved: true })
        await expect(page.getByText("已停止", { exact: true })).toBeVisible()
        releaseB.resolve()
        await input.fill("新一条仍可正常执行")
        await button.click()
        await expect.poll(() => sends.length).toBe(2)
        expect((await client.session.stopPromptSubmission(target)).data).toEqual({ state: "stopped", saved: true })
        await expect.poll(async () => (await users()).map(({ info }) => info.id)).toEqual(sends.map(({ id }) => id))
        await expect.poll(async () => {
          const { data } = await client.session.messages({ sessionID: idB }, { throwOnError: true })
          return data.some(({ info }) => info.role === "assistant" && info.parentID === sends[1]!.id && info.finish === "stop")
        }).toBe(true)
        return
      }
      let measured: Awaited<ReturnType<typeof inputDuringStall>> | undefined
      if (scenario === "入库耗时" || scenario === "退避耗时") {
        if (scenario === "入库耗时") await Bun.write(gate, JSON.stringify({ sessionID: idB }))
        await button.click()
      } else measured = await inputDuringStall(page, scenario === "发送回车" ? input : button, scenario === "发送回车")
      if (measured) expect(measured.queued).toBeGreaterThan(5000)
      await expect.poll(async () => (await users()).length, { timeout: 12_000 }).toBe(1)
      await expect.poll(() => traceEvents.some((event) => event.stage === "send-posted" && event.messageID === sends[0]!.id)).toBe(true)
      const send = traceEvents.find((event) => event.stage === "send-posted" && event.messageID === sends[0]!.id)!
      const operation = anonymous(send.operationId!, salt)
      const stage = scenario === "退避耗时" ? "实际重试退避" : scenario === "入库耗时"
        ? "CLI 收件到完整入库" : "发送输入事件排队"
      await expect.poll(async () => (await summaryFor(operation))?.issue).toBe(true)
      await expect.poll(async () => (await summaryFor(operation))?.text ?? "").toContain(stage + " ")
      const copied = await copyLatest(service)
      expect(copied).toContain(operation)
      const elapsed = Number(copied.match(new RegExp(stage + " (\\d+) ms"))?.[1])
      const observed = scenario === "入库耗时" ? Number(await Bun.file(gateReached).text()) : measured?.queued ?? retryWait
      expect(Math.abs(elapsed - observed)).toBeLessThanOrEqual(100)
      if (scenario === "发送点击") await expect.poll(() => accepted).toBe(true)
      const captured = await read()
      if (scenario === "发送点击") {
        const id = anonymous(sends[0]!.id, salt)
        const remaining = captured.records.filter(({ data }) => {
          const event = data as ConversationTrace
          return event.stage !== "send-accepted" || event.messageID !== id
        })
        expect(remaining.length).toBeLessThan(captured.records.length)
        const report = conversationReports(remaining).find((report) => report.text.includes(operation))
        expect(report?.text).toMatch(/^缺少证据 .*宿主确认发送/m)
      }
      const bundle = await buildBundle({
        root: join(tmp, "bundles"), salt, version: "测试", platform: globalThis.process.platform,
        from: new Date(0).toISOString(), to: new Date().toISOString(), description: "",
        environment: {}, records: captured.records, sources: [],
      }, AbortSignal.timeout(5000))
      const exported = await Bun.$`unzip -p ${bundle.path} conversation-summary.md`.text()
      expect(exported).toContain(`${stage} ${elapsed} ms`)
      expect(exported).not.toContain(txt)
      return
    }
    if (scenario !== "草稿") {
      await tab(1).click()
      await expect(tab(1)).toHaveAttribute("aria-selected", "true")
      await expect(input).toBeEditable()
      await input.fill(txt)
      hold = true
      await button.click()
      const position = (await button.boundingBox())!
      for (let i = 0; i < 9; i++) {
        await page.mouse.click(position.x + position.width / 2, position.y + position.height / 2)
        await input.press("Enter")
      }
      await expect.poll(() => held.length).toBe(1)
      hold = false
      await post(held[0])
      await expect.poll(() => sends.length).toBe(1)
      await expect.poll(() => returned, { timeout: 15_000 }).toBe(1)
      releaseB.resolve()
      const users = async (sessionID: string) =>
        (await client.session.messages({ sessionID }, { throwOnError: true })).data
          .filter(({ info }) => info.role === "user").map(({ info }) => info.id)
      await expect.poll(() => users(idB)).toEqual([sends[0]!.id])
      expect(await users(idA)).toEqual(["msg_stream_control_a"])
      const findSend = () => traceEvents.find((event) => event.stage === "send-posted" && event.messageID === sends[0]!.id)
      await expect.poll(findSend).toBeDefined()
      const operation = anonymous(findSend()!.operationId!, salt)
      await expect.poll(async () => (await summaryFor(operation))?.text.includes("界面派发到业务结果")).toBe(true)
      const summary = await summaryFor(operation)
      const captured = await read()
      const events = captured.records.map(({ source, data }) => ({ ...(data as ConversationTrace), source }))
      const hashedAttempts = attempts.map((id) => anonymous(id, salt))
      expect(hashedAttempts).toHaveLength(scenario === "重试" ? 2 : 1)
      expect(new Set(hashedAttempts).size).toBe(hashedAttempts.length)
      for (const id of hashedAttempts) {
        expect(events.some((event) => event.stage === "send-cli-start" && event.source === "conversation.host" && event.requestId === id)).toBe(true)
      }
      const cli = events.filter((event) => event.stage === "prompt-http-received" && event.source === "conversation.cli"
        && hashedAttempts.includes(event.requestId ?? ""))
      expect(cli.map((event) => event.requestId)).toEqual(scenario === "兼容" ? [] : [hashedAttempts.at(-1)])
      expect(sends).toHaveLength(1)
      if (scenario === "重试") {
        expect(summary?.text).toContain("第 1 次提交缺少 CLI HTTP 入口记录")
        expect(summary?.text).toContain(`第 2 次提交（${hashedAttempts[1]}） CLI 已观察到请求入口`)
        return
      }
      if (scenario === "兼容") {
        expect(summary?.text).toContain("缺少 CLI HTTP 入口记录，原因待确认")
        expect(summary?.text).toContain("已观察到的后端用户消息数 1")
        return
      }
      if (scenario === "回程") {
        expect(summary?.text).toContain("宿主已观察到用户消息，HTTP 响应随后到达")
        expect(summary?.issue).toBe(true)
        return
      }
      console.log("CLI 交接计时对照", { 注入毫秒: handoff, 慢操作: summary?.issue, 最长阶段: summary?.text.split("\n").find((line) => line.startsWith("最长已测阶段")) })
      expect(handoff).toBeGreaterThan(5000)
      expect(summary?.issue).toBe(true)
      const copied = await copyLatest(service)
      expect(copied).toContain(operation)
      const elapsed = Number(copied.match(/宿主与 CLI 提交往返 (\d+) ms/)?.[1])
      expect(Math.abs(elapsed - handoff)).toBeLessThan(300)
      expect(copied).toContain("CLI 已观察到请求入口")
      expect(copied).toContain("已观察到的后端用户消息数 1")
      const end = Date.now()
      const bundle = await buildBundle({
        root: join(tmp, "bundles"), salt, version: "测试", platform: globalThis.process.platform,
        from: new Date(0).toISOString(), to: new Date(end).toISOString(), description: "",
        environment: {}, records: captured.records, sources: [],
      }, AbortSignal.timeout(5000))
      const exported = await Bun.$`unzip -p ${bundle.path} conversation-summary.md`.text()
      expect(exported).toContain(`宿主与 CLI 提交往返 ${elapsed} ms`)
      expect(exported).toContain("CLI 已观察到请求入口")
      expect(exported).not.toContain(txt)
      expect(copied).not.toContain(txt)
      expect(exported).not.toContain(attempts[0]!)
      expect(copied).not.toContain(attempts[0]!)
      for (const source of ["conversation.host", "conversation.cli"] as const) {
        const name = `日志/${source}.jsonl`
        const raw = await Bun.$`unzip -p ${bundle.path} ${name}`.text()
        const rows = raw.trim().split("\n").map((line) => JSON.parse(line).data as ConversationTrace)
        expect(rows.some((row) => row.requestId === hashedAttempts[0] &&
          row.stage === (source === "conversation.host" ? "prompt-http-result" : "prompt-http-received"))).toBe(true)
        expect(raw).not.toContain(attempts[0]!)
        expect(raw).not.toContain(txt)
      }
      return
    }
    await page.getByRole("tab").nth(1).click()
    await expect(page.getByText("正在恢复输入框", { exact: true })).toBeVisible()
    await expect(input).toHaveCount(0)
    await expect(page.getByRole("button", { name: "重试", exact: true })).toBeVisible({ timeout: 6500 })
    expect(bSnapshots.some((item) => item.type === "sessionSurface.binding")).toBe(true)
    holdB = false
    for (const snapshot of bSnapshots) await post(snapshot)
    await input.waitFor()
    if (coord.keyForSurface("sidebar")?.id !== idB) throw Error("未切到乙")
    await input.fill(txt)
    await expect
      .poll(() => coord.draftSnapshot({ kind: "session", id: idB }).then((draft) => draft.content.text))
      .toBe(txt)
    hold = true
    await button.click()
    await expect(button).toHaveAttribute("aria-busy", "true")
    const position = (await button.boundingBox())!
    for (let i = 0; i < 9; i++) {
      await page.mouse.click(position.x + position.width / 2, position.y + position.height / 2)
      await input.press("Enter")
    }
    await expect.poll(() => held.length).toBe(1)
    await page.evaluate(() => {
      // 注入短时同步渲染阻塞，验证真实 Webview 能记录等待期间的停顿。
      const until = performance.now() + 220
      while (performance.now() < until) {
        // 等待单调时钟到达注入边界。
      }
    })
    const nextDraft = "发送等待期间补写的新草稿"
    await input.fill(nextDraft)
    await expect
      .poll(() => coord.draftSnapshot({ kind: "session", id: idB }).then((draft) => draft.content.text))
      .toBe(nextDraft)
    expect(sends).toEqual([])
    hold = false
    for (const m of held) await post(m)
    await expect.poll(() => sends.length).toBe(1)
    await expect.poll(() => returned, { timeout: 15_000 }).toBe(1)
    await expect
      .poll(async () => {
        const items = (await client.session.messages({ sessionID: idB }, { throwOnError: true })).data
        return items.filter((item) => item.info.role === "user").map((item) => item.info.id)
      })
      .toEqual([sends[0]!.id])
    await expect
      .poll(() => traceEvents.some((event) => event.stage === "send-duplicates" && (event.count ?? 0) >= 9))
      .toBe(true)
    await expect.poll(() => traceEvents.some((event) => event.stage === "webview-stall")).toBe(true)
    expect(sends).toHaveLength(1)
    expect(sends[0]).toMatchObject({ session: idB, 内容: txt, 授权: true })
    const readStream = async () => {
      await hostStore.flush()
      const records = (await snapshot(
        hostStore.context.root, anonymous(tmp, hostStore.context.salt), 0, Date.now(), AbortSignal.timeout(2000),
      )).records
      return records.map((row) => row.data as ConversationTrace)
    }
    const hostUser = anonymous(sends[0]!.id, hostStore.context.salt)
    await expect.poll(async () => (await readStream()).some((row) =>
      row.stage === "stream-received" && row.parentID === hostUser && row.streamEvidence === "delta",
    ), { timeout: 10000 }).toBe(true)
    expect((await readStream()).some((row) => row.stage === "stream-finished" && row.parentID === hostUser)).toBe(false)
    await expect.poll(() => traceEvents.some((event) =>
      event.stage === "stream-rendered" && event.parentID === sends[0]!.id,
    )).toBe(true)
    releaseB.resolve()
    await expect.poll(async () => (await readStream()).some((row) =>
      row.stage === "stream-finished" && row.parentID === hostUser && (row.elapsed ?? 0) >= 150,
    )).toBe(true)
    expect(
      (await client.session.messages({ sessionID: idA }, { throwOnError: true })).data.filter(
        (item) => item.info.role === "user",
      ),
    ).toHaveLength(1)
    await expect(input).toHaveValue(nextDraft)
    await page.getByRole("tab").nth(0).click()
    await expect(page.getByRole("tab").nth(0)).toHaveAttribute("aria-selected", "true")
    await input.waitFor()
    await page.getByRole("tab").nth(1).click()
    await expect(page.getByRole("tab").nth(1)).toHaveAttribute("aria-selected", "true")
    await expect(input).toHaveValue(nextDraft)
    const userID = anonymous(sends[0]!.id, salt)
    await expect
      .poll(async () => {
        const captured = await snapshot(
          join(diagnostics, "conversation"),
          anonymous(tmp, salt),
          0,
          Date.now(),
          AbortSignal.timeout(2000),
        )
        return captured.records.some((entry) => {
          const event = entry.data as { stage?: string; messageID?: string; parentID?: string } | undefined
          return event?.stage === "assistant-linked" && event.parentID === userID
        })
      })
      .toBe(true)

    await input.fill("确认迟到时应保留这一份")
    await input.evaluate((element) => {
      const data = new DataTransfer()
      const binary = atob("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNwaDjwHwAFBAKAPJ4DgAAAAABJRU5ErkJggg==")
      const image = Uint8Array.from(binary, (char) => char.charCodeAt(0))
      data.items.add(new File([image], "fixture-image.png", { type: "image/png" }))
      element.dispatchEvent(new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }))
    })
    const attachment = page.locator(".image-attachments img")
    await expect(attachment).toHaveCount(1)
    held.length = 0
    hold = true
    await button.click()
    await expect.poll(() => held.length).toBe(1)
    await expect(page.getByText("草稿提交超时，请重试", { exact: true })).toBeVisible({ timeout: 6500 })
    await expect(input).toHaveValue("确认迟到时应保留这一份")
    await expect(attachment).toHaveCount(1)
    hold = false
    await post(held[0])
    await expect(button).toHaveAttribute("aria-busy", "false")
    expect(sends).toHaveLength(1)
    await button.click()
    await expect.poll(() => sends.length).toBe(2)
    await expect
      .poll(async () => {
        const items = (await client.session.messages({ sessionID: idB }, { throwOnError: true })).data
        return items.filter((item) => item.info.role === "user").map((item) => item.info.id)
      })
      .toEqual(sends.map((message) => message.id))
    const retried = (await client.session.messages({ sessionID: idB }, { throwOnError: true })).data
      .find(({ info }) => info.id === sends[1]?.id)
    expect(retried?.parts.filter((part) => part.type === "file")).toHaveLength(1)

    await expect(input).toHaveValue("")
    const long = Array.from({ length: 50 }, (_, i) => `第${i + 1}行待发送内容`).join("\n")
    await input.fill(long)
    held.length = 0
    hold = true
    await button.click()
    await expect.poll(() => held.length).toBe(1)
    await input.evaluate((element: HTMLTextAreaElement) => {
      element.scrollTop = element.scrollTop === 0 ? element.scrollHeight : 0
      element.dispatchEvent(new Event("scroll"))
    })
    hold = false
    await post(held[0])
    await expect.poll(() => sends.length).toBe(3)
    await expect(input).toHaveValue("")
    const sentLong = sends[2]!
    await expect.poll(async () => (await client.session.promptSubmission({ sessionID: idB, messageID: sentLong.id })).data?.saved)
      .toBe(true)
    const replay = () =>
      client.session.promptAsync({
        sessionID: idB, messageID: sentLong.id, model, parts: [{ type: "text", text: long }],
      }, { throwOnError: true })
    await Promise.all([replay(), replay()])
    await input.fill("用于确认前序发送均已处理")
    await button.click()
    await expect.poll(() => sends.length).toBe(4)
    await expect.poll(async () => {
      const { data } = await client.session.messages({ sessionID: idB }, { throwOnError: true })
      return data.some(({ info }) => info.role === "user" && info.id === sends[3]?.id)
    }).toBe(true)
    const { data } = await client.session.messages({ sessionID: idB }, { throwOnError: true })
    const user = data.find(({ info }) => info.id === sentLong.id)
    expect(user?.parts.filter((part) => part.type === "text" && part.text === long)).toHaveLength(1)
    await expect.poll(() => returned, { timeout: 15_000 }).toBe(sends.length)
    await abortSession({ client, sessionID: idA, dir: tmp, trace: { operationId: "fixture-stop", messageID: "msg_stream_control_a" } })
    await expect.poll(async () => {
      const saved = await snapshot(join(diagnostics, "conversation"), anonymous(tmp, salt), 0, Date.now(), AbortSignal.timeout(2500))
      return saved.records.some((row) => {
        const event = row.data as ConversationTrace
        return event.stage === "cli-cancel-result" && event.operationId === anonymous("fixture-stop", salt) &&
          event.messageID === anonymous("msg_stream_control_a", salt)
      })
    }).toBe(true)
    const end = Date.now()
    const exportSignal = AbortSignal.timeout(5000)
    const recorded = await readConversation(tmp, 0, end, exportSignal)
    const report = await buildBundle({
      root: join(tmp, "bundles"), salt, version: "测试", platform: process.platform,
      from: new Date(0).toISOString(), to: new Date(end).toISOString(), description: "",
      environment: {}, records: recorded.records, sources: [],
    }, exportSignal)
    const summary = await Bun.$`unzip -p ${report.path} conversation-summary.md`.text()
    expect(summary).toContain("扩展观察的正文最长间隔")
    expect(summary).toContain("界面显示首段回复")
    expect(summary).toContain("CLI 停止请求结果")
    expect(summary).not.toContain(txt)
    const events = recorded.records.map(record => record.data as ConversationTrace)
    for (const [index, stage] of [[2, "send-receipt"], [3, "before-prompt"]] as const) {
      const messageID = anonymous(sends[index]!.id, salt)
      expect(events.some(event => event.messageID === messageID && event.stage === stage && (event.elapsed ?? 0) >= 1000)).toBe(true)
    }
    expect(summary).toContain("宿主收件确认往返")
    expect(summary).toContain("提交前检查")
  } catch (e) {
    console.log(
      "现场",
      await page
        .locator("body")
        .innerText()
        .catch(() => ""),
      [...new Set(asks)].slice(-55),
    )
    throw e
  } finally {
    for (const child of children.values()) child.release.resolve()
    showQuestion.resolve()
    releaseA.resolve()
    releaseB.resolve()
    releaseCreation.resolve()
    releaseRequest.resolve()
    releaseStop.resolve()
    releaseFollowup.resolve()
    closing = true
    signal.abort()
    cli.child.kill("SIGKILL")
    await Promise.race([consume?.catch(() => undefined), Bun.sleep(1500)])
    Object.assign(vscode.workspace, { workspaceFolders: folders })
    provider.dispose()
    coord.dispose()
    service.dispose()
    for (const subscription of subscriptions) subscription.dispose()
    await Promise.all([background.flush(), hostStore.flush()])
    await browser.close()
    server.stop(true)
    await cli.child.exited
    modelServer.stop(true)
    await rm(tmp, { recursive: true, force: true })
  }
}

async function copyLatest(service: DiagnosticsService) {
  const picker = vscode.window.showQuickPick
  const clipboard = vscode.env.clipboard
  let copied = ""
  try {
    Object.assign(vscode.window, { showQuickPick: async (options: unknown[]) => options[0] })
    Object.assign(vscode.env, { clipboard: { writeText: async (text: string) => { copied = text } } })
    await service.copyConversation()
    return copied
  } finally {
    Object.assign(vscode.window, { showQuickPick: picker })
    Object.assign(vscode.env, { clipboard })
  }
}
