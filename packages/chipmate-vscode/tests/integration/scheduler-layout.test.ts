import { afterAll, beforeAll, expect, test } from "bun:test"
import { basename, dirname, join, resolve } from "node:path"
import { mkdir } from "node:fs/promises"
import { build } from "esbuild"
import { solidPlugin } from "esbuild-plugin-solid"
import { chromium, expect as browserExpect, type Browser, type Page } from "@playwright/test"
import * as vscode from "vscode"
import { buildWebviewHtml } from "../../src/utils"
import type { SchedulerMessage, SchedulerViewState } from "../../src/shared/scheduled-task"

// 使用生产入口、组件、样式和 HTML 外壳；仅在 VS Code 消息边界提供固定数据。
// 本测试覆盖浏览器布局与操作可达性，不代替后端保存和原生宿主验收。
const prompt = Array.from({ length: 120 }, (_, index) => `第 ${index + 1} 项：检查项目变更，记录证据并汇总结果。`).join(
  "\n",
)
const state: SchedulerViewState = {
  directories: ["/workspace/scheduler-layout"],
  serverTime: 1,
  options: { agents: ["ask"], models: [{ id: "fixture/model", label: "测试模型" }], sessions: [] },
  tasks: [
    {
      id: "schedule-layout",
      name: "长指令任务",
      prompt,
      directory: "/workspace/scheduler-layout",
      timezone: "Asia/Shanghai",
      schedule: { kind: "weekly", days: [1, 2, 3, 4, 5], time: "09:00" },
      agent: "ask",
      model: { providerID: "fixture", modelID: "model" },
      timeoutMinutes: 60,
      version: 7,
      status: "paused",
      nextAt: null,
      createdAt: 1,
    },
  ],
  runs: [],
}
let browser: Browser
let server: ReturnType<typeof Bun.serve>

beforeAll(async () => {
  const root = resolve(import.meta.dir, "../..")
  const solid = dirname(Bun.resolveSync("solid-js/package.json", root))
  const bundle = await build({
    entryPoints: [join(root, "webview-ui/scheduled-tasks/index.tsx"), join(root, "tests/fixtures/scheduler-cards.tsx")],
    outdir: "out",
    bundle: true,
    write: false,
    format: "iife",
    platform: "browser",
    loader: { ".svg": "dataurl", ".ttf": "file", ".woff": "file", ".woff2": "file" },
    plugins: [
      {
        name: "生产组件解析",
        setup(ctx) {
          const aliases: Record<string, string> = {
            "solid-js": join(solid, "dist/solid.js"),
            "solid-js/web": join(solid, "web/dist/web.js"),
            "solid-js/store": join(solid, "store/dist/store.js"),
          }
          ctx.onResolve({ filter: /^solid-js(\/web|\/store)?$/ }, (args) => ({ path: aliases[args.path] }))
          ctx.onResolve({ filter: /^@/, namespace: "file" }, (args) =>
            args.kind === "import-rule"
              ? ctx.resolve(args.path, { kind: "import-statement", resolveDir: args.resolveDir })
              : undefined,
          )
        },
      },
      solidPlugin(),
    ],
    logLevel: "silent",
  })
  const assets = new Map(bundle.outputFiles.map((file) => [basename(file.path), file.contents]))
  const uri = (path: string) => Object.assign(vscode.Uri.parse(path), { toString: () => path })
  server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      const url = new URL(request.url)
      if (url.pathname === "/" || url.pathname === "/cards") {
        const entry = url.pathname === "/cards" ? "scheduler-cards" : "index"
        const html = buildWebviewHtml({ cspSource: url.origin } as vscode.Webview, {
          title: "定时任务布局回归",
          scriptUri: uri(`${url.origin}/${entry}.js`),
          styleUri: uri(`${url.origin}/${entry}.css`),
          iconsBaseUri: uri(`${url.origin}/icons`),
          motionBaseUri: uri(`${url.origin}/motion`),
          workerUri: uri(`${url.origin}/shiki-worker.js`),
        })
        return new Response(html, { headers: { "content-type": "text/html; charset=utf-8" } })
      }
      const asset = assets.get(url.pathname.slice(1))
      return asset
        ? new Response(asset, {
            headers: { "content-type": url.pathname.endsWith(".js") ? "text/javascript" : "text/css" },
          })
        : new Response("资源不存在", { status: 404 })
    },
  })
  browser = await chromium.launch({ headless: true })
}, 30_000)

