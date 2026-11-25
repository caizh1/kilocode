import { expect, spyOn, test } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { basename, dirname, join, resolve } from "node:path"
import { build } from "esbuild"
import { solidPlugin } from "esbuild-plugin-solid"
import { chromium, expect as browserExpect, type Page } from "@playwright/test"
import * as vscode from "vscode"
import { ChipMateProvider } from "../../src/ChipMateProvider"
import { fingerprint, writeCheckpoint } from "@opencode-ai/core/chipmate/refresh-checkpoint"
import { SessionSurfaceCoordinator } from "../../src/services/session-surface/coordinator"
import { initializeEnterpriseLogin } from "../../src/services/enterprise-login"
import {
  bindEnterpriseAccountTitle,
  registerEnterpriseAccountCommand,
} from "../../src/chipmate-provider/enterprise-account-title"

// 使用真实组件、宿主消息处理器和登录服务；VS Code API 和外部目录认证在边界处替代。
test("原生账户命令贯通登录、菜单打开、同步与退出", async () => {
  const root = resolve(import.meta.dir, "../..")
  const solid = dirname(Bun.resolveSync("solid-js/package.json", root))
  const bundle = await build({
    entryPoints: [join(root, "tests/fixtures/enterprise-login.tsx")],
    outdir: "out",
    bundle: true,
    write: false,
    platform: "browser",
    loader: { ".ttf": "dataurl", ".woff": "dataurl", ".woff2": "dataurl" },
    plugins: [
      {
        name: "solid-dedupe",
        setup(ctx) {
          const aliases: Record<string, string> = {
            "solid-js": join(solid, "dist/solid.js"),
            "solid-js/web": join(solid, "web/dist/web.js"),
            "solid-js/store": join(solid, "store/dist/store.js"),
          }
          ctx.onResolve({ filter: /^solid-js(\/web|\/store)?$/ }, (args) => ({ path: aliases[args.path] }))
        },
      },
      solidPlugin(),
    ],
    logLevel: "silent",
  })
  const assets = new Map(bundle.outputFiles.map((file) => [basename(file.path), file.contents]))
  let failure = false
  let approved = false
  let requests = 0
  let uploads = 0
  const upload = Promise.withResolvers<void>()
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const path = new URL(request.url).pathname
      if (path === "/")
        return new Response(
          '<html lang="zh" data-chipmate-native-navigation="true"><link rel="stylesheet" href="/enterprise-login.css"><button onclick="window.openNativeAccount()">原生账户入口</button><div id="root"></div><script src="/enterprise-login.js"></script></html>',
          { headers: { "content-type": "text/html; charset=utf-8" } },
        )
      if (path === "/api/v1/auth/device/code") {
        requests++
        if (failure) return Response.json({}, { status: 503 })
        return Response.json({
          deviceCode: "test-device",
          userCode: "TEST-CODE",
          verificationUriComplete: `${server.url.origin}/device`,
          expiresIn: 60,
          interval: 5,
        })
      }
      if (path === "/device")
        return new Response(
          "<html lang=\"zh\"><button onclick=\"fetch('/grant', {method: 'POST'}).then(() => this.textContent = '设备已获授权')\">授权此设备</button></html>",
          { headers: { "content-type": "text/html; charset=utf-8" } },
        )
      if (path === "/grant") {
        approved = true
        return new Response(null, { status: 204 })
      }
      if (path === "/api/v1/auth/device/token")
        return approved
          ? Response.json({
              accessToken: `test-access-${requests}`,
              refreshToken: `test-refresh-${requests}`,
              expiresIn: 900,
              refreshExpiresIn: 3600,
              user: { id: "test-user", displayName: "测试用户" },
            })
          : Response.json({ code: "AUTHORIZATION_PENDING" }, { status: 400 })
      if (path === "/api/v1/ai/requests/batch") {
        uploads++
        await upload.promise
        const body = (await request.json()) as { records: Array<{ id: string }> }
        return Response.json({ accepted: body.records.map((record) => record.id), duplicates: [], rejected: [] })
      }
      const asset = assets.get(path.slice(1))
      if (asset)
        return new Response(asset, {
          headers: { "content-type": path.endsWith(".js") ? "text/javascript" : "text/css" },
        })
      return new Response(null, { status: 204 })
    },
  })
  const directory = await mkdtemp(join(tmpdir(), "chipmate-login-flow-"))
  const browser = await chromium.launch({ channel: "chrome", headless: true })
  const page = await browser.newPage()
  const events = spyOn(vscode, "EventEmitter").mockImplementation(function <T>() {
    const listeners = new Set<(value: T) => unknown>()
    return {
      event: (listener: (value: T) => unknown) => {
        listeners.add(listener)
        return {
          dispose: () => {
            listeners.delete(listener)
          },
        }
      },
      fire: (value: T) => {
        for (const listener of listeners) listener(value)
      },
      dispose: () => listeners.clear(),
    } as vscode.EventEmitter<T>
  })
  // 冷启动从同一凭据族的过时缓存开始，授权须由实际登录按钮发起。
  const family = fingerprint("old-fixture-refresh")
  const origin = server.url.origin
  const values = new Map<string, string>([
    ["chipmate.v2.marketplace.ldap.active-origin", origin],
    [`chipmate.v2.marketplace.ldap.${fingerprint(origin)}`, JSON.stringify({
      accessToken: "old-fixture-access", refreshToken: "old-fixture-refresh", renewalId: family,
      accessExpiresAt: 0, refreshExpiresAt: Date.now() + 60_000,
      user: { id: "test-user", name: "测试用户" },
    })],
  ])
  await writeCheckpoint(directory, `${origin}:${family}`, {
    access: fingerprint("recent-fixture-access"), refresh: fingerprint("recent-fixture-refresh"),
    expiresAt: Date.now() + 900_000,
  })
  const timer = AbortSignal.timeout
  const clock = spyOn(AbortSignal, "timeout").mockImplementation((ms) => timer(ms === 12_000 ? 100 : ms))
  const entered = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  let first = true
  const context = {
    globalStorageUri: { fsPath: directory },
    subscriptions: [],
    secrets: {
      get: async (key: string) => {
        if (first) {
          first = false
          entered.resolve()
          await release.promise
        }
        return values.get(key)
      },
      store: async (key: string, value: string) => {
        values.set(key, value)
      },
      delete: async (key: string) => {
        values.delete(key)
      },
      onDidChange: () => ({ dispose() {} }),
    },
  } as unknown as vscode.ExtensionContext
  const config = spyOn(vscode.workspace, "getConfiguration").mockReturnValue({
    inspect: () => ({ globalValue: server.url.origin }),
  } as unknown as vscode.WorkspaceConfiguration)
  let device: Page | undefined
  const opened = spyOn(vscode.env, "openExternal").mockImplementation(async (uri) => {
    device = await browser.newPage()
    await device.goto(uri.path)
    return true
  })
  // 补齐共享单测替身缺少的 VS Code 生命周期 API，清理时恢复。
  const environment = vscode.env as typeof vscode.env & { onDidChangeTelemetryEnabled?: unknown }
  const disposable = vscode.Disposable as typeof vscode.Disposable & { from?: unknown }
  const previous = {
    event: environment.onDidChangeTelemetryEnabled,
    from: disposable.from,
    clipboard: environment.clipboard,
  }
  let copied = ""
  Object.assign(environment, {
    clipboard: {
      writeText: async (value: string) => {
        copied = value
      },
    },
  })
  environment.onDidChangeTelemetryEnabled = () => ({ dispose() {} })
  disposable.from = (...items: vscode.Disposable[]) =>
    new vscode.Disposable(() => items.forEach((item) => item?.dispose()))
  let receive: ((message: { type: string; pageId?: string }) => Promise<void>) | undefined
  const clicked = Promise.withResolvers<void>()
  const errors: unknown[] = []
  let title: ReturnType<typeof bindEnterpriseAccountTitle> | undefined
  let titleCommand: vscode.Disposable | undefined
  let badge: vscode.ViewBadge | undefined
  const ready = { syncs: 0, bootstraps: 0 }
  const webview = {
    onDidReceiveMessage(callback: typeof receive) {
      receive = callback
      return { dispose() {} }
    },
  }
  const prototype = ChipMateProvider.prototype as unknown as {
    setupWebviewMessageHandler(webview: unknown): void
    finishWebviewReady(): Promise<boolean>
  }
  const host = {
    opts: {},
    webview,
    connectionService: {},
    connectionState: "connected",
    connectionGeneration: 0,
    readyResolvers: [],
    finishWebviewReady: prototype.finishWebviewReady,
    postConnectionState() {},
    postHistoryBudget() {},
    postSessionSurfaceBootstrap() { ready.bootstraps++ },
    visibleTaskStreams: { clear() {} },
    flushPendingChipMateModel() {},
    async syncWebviewState() { ready.syncs++ },
    flushPendingReviewComments() {},
    recoverPendingPrompts() {},
    terminalCaptures: new Map(),
    clearPreviousAccount() {},
    get enterpriseTitle() {
      return title
    },
    postMessage: (message: unknown) => {
      void page.evaluate((data) => window.postMessage(data, "*"), message).catch((error) => errors.push(error))
    },
    initializeConnection: async () => {},
  }
  let login: Awaited<ReturnType<typeof initializeEnterpriseLogin>> | undefined
  try {
    login = await initializeEnterpriseLogin(context)
    await entered.promise
    // 替代原生标题栏渲染边界，命令注册器、标题控制器及页面消费方均使用真实实现。
    title = bindEnterpriseAccountTitle(
      {
        onDidDispose: () => ({ dispose() {} }),
        show() {},
        // 旧版 VS Code 收到 undefined 后仍保留活动栏中最后一次显示的角标。
        set badge(value: vscode.ViewBadge | undefined) {
          if (value) badge = value
        },
      },
      login,
      host.postMessage,
    )
    let openAccount: (() => unknown) | undefined
    const commands = spyOn(vscode.commands, "registerCommand").mockImplementation((_name, callback) => {
      openAccount = callback
      return { dispose() {} }
    })
    titleCommand = registerEnterpriseAccountCommand(() => title!.open())
    commands.mockRestore()
    await page.exposeFunction("openNativeAccount", () => openAccount!())
    prototype.setupWebviewMessageHandler.call(host, webview)
    await receive!({ type: "webviewReady", pageId: "测试页面" })
    expect(ready).toEqual({ syncs: 0, bootstraps: 0 })
    await page.exposeFunction("sendToExtension", (message: { type: string }) => {
      const pending = receive!(message)
      if (message.type === "enterpriseAuthLogin") clicked.resolve()
      void pending.catch((error) => errors.push(error))
    })
    await page.addInitScript(() => {
      Object.assign(window, {
        acquireVsCodeApi: () => ({
          postMessage: (message: unknown) =>
            (window as unknown as { sendToExtension(message: unknown): void }).sendToExtension(message),
          getState: () => undefined,
          setState: () => {},
        }),
      })
    })
    await page.goto(server.url.origin)
    await browserExpect(page.getByRole("status", { name: "" })).toContainText("正在检查 LDAP 登录")
    release.resolve()
    await page.getByRole("button", { name: "LDAP 登录", exact: true }).click()
    await clicked.promise
    await browserExpect.poll(() => device?.url()).toBe(`${server.url.origin}/device`)
    const duplicate = receive!({ type: "enterpriseAuthLogin" })
    await receive!({ type: "enterpriseAuthStatus" })
    await browserExpect(page.getByRole("button", { name: "等待浏览器授权…", exact: true })).toBeDisabled()
    await device!.getByRole("button", { name: "授权此设备", exact: true }).click()
    await browserExpect(page.getByText("登录后的工作界面", { exact: true })).toBeVisible({ timeout: 15000 })
    await duplicate
    expect(login.snapshot().authenticated).toBe(true)
    expect(requests).toBe(1)
    expect(opened).toHaveBeenCalledTimes(1)
    await receive!({ type: "webviewReady", pageId: "测试页面" })
    expect(ready).toEqual({ syncs: 1, bootstraps: 1 })
    const local = new SessionSurfaceCoordinator(context)
    const active = login.snapshot()
    const scope = active.accountScope!
    const key = { kind: "draft", id: "main-pending:续期验证" } as const
    const partial = { ...active, authenticated: false, phase: "recovering" as const }
    local.setAccount(scope)
    const surface = { id: "sidebar", kind: "sidebar" as const, post: host.postMessage }
    local.registerSurface(surface)
    const { token } = local.bindSurface(surface.id, key)
    Object.assign(host.opts, { surface: { ...surface, coordinator: local } })
    const snapshot = spyOn(login, "snapshot").mockReturnValue(partial)
    try {
      // 恢复中普通业务请求会被拒绝。相同门禁状态只需通知一次，显式查询仍须收到答复。
      const posted = spyOn(host, "postMessage")
      try {
        const snapshots = () => posted.mock.calls.filter(([message]) =>
          (message as { type: string }).type === "enterpriseAuthState").length
        for (let i = 0; i < 32; i++) await receive!({ type: "requestImageModels", accountScope: scope })
        expect(snapshots()).toBeLessThanOrEqual(1)
        const before = snapshots()
        await receive!({ type: "enterpriseAuthStatus" })
        expect(snapshots()).toBe(before + 1)
      } finally {
        posted.mockRestore()
      }
      const write = { type: "sessionSurface.draft.update", key, token, clientSeq: 1, accountScope: scope,
        content: { boxId: "验证", text: "续期期间追加", reviewComments: [], images: [], references: [], inputScrollTop: 0 } }
      await receive!(write)
      await receive!({ ...write, clientSeq: 2, submissionId: "不得发送", content: { ...write.content, text: "发送提交被拦截" } } as typeof write)
      await receive!({ ...write, clientSeq: 3, accountScope: "其他账号", content: { ...write.content, text: "跨账号被拒绝" } })
      const reloaded = new SessionSurfaceCoordinator(context)
      reloaded.setAccount(scope)
      try {
        expect((await reloaded.draftSnapshot(key)).content.text).toBe("续期期间追加")
      } finally {
        reloaded.dispose()
      }
    } finally {
      snapshot.mockRestore()
      delete (host.opts as { surface?: unknown }).surface
      local.dispose()
    }
    await login.statistics.record(
      { server: server.url.origin, userId: "test-user" },
      {
        id: "account-sync-record",
        feature: "chat",
        startedAt: Date.now(),
        outcome: "success",
      },
    )
    await expect(
      page.locator(".enterprise-account-toolbar").evaluate((element) => element.getBoundingClientRect().height),
    ).resolves.toBe(0)
    await page.getByRole("button", { name: "原生账户入口", exact: true }).click()
    const pending = page.getByRole("dialog", { name: "企业账户" }).locator("dd").first()
    await browserExpect(pending).toHaveText("1")
    expect(badge).toEqual({ value: 1, tooltip: "待上报 1，记录缺失 0" })
    const sync = page.getByRole("button", { name: "立即同步", exact: true })
    await sync.click()
    await browserExpect(page.getByRole("button", { name: "正在同步…", exact: true })).toBeDisabled()
    await browserExpect.poll(() => uploads).toBe(1)
    await page.keyboard.press("Enter")
    expect(uploads).toBe(1)
    upload.resolve()
    await browserExpect(sync).toBeEnabled()
    await browserExpect(page.locator(".enterprise-account-last-sync")).toContainText("刚刚")
    await browserExpect(pending).toHaveText("0")
    expect(badge).toEqual({ value: 0, tooltip: "" })
    expect(login.statistics.state.pending).toBe(0)
    await page.getByRole("button", { name: "退出登录", exact: true }).click()
    await browserExpect(page.getByRole("button", { name: "LDAP 登录", exact: true })).toBeEnabled()
    approved = false
    opened.mockResolvedValueOnce(false)
    await page.getByRole("button", { name: "LDAP 登录", exact: true }).click()
    await browserExpect(page.getByRole("status")).toContainText("未能打开浏览器")
    await page.getByRole("button", { name: "复制授权链接", exact: true }).click()
    await browserExpect.poll(() => copied).toBe(`${server.url.origin}/device`)
    device = await browser.newPage()
    await device.goto(copied)
    await device!.getByRole("button", { name: "授权此设备", exact: true }).click()
    await browserExpect(page.getByText("登录后的工作界面", { exact: true })).toBeVisible({ timeout: 15000 })
    expect(login.snapshot().authenticated).toBe(true)
    expect(requests).toBe(2)
    expect(opened).toHaveBeenCalledTimes(2)
    await page.getByRole("button", { name: "原生账户入口", exact: true }).click()
    await page.getByRole("button", { name: "退出登录", exact: true }).click()
    await browserExpect(page.getByRole("button", { name: "LDAP 登录", exact: true })).toBeEnabled()
    approved = false
    opened.mockRejectedValueOnce(new Error("客户端浏览器调用失败"))
    await page.getByRole("button", { name: "LDAP 登录", exact: true }).click()
    await browserExpect(page.getByRole("status")).toContainText("未能打开浏览器")
    await page.getByRole("button", { name: "取消登录", exact: true }).click()
    await browserExpect(page.getByRole("alert")).toContainText("已取消登录")
    expect(login.snapshot().device).toBeUndefined()
    failure = true
    await page.getByRole("button", { name: "LDAP 登录", exact: true }).click()
    await browserExpect(page.getByRole("alert")).toContainText("HTTP 503")
    await browserExpect(page.getByRole("button", { name: "LDAP 登录", exact: true })).toBeEnabled()
    expect(opened).toHaveBeenCalledTimes(3)
    expect(errors).toEqual([])
  } finally {
    release.resolve()
    upload.resolve()
    clock.mockRestore()
    for (const item of Object.values(host))
      if (item && typeof item === "object" && "dispose" in item) (item as vscode.Disposable).dispose()
    login?.dispose()
    title?.dispose()
    titleCommand?.dispose()
    config.mockRestore()
    opened.mockRestore()
    events.mockRestore()
    environment.onDidChangeTelemetryEnabled = previous.event
    Object.assign(environment, { clipboard: previous.clipboard })
    disposable.from = previous.from
    await browser.close()
    server.stop(true)
    await rm(directory, { recursive: true, force: true })
  }
}, 30000)
