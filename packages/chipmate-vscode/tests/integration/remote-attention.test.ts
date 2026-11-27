import { expect, spyOn, test } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { basename, join, resolve } from "node:path"
import { chromium, type Frame } from "@playwright/test"
import * as vscode from "vscode"
import { testProviderConfig } from "../../../opencode/test/lib/test-provider"
import { ChipMateProvider } from "../../src/ChipMateProvider"
import { AttentionService } from "../../src/services/attention/service"
import { playSound } from "../../src/services/attention/sound"
import { ChipMateConnectionService } from "../../src/services/cli-backend/connection-service"
import { ServerManager } from "../../src/services/cli-backend/server-manager"
import { parseServerPort } from "../../src/services/cli-backend/server-utils"

test("真实会话完成后，后台保留的客户端页面播放一次完整 WAV", async () => {
  const root = resolve(import.meta.dir, "../..")
  const bundle = await Bun.build({ entrypoints: [join(root, "webview-ui/attention.ts")], target: "browser" })
  expect(bundle.success).toBe(true)
  const script =
    (await bundle.outputs[0].text()) +
    `
    const button = document.createElement("button")
    button.textContent = "发送"
    button.onclick = () => window.sendTask()
    document.querySelector("#root").append(button)
  `
  let html = ""
  const paths: string[] = []
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      const path = new URL(request.url).pathname
      if (path === "/")
        return new Response('<iframe name="chat" src="/chat" allow="autoplay"></iframe>', {
          headers: { "Content-Type": "text/html" },
        })
      if (path === "/chat") return new Response(html, { headers: { "Content-Type": "text/html; charset=utf-8" } })
      if (path === "/webview.js") return new Response(script, { headers: { "Content-Type": "text/javascript" } })
      if (path.endsWith(".wav")) {
        paths.push(path)
        return new Response(Bun.file(join(root, "audio-wav", basename(path))), {
          headers: { "Content-Type": "audio/wav" },
        })
      }
      return new Response(null, { status: 404 })
    },
  })
  const release = Promise.withResolvers<void>()
  const model = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch() {
      await release.promise
      const chunks = [
        { delta: { content: "任务完成。" }, finish_reason: null },
        { delta: {}, finish_reason: "stop" },
      ]
      return new Response(
        chunks
          .map(
            (choice) =>
              "data: " +
              JSON.stringify({ id: "qa", object: "chat.completion.chunk", choices: [{ index: 0, ...choice }] }) +
              "\n\n",
          )
          .join("") + "data: [DONE]\n\n",
        { headers: { "Content-Type": "text/event-stream" } },
      )
    },
  })
  const directory = await mkdtemp(join(tmpdir(), "chipmate-remote-attention-"))
  const child = Bun.spawn(
    [process.execPath, "run", "--conditions=node", "src/index.ts", "serve", "--hostname", "127.0.0.1", "--port", "0"],
    {
      cwd: join(root, "../opencode"),
      env: {
        PATH: process.env.PATH,
        SystemRoot: process.env.SystemRoot,
        CHIPMATE_TEST_HOME: directory,
        XDG_CONFIG_HOME: join(directory, "config"),
        XDG_DATA_HOME: join(directory, "data"),
        XDG_STATE_HOME: join(directory, "state"),
        XDG_CACHE_HOME: join(directory, "cache"),
        CHIPMATE_PURE: "1",
        CHIPMATE_DISABLE_MODELS_FETCH: "1",
        CHIPMATE_DISABLE_AUTOUPDATE: "1",
        CHIPMATE_CONFIG_CONTENT: JSON.stringify({
          ...testProviderConfig(model.url.origin + "/v1"),
          model: "test/test-model",
        }),
      },
      stdout: "pipe",
      stderr: "pipe",
      windowsHide: true,
    },
  )
  const stderr = new Response(child.stderr).text()
  const folders = vscode.workspace.workspaceFolders
  Reflect.set(vscode.workspace, "workspaceFolders", [{ name: "提示音验证", index: 0, uri: vscode.Uri.file(directory) }])
  const remote = Object.getOwnPropertyDescriptor(vscode.env, "remoteName")
  Object.defineProperty(vscode.env, "remoteName", { configurable: true, value: "ssh-remote" })
  const original = vscode.workspace.getConfiguration
  const setting = spyOn(vscode.workspace, "getConfiguration").mockImplementation((section) => {
    const cfg = original(section)
    return section === "chipmate.v2.attention"
      ? ({ ...cfg, get: (key, fallback) => (key === "enabled" ? true : fallback) } as vscode.WorkspaceConfiguration)
      : cfg
  })
  let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined
  const start = spyOn(ServerManager.prototype, "getServer")
  let connection: ChipMateConnectionService | undefined
  let attention: AttentionService | undefined
  let provider: ChipMateProvider | undefined
  const closing = new Set<() => void>()
  try {
    const reader = child.stdout.getReader()
    let output = ""
    while (!parseServerPort(output)) {
      const { done, value } = await reader.read()
      if (done) throw new Error("测试后端启动失败：" + (await stderr))
      output += new TextDecoder().decode(value)
    }
    reader.releaseLock()
    start.mockResolvedValue({ port: parseServerPort(output)!, password: "", runId: "remote-attention" })
    connection = new ChipMateConnectionService({ subscriptions: [] } as unknown as vscode.ExtensionContext)
    attention = new AttentionService(connection)
    await connection.connect(directory)
    const client = connection.getClient()
    const { data: session } = await client.session.create({ directory, title: "后台声音验证" }, { throwOnError: true })
    browser = await chromium.launch({ headless: true })
    const page = await browser.newPage()
    const sent = Promise.withResolvers<void>()
    await page.exposeFunction("sendTask", async () => {
      await client.session
        .promptAsync(
          {
            sessionID: session.id,
            directory,
            agent: "code",
            model: { providerID: "test", modelID: "test-model" },
            parts: [{ type: "text", text: "请结束本轮。" }],
          },
          { throwOnError: true },
        )
        .then(() => sent.resolve(), sent.reject)
    })
    let frame: Frame
    const listeners = new Set<(message: { type: string }) => void>()
    const ready = Promise.withResolvers<void>()
    const finished = Promise.withResolvers<number>()
    const played = Promise.withResolvers<void>()
    const actions: string[] = []
    // 只替代 VS Code 的 IPC 和 URI 转换，保留生产收发器、CSP 与浏览器音频解码。
    provider = new ChipMateProvider(vscode.Uri.file(root), connection, undefined, { projectDirectory: directory })
    provider.resolveWebviewView(
      {
        visible: false,
        onDidChangeVisibility: () => ({ dispose() {} }),
        webview: {
          cspSource: "'self'",
          set html(content: string) {
            html = content
          },
          asWebviewUri: (uri: vscode.Uri) => new URL(basename(uri.fsPath), server.url),
          onDidReceiveMessage: (cb: (message: { type: string }) => void) => {
            listeners.add(cb)
            return { dispose: () => listeners.delete(cb) }
          },
          postMessage: async (msg: { type: string }) => {
            if (msg.type.startsWith("attention")) actions.push(msg.type)
            if (!frame) return false
            await frame.evaluate((data) => window.postMessage(data, "*"), msg)
            return true
          },
        },
        onDidDispose: (cb: () => void) => {
          closing.add(cb)
          return { dispose: () => closing.delete(cb) }
        },
      } as unknown as vscode.WebviewView,
      {} as vscode.WebviewViewResolveContext,
      {} as vscode.CancellationToken,
    )
    await page.exposeBinding("hostMessage", ({ frame: source }, message) => {
      for (const receive of listeners) receive(message)
      if (message.type === "attentionReady") {
        frame = source
        ready.resolve()
      }
      if (message.type === "attentionResult" && message.result === "played") played.resolve()
    })
    await page.exposeFunction("audioEnded", (elapsed: number) => finished.resolve(elapsed))
    await page.addInitScript(() => {
      const bridge = window as typeof window & {
        acquireVsCodeApi: () => unknown
        hostMessage: (message: unknown) => void
        audioEnded: (elapsed: number) => void
      }
      bridge.acquireVsCodeApi = () => ({ postMessage: bridge.hostMessage })
      const play = HTMLMediaElement.prototype.play
      HTMLMediaElement.prototype.play = function () {
        this.addEventListener("ended", () => bridge.audioEnded(this.currentTime), { once: true })
        return play.call(this)
      }
    })
    await page.goto(server.url.origin)
    await ready.promise
    await page.frameLocator("iframe").getByRole("button", { name: "发送" }).click()
    await page.locator("iframe").evaluate((element) => {
      element.hidden = true
    })
    release.resolve()
    await sent.promise
    const controller = AbortSignal.timeout(15000)
    const [elapsed] = await Promise.race([
      Promise.all([finished.promise, played.promise]),
      new Promise<never>((_, reject) =>
        controller.addEventListener(
          "abort",
          () => reject(new Error("完成提示音未播放，客户端消息：" + actions.join("、"))),
          { once: true },
        ),
      ),
    ])
    expect(elapsed).toBeGreaterThan(0.6)
    expect(actions).toEqual(["attentionPlay"])
    expect(paths).toContain("/bip-bop-01.wav")
    // 主动阻断另一个音色，浏览器必须报告失败并触发对应的人工接手提醒。
    await page.route("**/alert-04.wav", (route) => route.abort())
    const notice = spyOn(vscode.window, "showInformationMessage").mockResolvedValue(undefined)
    try {
      expect(await playSound("question", "alert-04")).toBe(false)
      expect(notice).toHaveBeenCalledWith("ChipMate is waiting for your answer.")
    } finally {
      notice.mockRestore()
    }
  } finally {
    release.resolve()
    for (const cb of closing) cb()
    provider?.dispose()
    attention?.dispose()
    await connection?.dispose()
    start.mockRestore()
    await browser?.close()
    Reflect.set(vscode.workspace, "workspaceFolders", folders)
    setting.mockRestore()
    if (remote) Object.defineProperty(vscode.env, "remoteName", remote)
    else Reflect.deleteProperty(vscode.env, "remoteName")
    child.kill()
    await child.exited
    server.stop(true)
    model.stop(true)
    await rm(directory, { recursive: true, force: true })
  }
}, 60000)