afterAll(async () => {
  await browser?.close()
  await server?.stop(true)
})

async function applyTheme(page: Page, theme: "dark" | "light" | "high-contrast") {
  await page.evaluate((theme) => {
    document.documentElement.dataset.colorScheme = theme === "light" ? "light" : "dark"
    document.body.dataset.vscodeThemeId = theme
    document.body.classList.toggle("vscode-dark", theme === "dark")
    document.body.classList.toggle("vscode-light", theme === "light")
    document.body.classList.toggle("vscode-high-contrast", theme === "high-contrast")
    const dark = theme !== "light"
    const tokens = {
      "font-family": "system-ui, sans-serif",
      foreground: dark ? "#cccccc" : "#333333",
      descriptionForeground: dark ? "#9d9d9d" : "#616161",
      "sideBar-background": dark ? "#181818" : "#f8f8f8",
      "editor-background": dark ? "#1f1f1f" : "#ffffff",
      "editorWidget-background": dark ? "#202020" : "#ffffff",
      "panel-border": dark ? "#454545" : "#e5e5e5",
      "input-background": dark ? "#313131" : "#ffffff",
      "input-border": dark ? "#454545" : "#cecece",
      "button-background": "#0078d4",
      "button-foreground": "#ffffff",
      "button-secondaryBackground": dark ? "#313131" : "#e5e5e5",
      "button-secondaryForeground": dark ? "#cccccc" : "#333333",
      focusBorder: "#0078d4",
    }
    for (const [name, value] of Object.entries(tokens)) {
      document.documentElement.style.setProperty(`--vscode-${name}`, value)
    }
  }, theme)
}

test("深色定时任务共用设置页靛紫配色，菜单和键盘焦点随主题切换", async () => {
  const page = await browser.newPage({ viewport: { width: 360, height: 640 } })
  await page.addInitScript((value) => {
    Object.assign(window, {
      acquireVsCodeApi: () => ({
        getState: () => undefined,
        setState: () => {},
        postMessage: (message: SchedulerMessage) => {
          if (message.type === "scheduler.ready") window.postMessage({ type: "scheduler.state", value }, "*")
        },
      }),
    })
  }, state)
  try {
    await page.goto(server.url.href)
    await applyTheme(page, "dark")
    const accent = "rgb(196, 165, 245)"
    const primary = "rgb(221, 181, 216)"
    const hover = "rgb(232, 194, 227)"
    const selected = "rgb(41, 43, 64)"
    const main = page.getByRole("main")
    const create = main.getByRole("button", { name: "新建任务", exact: true })
    const tab = page.getByRole("tab", { name: /任务计划/ })
    await browserExpect(main).toHaveCSS("background-color", "rgb(12, 20, 27)")
    await browserExpect(page.getByRole("region", { name: "任务列表" })).toHaveCSS("background-color", "rgb(22, 27, 38)")
    await browserExpect(create).toHaveCSS("background-color", primary)
    await browserExpect(create).toHaveCSS("color", "rgb(36, 27, 40)")
    await create.hover()
    await browserExpect(create).toHaveCSS("background-color", hover)
    await browserExpect(tab).toHaveCSS("background-color", selected)
    await page.keyboard.press("Tab")
    await browserExpect(create).toBeFocused()
    await browserExpect(create).toHaveCSS("outline-color", hover)
    await browserExpect(create).toHaveCSS("outline-offset", "2px")
    const status = page.getByRole("button", { name: /全部状态/ })
    await status.focus()
    await page.keyboard.press("Enter")
    const menu = page.locator('[data-component="select-content"]')
    await browserExpect(menu).toHaveCSS("background-color", "rgb(22, 27, 38)")
    await browserExpect(menu.getByRole("option", { name: "全部状态" })).toHaveCSS("color", accent)
    await page.keyboard.press("Escape")
    await browserExpect(status).toBeFocused()
    await create.hover()
    await page.mouse.down()
    await browserExpect(create).toHaveCSS("background-color", "rgb(202, 162, 199)")
    await page.mouse.up()
    const save = page.getByRole("button", { name: "保存", exact: true })
    await browserExpect(save).toBeDisabled()
    await browserExpect(save).toHaveCSS("background-color", "rgb(32, 38, 48)")
    await page.getByRole("button", { name: "取消", exact: true }).click()

    for (const theme of ["light", "high-contrast"] as const) {
      await applyTheme(page, theme)
      await browserExpect(create).not.toHaveCSS("background-color", primary)
      await browserExpect(tab).not.toHaveCSS("background-color", selected)
    }
    await applyTheme(page, "dark")
    await page.evaluate(() =>
      window.postMessage({ type: "appearanceChanged", appearance: { skin: "night-city", motion: "off" } }, "*"),
    )
    await browserExpect(page.locator("html")).toHaveAttribute("data-chipmate-skin", "night-city")
    await browserExpect(create).not.toHaveCSS("background-color", primary)
  } finally {
    await page.close()
  }
}, 30_000)

