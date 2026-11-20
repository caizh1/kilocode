import { chromium, expect } from "@playwright/test"
import { test } from "bun:test"
import { join, resolve } from "node:path"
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
import { readConversation } from "../../src/services/diagnostics/conversation"
test("切到输出中会话旁的标签并连点发送，后端只接受一份草稿", async () => {
  const root = resolve(import.meta.dir, "../..")
  const tmp = await realpath(await mkdtemp(join(tmpdir(), "chipmate-session-send-")))
  const coord = new SessionSurfaceCoordinator({ globalStorageUri: { fsPath: tmp } })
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
  const page = await browser.newPage({ viewport: { width: 800, height: 900 } })
  const post = (m) =>
    page.evaluate((m) => window.dispatchEvent(new MessageEvent("message", { data: m })), m).catch(() => {})
  const asks: string[] = [],
    sends: Array<{ id: string; session: string; 内容: string; 授权: boolean }> = []
  const traceEvents: ConversationTrace[] = []
  const held: Array<{ type: "sessionSurface.draft.ack"; clientSeq: number; operationId?: string }> = []
  const sent = Promise.withResolvers<void>()
  const storage = join(tmp, "host")
  const diagnostics = join(storage, "diagnostics", "records")
  const salt = anonymous(storage)
  let startedA = false
  const releaseA = Promise.withResolvers<void>()
  const releaseB = Promise.withResolvers<void>()
  const txt = "同一份待确认草稿"
  const modelServer = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    idleTimeout: 0,
    async fetch(request) {
      const waiting = request.signal
      const body = JSON.stringify(await request.json())
      const long = body.includes("让甲持续输出")
      const measureB = body.includes(txt)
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
      return new Response(
        new ReadableStream({
          async start(controller) {
            controller.enqueue(new TextEncoder().encode(chunk({ content: "受控输出" }, null)))
            if (long) {
              startedA = true
              await releaseA.promise
            }
            if (measureB) {
              await Bun.sleep(221)
              if (!waiting.aborted) controller.enqueue(new TextEncoder().encode(chunk({ content: "下一段" }, null)))
              await releaseB.promise
            }
            if (!waiting.aborted) controller.enqueue(new TextEncoder().encode(chunk({}, "stop") + "data: [DONE]\n\n"))
            controller.close()
          },
        }),
        { headers: { "content-type": "text/event-stream" } },
      )
    },
  })
  const reservation = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response() })
  const port = reservation.port!
  reservation.stop(true)
  const config = {
    model: "test/test",
    formatter: false,
    lsp: false,
    snapshot: false,
    provider: {
      test: {
        name: "测试",
        npm: "@ai-sdk/openai-compatible",
        options: { baseURL: modelServer.url.origin + "/v1", apiKey: "qa-placeholder" },
        models: { test: { name: "测试", attachment: true, modalities: { input: ["text", "image"], output: ["text"] }, limit: { context: 128000, output: 2000 } } },
      },
    },
  }
  const process = Bun.spawn(["bun", "run", "dev", "--", "serve", "--port", String(port)], {
    cwd: resolve(root, "../.."),
    windowsHide: true,
    stdout: "ignore",
    stderr: "ignore",
    env: {
      ...globalThis.process.env,
      XDG_CONFIG_HOME: join(tmp, "config"),
      XDG_DATA_HOME: join(tmp, "data"),
      CHIPMATE_SERVER_PASSWORD: "",
      CHIPMATE_DISABLE_MODELS_FETCH: "1",
      CHIPMATE_DISABLE_DEFAULT_PLUGINS: "1",
      CHIPMATE_CONFIG_CONTENT: JSON.stringify(config),
      CHIPMATE_DIAGNOSTICS_DIR: diagnostics,
      CHIPMATE_DIAGNOSTICS_SALT: salt,
      CHIPMATE_DIAGNOSTICS_WORKSPACE: tmp,
    },
  })
  const baseUrl = "http://127.0.0.1:" + port
  const client = createChipMateClient({ baseUrl, directory: tmp })
  let idA = "",
    idB = ""
  let hold = false,
    closing = false,
    holdB = true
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
  const connection = {
    getClient: () => client,
    recordMessageSessionId: () => undefined,
    resolveEventSessionId: (event: { properties?: { sessionID?: string } }) => event.properties?.sessionID,
    registerVisible: () => undefined,
    registerAttached: () => undefined,
    unregisterVisible: () => undefined,
    unregisterAttached: () => undefined,
  }
  const provider = new ChipMateProvider({} as never, connection as never, undefined, {
    surface: { id: "sidebar", kind: "sidebar", coordinator: coord },
  })
  const service = new DiagnosticsService(context as never, connection as never)
  const host = provider as unknown as {
    handleEvent: (event: NonNullable<ReturnType<typeof unwrapSyncEvent>>, directory: string) => void
    trackedSessionIds: Set<string>
    contextSessionID: string
    isWebviewReady: boolean
    webview: { postMessage: (message: unknown) => Promise<boolean> }
  }
  host.webview = { postMessage: async (message) => { await post(message); return true } }
  try {
    await expect
      .poll(
        async () =>
          fetch(baseUrl + "/global/health").then(
            (response) => response.ok,
            () => false,
          ),
        { timeout: 25000 },
      )
      .toBe(true)
    idA = (await client.session.create({ title: "测试甲" }, { throwOnError: true })).data.id
    idB = (await client.session.create({ title: "测试乙" }, { throwOnError: true })).data.id
    host.trackedSessionIds.add(idA).add(idB)
    host.contextSessionID = idA
    host.isWebviewReady = true
    const listening = Promise.withResolvers<void>()
    const sse = await client.global.event({ signal: signal.signal, sseMaxRetryAttempts: 1 })
    consume = (async () => {
      for await (const item of sse.stream) {
        listening.resolve()
        const event = unwrapSyncEvent(item.payload as Parameters<typeof unwrapSyncEvent>[0])
        if (event && ["message.updated", "message.part.updated", "message.part.delta", "session.queue.changed"].includes(event.type))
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
    await page.route("**/*", (route) =>
      new URL(route.request().url()).hostname === "127.0.0.1" ? route.continue() : route.abort(),
    )
    page.setDefaultTimeout(5000)
    page.on("pageerror", (e) => console.log("界面异常", e.message.slice(0, 130)))
    await page.exposeFunction("probeHost", async (m) => {
      if (closing) return
      asks.push(m.type)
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
        if (authorized)
          await client.session.promptAsync(
            {
              sessionID: m.sessionID,
              messageID: m.messageID,
              model,
              parts: [{ type: "text", text: m.text }, ...(m.files ?? []).map((file) => ({ type: "file", ...file }))],
            },
            { throwOnError: true },
          )
        if (authorized) {
          await coord.acceptDraft("sidebar", { kind: "session", id: m.sessionID }, m.sessionSurfaceDraftRevision)
          await post({ type: "sendMessageAccepted", sessionID: m.sessionID, messageID: m.messageID })
        }
        sent.resolve()
      }
      if (m.type === "diagnostics.conversation") {
        traceEvents.push(...m.records)
        await service.handle(m, { directory: tmp, surfaceId: "sidebar", post: (message) => provider.postMessage(message) })
      }
    })
    await page.addInitScript(
      ({ idA, idB }) => {
        let state = { sidebarSessionTabIDs: [idA, idB], sidebarActiveSessionTabID: idA }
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
      { idA, idB },
    )
    await page.goto("http://127.0.0.1:" + server.port)
    for (let i = 0; i < 40 && !asks.includes("requestProviders"); i++) await Bun.sleep(100)
    await post({ type: "ready", workspaceDirectory: "/测试项目", vscodeLanguage: "zh", serverInfo: {} })
    await post(providers)
    await post({
      type: "agentsLoaded",
      defaultAgent: "build",
      agents: [{ name: "build", mode: "primary", permission: [] }],
    })
    await post({ type: "sessionsLoaded", sessions: [info(idA), info(idB)] })
    coord.registerSurface({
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
    await sent.promise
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
    releaseA.resolve()
    releaseB.resolve()
    closing = true
    signal.abort()
    await consume?.catch(() => undefined)
    provider.dispose()
    coord.dispose()
    service.dispose()
    for (const subscription of subscriptions) subscription.dispose()
    await Promise.all([background.flush(), hostStore.flush()])
    await browser.close()
    server.stop(true)
    process.kill()
    await process.exited
    modelServer.stop(true)
    await rm(tmp, { recursive: true, force: true })
  }
}, 75_000)
