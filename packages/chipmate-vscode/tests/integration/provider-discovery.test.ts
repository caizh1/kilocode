import { afterAll, beforeAll, expect, test } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { basename, dirname, join, resolve } from "node:path"
import { build } from "esbuild"
import { solidPlugin } from "esbuild-plugin-solid"
import { chromium, expect as browserExpect, type Browser } from "@playwright/test"
import * as vscode from "vscode"
import { createChipMateClient, type Config } from "@chipmate/sdk/v2"
import { ChipMateProvider } from "../../src/ChipMateProvider"

let browser: Browser
let assets: Map<string, Uint8Array>

beforeAll(async () => {
  const root = resolve(import.meta.dir, "../..")
  const solid = dirname(Bun.resolveSync("solid-js/package.json", root))
  const bundle = await build({
    entryPoints: [join(root, "tests/fixtures/provider-discovery.tsx")],
    outdir: "out",
    bundle: true,
    write: false,
    platform: "browser",
    loader: { ".woff2": "dataurl", ".woff": "dataurl", ".ttf": "dataurl", ".svg": "dataurl" },
    plugins: [
      {
        name: "cordis-browser-node-module",
        setup(ctx) {
          ctx.onResolve({ filter: /\?worker&url$/ }, (args) => ({ path: args.path, namespace: "worker-url" }))
          ctx.onLoad({ filter: /.*/, namespace: "worker-url" }, () => ({
            contents: 'export default "/unused-worker.js"',
            loader: "js",
          }))
          ctx.onResolve({ filter: /^node:module$/ }, () => ({ path: "node:module", namespace: "browser-shim" }))
          ctx.onLoad({ filter: /.*/, namespace: "browser-shim" }, () => ({
            contents: 'export function createRequire() { throw new Error("浏览器不能加载 Node 模块") }',
            loader: "js",
          }))
        },
      },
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
  assets = new Map(bundle.outputFiles.map((file) => [basename(file.path), file.contents]))
  browser = await chromium.launch({ headless: true })
})

afterAll(async () => {
  await browser?.close()
})

async function setup(width = 420) {
  const directory = await mkdtemp(join(tmpdir(), "chipmate-provider-discovery-"))
  const file = Bun.file(join(directory, "config.json"))
  await Bun.write(file, "{}")
  const page = await browser.newPage({ viewport: { width, height: 760 } })
  const errors: unknown[] = []
  const catalogs: string[] = []
  const writes: Config[] = []
  const messages: Record<string, unknown>[] = []
  const release = Promise.withResolvers<void>()
  let key: string | undefined
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const path = new URL(request.url).pathname
      if (path === "/")
        return new Response(
          '<html lang="zh"><link rel="stylesheet" href="/provider-discovery.css"><div id="root"></div><script src="/provider-discovery.js"></script></html>',
          { headers: { "content-type": "text/html; charset=utf-8" } },
        )
      if (path === "/v1/models") {
        const token = request.headers.get("authorization") ?? ""
        catalogs.push(token)
        if (token === "Bearer delayed") await release.promise
        if (token === "Bearer denied") return new Response("测试凭据无效", { status: 401 })
        const ids =
          token === "Bearer empty"
            ? []
            : token === "Bearer other"
              ? ["qwen-chat"]
              : token === "Bearer exact"
                ? ["deepseek-chat", "deepseek-reasoner"]
                : token === "Bearer current"
                  ? ["deepseek-reasoner"]
                  : ["deepseek-v2.9-flash", "deepseek-v2.10-flash", "deepseek-reasoner"]
        return Response.json({ data: ids.map((id) => ({ id, name: id })) })
      }
      // 使用 SDK 的实际 HTTP 协议；本地服务只代替配置持久化与外部模型目录。
      if (path === "/global/provider" && request.method === "POST") {
        const { config: patch, credential } = (await request.json()) as { config: Config; credential: { mode: string; key?: string } }
        if (credential.mode === "set") key = credential.key ?? ""
        if (credential.mode === "clear") key = ""
        writes.push(patch)
        const current = (await file.json()) as Config
        await Bun.write(file, JSON.stringify({ ...current, ...patch }))
        return Response.json(await file.json())
      }
      if (path === "/global/config" || path === "/config") return Response.json(await file.json())
      if (path === "/global/dispose") return Response.json(true)
      if (path === "/auth/chipmate") {
        if (request.method === "PUT") key = ((await request.json()) as { key: string }).key
        return Response.json(request.method === "GET" ? null : true)
      }
      const asset = assets.get(path.slice(1))
      if (asset)
        return new Response(asset, {
          headers: { "content-type": path.endsWith(".css") ? "text/css" : "text/javascript" },
        })
      return new Response("测试服务未实现此路径", { status: 404 })
    },
  })
  // 复用生产消息路由和 Provider 保存流程，不在夹具中补造成功事件。
  const client = createChipMateClient({ baseUrl: server.url.origin })
  const connection = {
    getClient: () => client,
    getConnectionState: () => "connected",
    getConnectionError: () => null,
    getServerInfo: () => undefined,
    unregisterVisible() {},
    unregisterAttached() {},
  }
  const host = Object.assign(
    new ChipMateProvider(vscode.Uri.file(directory), connection as never),
    {
      connectionState: "connected",
      getWorkspaceDirectory: () => directory,
      postMessage: (message: Record<string, unknown>) => {
        messages.push(message)
        void page.evaluate((data) => window.postMessage(data, "*"), message).catch((error) => errors.push(error))
      },
      fetchAndSendProviders: async () => {},
      onBeforeMessage: async (message: Record<string, unknown>) =>
        ["fetchCustomProviderModels", "saveCustomProvider"].includes(String(message.type)) ? message : null,
    },
  )
  const environment = vscode.env as typeof vscode.env & { onDidChangeTelemetryEnabled?: unknown }
  const disposable = vscode.Disposable as typeof vscode.Disposable & { from?: unknown }
  const previous = { event: environment.onDidChangeTelemetryEnabled, from: disposable.from }
  environment.onDidChangeTelemetryEnabled = () => ({ dispose() {} })
  disposable.from = (...items: vscode.Disposable[]) =>
    new vscode.Disposable(() => items.forEach((item) => item?.dispose()))
  let receive: (message: Record<string, unknown>) => Promise<void>
  Reflect.get(host, "setupWebviewMessageHandler").call(host, {
    onDidReceiveMessage(callback: typeof receive) {
      receive = callback
      return { dispose() {} }
    },
  })
  await page.exposeFunction("sendToExtension", (message: Record<string, unknown>) => {
    messages.push(message)
    void receive(message).catch((error) => errors.push(error))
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
  page.on("pageerror", (error) => errors.push(error))
  await page.goto(server.url.origin)
  return {
    page,
    catalogs,
    writes,
    messages,
    release,
    file,
    key: () => key,
    async close() {
      release.resolve()
      host.dispose()
      environment.onDidChangeTelemetryEnabled = previous.event
      disposable.from = previous.from
      await page.close()
      server.stop(true)
      await rm(directory, { recursive: true, force: true })
      expect(errors).toEqual([])
    },
  }
}

for (const width of [420, 300]) {
  test(`首选缺失时从当前密钥目录自动选 Flash 并经真实宿主保存，宽度 ${width}`, async () => {
    const app = await setup(width)
    try {
      const save = app.page.getByRole("button", { name: "保存并在 QA 中使用" })
      await browserExpect(save).toBeDisabled()
      await app.page.getByLabel("API 密钥").fill("fallback")
      await browserExpect(save).toBeEnabled()
      await browserExpect(app.page.getByText("已选择 deepseek-v2.10-flash。", { exact: true })).toBeVisible()
      expect(await app.page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true)
      await save.dblclick()
      await browserExpect(app.page.getByLabel("API 密钥")).toHaveCount(0)
      const config = (await app.file.json()) as Config
      expect(config.model).toBe("chipmate/deepseek-v2.10-flash")
      expect(Object.keys(config.provider?.chipmate?.models ?? {})).toEqual(["deepseek-v2.10-flash"])
      expect(app.key()).toBe("fallback")
      expect(app.catalogs).toEqual(["Bearer fallback"])
      expect(app.messages.filter((message) => message.type === "saveCustomProvider")).toHaveLength(1)
      expect(app.writes).toHaveLength(1)
    } finally {
      await app.close()
    }
  }, 30000)
}

test("精确首选优先，空目录、无 DeepSeek 与鉴权失败均不保存旧模型", async () => {
  const app = await setup()
  try {
    const save = app.page.getByRole("button", { name: "保存并在 QA 中使用" })
    for (const token of ["exact", "empty", "other", "denied"]) {
      await app.page.getByLabel("API 密钥").fill(token)
      await browserExpect.poll(() => app.catalogs.includes(`Bearer ${token}`)).toBe(true)
      if (token === "exact") {
        await browserExpect(app.page.getByText("已选择 deepseek-chat。", { exact: true })).toBeVisible()
        await browserExpect(save).toBeEnabled()
      } else {
        const message =
          token === "empty"
            ? "此服务器上未找到模型。"
            : token === "other"
              ? "服务端未返回配置模型，也没有可选的 DeepSeek 模型。"
              : "认证失败。请检查上方的 API 密钥后重试。"
        await browserExpect(app.page.getByText(message, { exact: true })).toBeVisible()
        await browserExpect(save).toBeDisabled()
      }
    }
    expect(app.writes).toEqual([])
    await app.page.getByRole("button", { name: "高级设置" }).click()
    await browserExpect(app.page.getByLabel("ID", { exact: true })).toHaveCount(0)
  } finally {
    await app.close()
  }
}, 30000)

test("清空或更换密钥立即使旧结果失效，迟到响应不能恢复旧模型", async () => {
  const app = await setup()
  try {
    const key = app.page.getByLabel("API 密钥")
    const save = app.page.getByRole("button", { name: "保存并在 QA 中使用" })
    await key.fill("delayed")
    await browserExpect.poll(() => app.catalogs.includes("Bearer delayed")).toBe(true)
    await key.fill("")
    app.release.resolve()
    await browserExpect
      .poll(() => app.messages.filter((message) => message.type === "customProviderModelsFetched").length)
      .toBe(1)
    await browserExpect(save).toBeDisabled()
    await key.fill("current")
    await browserExpect(app.page.getByText("已选择 deepseek-reasoner。", { exact: true })).toBeVisible()
    await browserExpect(save).toBeEnabled()
    await key.fill("denied")
    await browserExpect(save).toBeDisabled()
    expect(app.writes).toEqual([])
  } finally {
    await app.close()
  }
}, 30000)

test("新密钥先返回时旧密钥的迟到目录不得覆盖当前选择", async () => {
  const app = await setup()
  try {
    const key = app.page.getByLabel("API 密钥")
    await key.fill("delayed")
    await browserExpect.poll(() => app.catalogs.includes("Bearer delayed")).toBe(true)
    await key.fill("current")
    await browserExpect(app.page.getByText("已选择 deepseek-reasoner。", { exact: true })).toBeVisible()
    app.release.resolve()
    await browserExpect
      .poll(() => app.messages.filter((message) => message.type === "customProviderModelsFetched").length)
      .toBe(2)
    await browserExpect(app.page.getByText("已选择 deepseek-reasoner。", { exact: true })).toBeVisible()
    await app.page.getByRole("button", { name: "保存并在 QA 中使用" }).click()
    await browserExpect(app.page.getByLabel("API 密钥")).toHaveCount(0)
    expect((await app.file.json()).model).toBe("chipmate/deepseek-reasoner")
    expect(app.key()).toBe("current")
  } finally {
    await app.close()
  }
}, 30000)

test("手动改选候选模型后须确认新选择，保存不得沿用自动推荐", async () => {
  const app = await setup()
  try {
    const save = app.page.getByRole("button", { name: "保存并在 QA 中使用" })
    await app.page.getByLabel("API 密钥").fill("fallback")
    await browserExpect(save).toBeEnabled()
    await app.page.getByRole("radio", { name: "deepseek-reasoner", exact: true }).check()
    await browserExpect(save).toBeDisabled()
    await app.page.getByRole("button", { name: "使用所选模型" }).click()
    await browserExpect(save).toBeEnabled()
    await save.click()
    await browserExpect(app.page.getByLabel("API 密钥")).toHaveCount(0)
    expect((await app.file.json()).model).toBe("chipmate/deepseek-reasoner")
    expect(app.messages.filter((message) => message.type === "saveCustomProvider")).toHaveLength(1)
  } finally {
    await app.close()
  }
}, 30000)