for (const [width, height, zoom, theme] of [
  [1000, 720, 1, "light"],
  [360, 640, 1, "dark"],
  [720, 640, 2, "light"],
] as const) {
  test(`长指令可滚动、取消和保存：${width}×${height}，缩放 ${zoom}，${theme}`, async () => {
    // 等效浏览器缩放：保持物理像素尺寸，缩小布局视口；不使用会放大根高度的 CSS zoom。
    const viewport = { width: width / zoom, height: height / zoom }
    const page = await browser.newPage({ viewport, deviceScaleFactor: zoom, colorScheme: theme })
    const messages: SchedulerMessage[] = []
    const errors: string[] = []
    page.on("pageerror", (error) => errors.push(error.message))
    await page.exposeFunction("schedulerPost", async (message: SchedulerMessage) => {
      messages.push(message)
      if (message.type === "scheduler.ready") {
        await page.evaluate((value) => window.postMessage({ type: "scheduler.state", value }, "*"), state)
      }
      if (message.type === "scheduler.command") {
        await page.evaluate(() => window.postMessage({ type: "scheduler.result", value: { version: 8 } }, "*"))
      }
    })
    await page.addInitScript(() => {
      Object.assign(window, {
        acquireVsCodeApi: () => ({
          getState: () => undefined,
          setState: () => {},
          postMessage: (message: unknown) =>
            (window as unknown as { schedulerPost(message: unknown): void }).schedulerPost(message),
        }),
      })
    })
    try {
      await page.goto(server.url.href)
      await applyTheme(page, theme)
      await page.getByRole("button", { name: "编辑", exact: true }).click()
      await browserExpect(page.getByLabel("任务指令")).toHaveValue(prompt)
      await browserExpect(page.getByRole("button", { name: "重复周期 工作日", exact: true })).toBeVisible()
      const evidence = process.env.CHIPMATE_LAYOUT_ARTIFACTS
      if (evidence) {
        await mkdir(evidence, { recursive: true })
        await page.screenshot({ path: join(evidence, `editor-${width}-${zoom}-${theme}.png`) })
      }

      // 必须经真实滚轮到达页尾；click 的自动滚动会掩盖 overflow:hidden 缺陷。
      const main = page.locator('[data-component="scheduled-tasks"]')
      const bounds = (await main.boundingBox())!
      await page.mouse.move(bounds.x + 5, viewport.height / 2)
      await page.mouse.wheel(0, 100_000)
      const cancel = page.getByRole("button", { name: "取消", exact: true })
      await browserExpect(cancel).toBeInViewport()
      await browserExpect(page.getByRole("button", { name: "保存", exact: true })).toBeInViewport()
      if (evidence) await page.screenshot({ path: join(evidence, `footer-${width}-${zoom}-${theme}.png`) })
      expect(await main.evaluate((element) => element.scrollWidth <= element.clientWidth + 1)).toBe(true)
      await cancel.click()
      await browserExpect(page.getByRole("region", { name: "任务列表" })).toBeInViewport()
      expect(messages.filter((message) => message.type === "scheduler.command")).toHaveLength(0)

      await page.getByRole("button", { name: "编辑", exact: true }).click()
      const field = page.getByLabel("任务指令")
      await field.scrollIntoViewIfNeeded()
      const size = (await field.boundingBox())!
      expect(size.height).toBeLessThanOrEqual(viewport.height * 0.55)
      await field.hover()
      await page.mouse.wheel(0, 800)
      await browserExpect.poll(() => field.evaluate((element) => element.scrollTop)).toBeGreaterThan(0)
      await field.focus()
      await page.keyboard.press("ControlOrMeta+End")
      await page.keyboard.type("\n补充验收要求。")
      await browserExpect(field).toHaveValue(`${prompt}\n补充验收要求。`)
      await page.getByRole("button", { name: "时区 Asia/Shanghai", exact: true }).click()
      await page.getByRole("option", { name: "UTC", exact: true }).click()
      await page.getByLabel("超时时间", { exact: true }).fill("90")
      await page.mouse.move(bounds.x + 5, viewport.height / 2)
      await page.mouse.wheel(0, 100_000)
      await browserExpect(page.getByRole("button", { name: "保存", exact: true })).toBeInViewport()
      await cancel.focus()
      await page.keyboard.press("Tab")
      await browserExpect(page.getByRole("button", { name: "保存", exact: true })).toBeFocused()
      await page.keyboard.press("Enter")
      await browserExpect(page.locator(".schedule-editor")).toHaveCount(0)
      const commands = messages.filter((message) => message.type === "scheduler.command")
      expect(commands).toHaveLength(1)
      expect(commands[0]?.command).toMatchObject({
        action: "update",
        taskID: "schedule-layout",
        version: 7,
        definition: { prompt: `${prompt}\n补充验收要求。`, timezone: "UTC", timeoutMinutes: 90 },
      })
      expect(await main.evaluate((element) => element.scrollWidth <= element.clientWidth + 1)).toBe(true)
      expect(errors).toEqual([])
    } finally {
      await page.close()
    }
  }, 30_000)
}

test("QA 卡片展示真实结果并通过正式消息发出操作", async () => {
  const page = await browser.newPage({ viewport: { width: 1000, height: 760 } })
  const messages: unknown[] = []
  await page.exposeFunction("post", (value: unknown) => messages.push(value))
  await page.addInitScript(() => {
    Object.assign(window, {
      acquireVsCodeApi: () => ({
        getState: () => undefined,
        setState: () => {},
        postMessage: (value: unknown) => (window as unknown as { post(value: unknown): void }).post(value),
      }),
    })
  })
  try {
    await page.goto(`${server.url.origin}/cards`)
    await applyTheme(page, "dark")
    const cards = page.locator('[data-component="scheduled-task-card"]')
    await browserExpect(cards).toHaveCount(4)
    if (process.env.CHIPMATE_LAYOUT_ARTIFACTS)
      await page.screenshot({ path: join(process.env.CHIPMATE_LAYOUT_ARTIFACTS, "qa-cards.png") })
    await browserExpect(cards.nth(0)).toContainText("已创建")
    await browserExpect(cards.nth(0)).toContainText("工作日 09:00")
    await cards.nth(0).getByRole("button", { name: "查看任务", exact: true }).click()
    await cards.nth(0).getByRole("button", { name: "立即执行", exact: true }).click()
    await cards.nth(0).getByRole("button", { name: "打开绑定会话", exact: true }).click()
    expect(messages).toContainEqual({ type: "scheduledTaskAction", action: "open_session", sessionID: "session_bound" })
    await browserExpect(cards.nth(0)).toContainText("继续当前会话")
    expect(messages).toContainEqual({ type: "scheduledTaskAction", action: "open", taskID: "schedule_card" })
    expect(messages).toContainEqual({ type: "scheduledTaskAction", action: "run_now", taskID: "schedule_card" })
    await browserExpect(cards.nth(1)).toContainText("已暂停")
    await browserExpect(cards.nth(1).getByRole("button", { name: "立即执行", exact: true })).toHaveCount(0)
    await browserExpect(cards.nth(2)).toContainText("请输入任务指令。")
    await browserExpect(cards.nth(2).getByRole("button")).toHaveCount(0)
    await browserExpect(cards.nth(3)).toContainText("每日提交摘要")
    await browserExpect(cards.nth(3)).toContainText("每次新建会话")
    await cards.nth(3).getByText("已保存的任务指令", { exact: true }).click()
    await browserExpect(cards.nth(3).locator("pre")).toContainText("排除 vendor")
  } finally {
    await page.close()
  }
}, 30_000)

test("运行详情使用最新状态并关联原运行和会话", async () => {
  const page = await browser.newPage({ viewport: { width: 1000, height: 760 } })
  const messages: SchedulerMessage[] = []
  const snapshot = structuredClone(state)
  snapshot.runs = [
    {
      id: "run_layout",
      taskID: "schedule-layout",
      taskVersion: 7,
      directory: state.directories[0],
      scheduledAt: 1,
      createdAt: 1,
      status: "waiting",
      owner: "layout",
      messageID: "message_layout",
      sessionID: "session_layout",
      snapshot: state.tasks[0],
      reason: "需要确认工具权限",
    },
  ]
  await page.exposeFunction("post", async (message: SchedulerMessage) => {
    messages.push(message)
    if (message.type === "scheduler.ready")
      await page.evaluate((value) => window.postMessage({ type: "scheduler.state", value }, "*"), snapshot)
    if (message.type === "scheduler.command")
      await page.evaluate(() => window.postMessage({ type: "scheduler.result", value: {} }, "*"))
  })
  await page.addInitScript(() =>
    Object.assign(window, {
      acquireVsCodeApi: () => ({
        getState: () => undefined,
        setState: () => {},
        postMessage: (value: unknown) => (window as unknown as { post(value: unknown): void }).post(value),
      }),
    }),
  )
  try {
    await page.goto(server.url.href)
    await applyTheme(page, "dark")
    await page.getByRole("tab", { name: /运行历史/ }).click()
    await page.locator(".schedule-run-row").click()
    await browserExpect(page.locator(".schedule-run-row")).toHaveCSS("background-color", "rgb(41, 43, 64)")
    const detail = page.getByRole("complementary", { name: "运行详情" })
    await detail.getByRole("button", { name: "处理请求", exact: true }).click()
    expect(messages).toContainEqual({
      type: "scheduler.openSession",
      sessionID: "session_layout",
      directory: state.directories[0],
    })
    await detail.getByRole("button", { name: "停止本次", exact: true }).click()
    expect(
      messages.some(
        (message) =>
          message.type === "scheduler.command" &&
          message.command.action === "cancel_run" &&
          message.command.runID === "run_layout",
      ),
    ).toBe(true)
    snapshot.runs[0].status = "completed"
    snapshot.runs[0].reason = undefined
    await page.evaluate((value) => window.postMessage({ type: "scheduler.state", value }, "*"), snapshot)
    await browserExpect(detail.locator(".schedule-status")).toHaveText("成功")
    await browserExpect(detail.getByRole("button", { name: "停止本次", exact: true })).toHaveCount(0)
    await detail.getByRole("button", { name: "关闭详情", exact: true }).click()
    await browserExpect(detail).toHaveCount(0)
    await page.evaluate(() => window.postMessage({ type: "scheduler.error", message: "连接失败，请刷新重试" }, "*"))
    await browserExpect(page.getByRole("alert")).toContainText("连接失败")
    await page.getByRole("button", { name: "刷新", exact: true }).click()
    await browserExpect(page.getByRole("alert")).toHaveCount(0)
  } finally {
    await page.close()
  }
}, 30_000)

test("显式切换会话，失效目标需要重新选择，保存后显示实际模式", async () => {
  const page = await browser.newPage({ viewport: { width: 1000, height: 900 } })
  const messages: SchedulerMessage[] = []
  const snapshot = structuredClone(state)
  snapshot.tasks[0].sessionMode = "bound"
  snapshot.tasks[0].sessionID = "session_deleted"
  snapshot.tasks[0].pauseReason = "绑定会话已失效，后续计划已暂停。"
  snapshot.options!.sessions = [{ id: "session_valid", title: "项目提交检查" }]
  await page.exposeFunction("post", async (message: SchedulerMessage) => {
    messages.push(message)
    if (message.type === "scheduler.ready")
      await page.evaluate((value) => window.postMessage({ type: "scheduler.state", value }, "*"), snapshot)
    if (message.type === "scheduler.command")
      await page.evaluate(
        (value) => window.postMessage({ type: "scheduler.result", value: { ...value, version: 8 } }, "*"),
        message.command.definition,
      )
  })
  await page.addInitScript(() =>
    Object.assign(window, {
      acquireVsCodeApi: () => ({
        getState: () => undefined,
        setState: () => {},
        postMessage: (value: unknown) => (window as unknown as { post(value: unknown): void }).post(value),
      }),
    }),
  )
  try {
    await page.goto(server.url.href)
    await applyTheme(page, "dark")
    await page.getByRole("button", { name: "编辑", exact: true }).click()
    await browserExpect(page.getByRole("alert")).toContainText("绑定会话已失效")
    await browserExpect(page.getByRole("button", { name: "保存", exact: true })).toBeDisabled()
    await browserExpect(page.getByRole("button", { name: "打开会话", exact: true })).toBeDisabled()
    await page.getByRole("button", { name: "重新选择会话", exact: true }).click()
    await page.getByRole("option", { name: "项目提交检查", exact: true }).click()
    await page.getByRole("button", { name: "打开会话", exact: true }).click()
    expect(messages).toContainEqual({
      type: "scheduler.openSession",
      sessionID: "session_valid",
      directory: state.directories[0],
    })
    await browserExpect(page.getByRole("button", { name: "保存", exact: true })).toBeEnabled()
    await page.getByRole("button", { name: "会话方式 继续指定会话", exact: true }).click()
    await page.getByRole("option", { name: "每次新建会话", exact: true }).click()
    await browserExpect(page.getByText("仅使用已保存的任务指令和明确引用的资源。", { exact: true })).toBeVisible()
    await page.getByRole("button", { name: "检查任务指令", exact: true }).click()
    await browserExpect(page.getByLabel("任务指令")).toBeFocused()
    await page.getByRole("button", { name: "保存", exact: true }).click()
    await browserExpect(page.getByRole("status")).toContainText("已保存 · 每次新建会话")
    const saved = messages.find((message) => message.type === "scheduler.command")
    expect(saved?.type === "scheduler.command" && saved.command.definition?.sessionMode).toBe("new")
    expect(saved?.type === "scheduler.command" && saved.command.definition?.sessionID).toBeUndefined()
  } finally {
    await page.close()
  }
}, 30_000)
