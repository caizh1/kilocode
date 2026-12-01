import { expect, test, type Page } from "@playwright/test"
import path from "node:path"
const evidence = path.resolve(import.meta.dirname, "../../../.runtime/header-redesign-20261117/screenshots")
async function load(page: Page, width = 640, theme = "dark-modern") {
  await page.setViewportSize({ width, height: 900 })
  await page.addInitScript(() => {
    if ("headerRequests" in window) return
    Object.assign(window, { headerRequests: [] })
    window.addEventListener("headerHostRequest", (event) =>
      (window as unknown as { headerRequests: unknown[] }).headerRequests.push((event as CustomEvent).detail),
    )
  })
  await page.goto(
    `/iframe.html?id=chat-header-redesign--default&viewMode=story&globals=theme:chipmate-vscode;vscodeTheme:${theme}`,
  )
  await expect(page.getByTestId("header-design")).toBeVisible()
}
async function state(page: Page, value: Record<string, string | boolean>) {
  await page.evaluate((detail) => window.dispatchEvent(new CustomEvent("headerDesignState", { detail })), value)
}
async function geometry(page: Page) {
  return page.locator(".chat-messages-wrapper, .chat-input").evaluateAll((elements) =>
    elements.map((element) => {
      const box = element.getBoundingClientRect()
      return { top: box.top, height: box.height }
    }),
  )
}
async function openTodos(page: Page, narrow = false) {
  if (narrow) {
    await page.locator('[data-slot="task-header-more"]').click()
    await page
      .locator('[data-slot="task-header-menu"]')
      .getByRole("button", { name: /待办事项/ })
      .click()
  } else await page.locator('[data-slot="task-header-todos-trigger"]').click()
  return page.locator('[data-component="task-header-todos"]')
}
test("单行顶部、待办浮层与回退边界", async ({ page }) => {
  await load(page)
  const header = page.locator('[data-component="task-header-shell"]')
  await expect(header.locator('[data-slot="task-header-context"]')).toContainText("207.4K")
  expect((await header.boundingBox())!.height).toBeLessThanOrEqual(42)
  const before = await geometry(page)
  await page.screenshot({ animations: "disabled", path: path.join(evidence, "wide.png") })
  const panel = await openTodos(page)
  expect(await geometry(page)).toEqual(before)
  await expect(panel.getByRole("listitem")).toHaveCount(6)
  await expect(panel.getByRole("checkbox")).toHaveCount(0)
  const revert = panel.getByRole("button", { name: "回到此步：确认 TRIM 编译开关", exact: true })
  await revert.click()
  await expect(page.getByTestId("header-design")).toHaveAttribute("data-revert-count", "1")
  await state(page, { status: "busy" })
  await expect(revert).toBeDisabled()
  await expect(page.getByRole("button", { name: "精简会话", exact: true })).toBeDisabled()
  await state(page, { status: "idle" })
  await page.screenshot({ animations: "disabled", path: path.join(evidence, "todos.png") })
  await state(page, { sessionID: "header-other" })
  await expect(panel).toHaveCount(0)
  await state(page, { completed: true })
  await expect(header.getByRole("button", { name: "6 个待办已完成", exact: true })).toBeVisible()
  await state(page, { empty: true })
  await expect(header.locator('[data-slot="task-header-todos-trigger"]')).toHaveCount(0)
})
test("用量浮层与精简确认", async ({ page }) => {
  await load(page)
  const before = await geometry(page)
  await page.getByRole("button", { name: "用量与时间线", exact: true }).click()
  const graph = page.locator('[data-component="task-header-graph"]')
  await expect(graph).toContainText("207.4K / 256.0K")
  await expect(graph).toContainText("184.2K")
  expect(await geometry(page)).toEqual(before)
  await graph.getByRole("button", { name: "模型明细", exact: true }).click()
  await expect(graph).toContainText("当前模型")
  await expect(graph).toContainText("费用暂不可用")
  await page.screenshot({ animations: "disabled", path: path.join(evidence, "usage.png") })
  await page.keyboard.press("Escape")
  await page.getByRole("button", { name: "精简会话", exact: true }).click()
  const dialog = page.getByRole("alertdialog")
  await expect(dialog.getByRole("button", { name: "确认并精简" })).toBeDisabled()
  await dialog.getByRole("button", { name: "取消", exact: true }).click()
  await expect(page.getByTestId("header-design")).toHaveAttribute("data-compact-count", "0")
  await state(page, { readonly: true })
  await expect(page.getByRole("button", { name: "精简会话", exact: true })).toHaveCount(0)
})

test("窄栏离开会话时关闭用量浮层", async ({ page }) => {
  await load(page, 256)
  const more = page.locator('[data-slot="task-header-more"]')
  const usage = page.locator('[data-slot="task-header-menu"]').getByRole("button", { name: "用量与时间线" })
  const graph = page.locator('[data-component="task-header-graph"]')
  await more.click()
  await usage.click()
  await expect(graph).toBeVisible()

  await state(page, { active: false })
  await expect(graph).toHaveCount(0)
  await page.evaluate(() =>
    window.dispatchEvent(new MessageEvent("message", { data: { type: "timelineSettingLoaded", visible: true } })),
  )
  await expect(graph).toHaveCount(0)
  await state(page, { active: true })
  await expect(graph).toHaveCount(0)

  const updates = await page.evaluate(() =>
    (window as unknown as { headerRequests: { key?: string; value?: unknown }[] }).headerRequests
      .filter((request) => request.key === "showTaskTimeline")
      .map((request) => request.value),
  )
  expect(updates).toEqual([true])
  await more.click()
  await usage.click()
  await expect(graph).toBeVisible()
})

test("导航、全文搜索与焦点恢复", async ({ page }) => {
  await load(page)
  await page.getByRole("button", { name: "对话导航", exact: true }).click()
  await expect(page.getByRole("tab", { name: "我的输入", exact: true })).toHaveAttribute("aria-selected", "true")
  await page.screenshot({ animations: "disabled", path: path.join(evidence, "navigation.png") })
  await page.getByRole("tab", { name: "我的输入", exact: true }).press("ArrowRight")
  await expect(page.getByRole("tab", { name: "全文搜索", exact: true })).toHaveAttribute("aria-selected", "true")
  await page.getByRole("textbox", { name: "搜索聊天", exact: true }).fill("trim")
  await expect(page.locator('[data-slot="transcript-search-counter"]')).toBeVisible()
  const panel = page.getByRole("region", { name: "对话导航", exact: true })
  await expect(panel.getByRole("button", { name: "关闭对话导航", exact: true })).toHaveCount(1)
  await expect(panel.getByRole("button", { name: "关闭搜索", exact: true })).toHaveCount(0)
  await panel.getByRole("button", { name: "下一个匹配项", exact: true }).click()
  await expect(page.locator("[data-search-active]")).toHaveCount(1)
  await page.screenshot({ animations: "disabled", path: path.join(evidence, "search.png") })
  const search = page.getByRole("textbox", { name: "搜索聊天", exact: true })
  await search.fill("不存在的检索内容")
  await expect(page.locator('[data-slot="transcript-search-empty"]')).toBeVisible()
  await panel.getByRole("button", { name: "使用正则表达式", exact: true }).click()
  await search.fill("[")
  await expect(page.locator('[data-slot="transcript-search-error"]')).toBeVisible()
  await expect(panel.getByRole("button", { name: "下一个匹配项", exact: true })).toBeDisabled()
  await page.keyboard.press("Escape")
  await expect(panel).toHaveCount(0)
  await expect(page.locator("textarea.prompt-input")).toBeFocused()
})

test("长标题、长模型与菜单完整名称", async ({ page }) => {
  await load(page)
  const title =
    "分析 MP_CP_TransactionRecoveryManager 的完整调用关系、断电恢复时序及 trim_range_validation_and_boundary_alignment 单元测试"
  await state(page, { title, longModel: true })
  const label = page.locator('[data-slot="task-header-title-label"]')
  await expect(page.locator('[data-slot="task-header-title-trigger"]')).toHaveAttribute("title", title)
  expect(await label.evaluate((e) => e.scrollWidth > e.clientWidth)).toBe(true)
  const model = page.locator(".prompt-selector-trigger--model")
  expect((await model.boundingBox())!.width).toBeLessThanOrEqual(220)
  await model.click()
  const name = page
    .locator(".model-selector-item-name-main")
    .filter({ hasText: "Qwen3-Coder-480B-A35B-Instruct-Enterprise-LongContext" })
  await expect(name).toBeVisible()
  expect(await name.evaluate((e) => getComputedStyle(e).whiteSpace)).toBe("normal")
  expect(await name.evaluate((e) => e.scrollWidth <= e.clientWidth + 1)).toBe(true)
  await page.screenshot({ animations: "disabled", path: path.join(evidence, "long-model.png") })
  await page.getByRole("treeitem").filter({ hasText: "DeepSeek-V4-Flash-Reasoning-Enterprise-LongContext" }).click()
  await expect(page.getByTestId("header-design")).toHaveAttribute("data-model", "second")
})
test("长待办固定标题、内部滚动与窄侧栏工具操作", async ({ page }) => {
  await load(page, 320)
  await state(page, { longTodos: true })
  const before = await geometry(page)
  const panel = await openTodos(page, true)
  expect(await geometry(page)).toEqual(before)
  await expect(panel.locator('[data-status="in_progress"]')).toBeInViewport()
  const list = panel.locator('[data-slot="task-header-todos-list"]')
  expect(await list.evaluate((e) => e.scrollHeight > e.clientHeight)).toBe(true)
  expect((await panel.boundingBox())!.height).toBeLessThanOrEqual(420)
  expect(await panel.evaluate((e) => e.scrollWidth <= e.clientWidth)).toBe(true)
  await page.screenshot({ animations: "disabled", path: path.join(evidence, "long-todos.png") })
  await page.keyboard.press("Escape")
  await page.locator('[data-ui="qa-action-more"]').click()
  const menu = page.locator('[data-ui="qa-action-more-menu"]')
  for (const name of ["CodeGraph 索引", "RAG 索引", "Documents 索引"])
    await expect(menu.getByRole("menuitem", { name, exact: true })).toBeVisible()
  await page.screenshot({ animations: "disabled", path: path.join(evidence, "narrow-menu.png") })
  await menu.getByRole("menuitem", { name: "开启自动审批" }).click()
  await expect
    .poll(() =>
      page.evaluate(
        () =>
          (window as unknown as { headerRequests: { type: string }[] }).headerRequests.filter(
            (r) => r.type === "toggleAutoApprove",
          ).length,
      ),
    )
    .toBe(1)
  await page.locator('[data-ui="qa-action-more"]').click()
  await menu.getByRole("menuitem", { name: /推理|思考/ }).click()
  await page.locator('[data-ui="qa-thinking-menu"]').getByRole("menuitem", { name: "Low", exact: true }).click()
  await expect(page.getByTestId("header-design")).toHaveAttribute("data-variant", "low")
})
test("Tab 接受位置稳定，键盘接受后仅发送一次", async ({ page }) => {
  await load(page)
  await state(page, { empty: true })
  const composer = page.locator('[data-ui="qa-composer"]')
  const before = await composer.boundingBox()
  await state(page, { predict: true })
  await expect(page.locator("[data-prediction-id]")).toBeVisible()
  const hint = page.locator(".prompt-prediction-hint")
  await expect(hint).toHaveText("Tab接受")
  expect((await composer.boundingBox())!.height).toEqual(before!.height)
  const input = page.locator("textarea.prompt-input")
  expect((await hint.boundingBox())!.y).toBeGreaterThanOrEqual(
    (await input.boundingBox())!.y + (await input.boundingBox())!.height,
  )
  const inputArea = await page.locator('[data-ui="qa-composer-input"]').boundingBox()
  expect((await hint.boundingBox())!.y + (await hint.boundingBox())!.height).toBeLessThanOrEqual(
    inputArea!.y + inputArea!.height,
  )
  await page.screenshot({ animations: "disabled", path: path.join(evidence, "prediction.png") })
  await input.focus()
  await input.dispatchEvent("compositionstart")
  await expect(page.locator("[data-prediction-id]")).toHaveCount(0)
  await input.dispatchEvent("compositionend")
  await expect(page.locator("[data-prediction-id]")).toBeVisible()
  await input.press("Tab")
  await expect(input).toHaveValue("请继续补充边界条件测试，并运行相关用例验证。")
  await expect(page.locator("[data-prediction-id]")).toHaveCount(0)
  await input.press("Enter")
  await expect(page.getByTestId("header-design")).toHaveAttribute(
    "data-sent",
    "请继续补充边界条件测试，并运行相关用例验证。",
  )
  await expect(page.getByTestId("header-design")).toHaveAttribute("data-send-count", "1")
})
test("Windows 截图按钮与 Tab 接受分列，模型选择器不受挤压", async ({ page }, testInfo) => {
  await page.addInitScript(() => Object.defineProperty(navigator, "userAgent", { value: "Windows" }))
  const composer = page.locator('[data-ui="qa-composer"]')
  const editor = composer.locator('[data-ui="qa-composer-input"]')
  const tools = editor.locator(".prompt-input-tools")
  const capture = composer.getByRole("button", { name: "截图并标注", exact: true })
  const hint = editor.locator(".prompt-prediction-hint")
  const input = editor.locator("textarea")

  for (const { width, theme, zoom } of [
    { width: 300, theme: "dark-modern", zoom: 1 },
    { width: 420, theme: "light-modern", zoom: 1.25 },
    { width: 200, theme: "hc-black", zoom: 1 },
  ]) {
    await load(page, width, theme)
    await page.evaluate((value) => (document.documentElement.style.zoom = String(value)), zoom)
    await state(page, { empty: true, longModel: true })
    await expect(composer).toHaveAttribute("data-compact-tools", "true")
    await expect(capture).toBeEnabled()
    expect(await capture.evaluate((button) => !!button.closest('[data-ui="qa-composer-input"]'))).toBe(true)

    const height = (await tools.boundingBox())!.height
    await state(page, { predict: true })
    await expect(hint).toHaveText("Tab接受")
    await composer.scrollIntoViewIfNeeded()
    await expect(capture).toBeInViewport()
    await expect(hint).toBeInViewport()
    const [editorBox, captureBox, hintBox] = await Promise.all([
      editor.boundingBox(),
      capture.boundingBox(),
      hint.boundingBox(),
    ])
    expect((await tools.boundingBox())!.height).toBe(height)
    const left = captureBox!.x - editorBox!.x
    const right = editorBox!.x + editorBox!.width - hintBox!.x - hintBox!.width
    expect(left).toBeGreaterThanOrEqual(0)
    expect(left).toBeLessThanOrEqual(12 * zoom)
    expect(right).toBeGreaterThanOrEqual(0)
    expect(right).toBeLessThanOrEqual(12 * zoom)
    expect(captureBox!.x + captureBox!.width).toBeLessThan(hintBox!.x)
    expect(Math.abs(captureBox!.y + captureBox!.height / 2 - hintBox!.y - hintBox!.height / 2)).toBeLessThanOrEqual(1)
    await expect(capture).not.toHaveCSS("position", "absolute")
    await expect(capture.locator(".codicon")).not.toHaveCSS("position", "absolute")

    const [withCapture, withoutCapture] = await capture.evaluate((button) => {
      const model = button.closest('[data-ui="qa-composer"]')!.querySelector(".prompt-selector-trigger--model")!
      const bounds = () => {
        const { x, width } = model.getBoundingClientRect()
        return { x, width }
      }
      const before = bounds()
      const display = button.style.display
      button.style.display = "none"
      const after = bounds()
      button.style.display = display
      return [before, after]
    })
    expect(withCapture).toEqual(withoutCapture)

    if (theme === "dark-modern") {
      const proof = testInfo.outputPath("composer-layout.png")
      await composer.screenshot({ path: proof, animations: "disabled" })
      await testInfo.attach("composer-layout", { path: proof, contentType: "image/png" })
    }
    await input.focus()
    await page.keyboard.press("Tab")
    await expect(input).toHaveValue("请继续补充边界条件测试，并运行相关用例验证。")
    await expect(input).toBeFocused()
    await expect(hint).toHaveCount(0)
    await page.keyboard.press("Tab")
    await expect(capture).toBeFocused()
    await expect(capture).toHaveCSS("outline-style", "solid")
    await page.keyboard.press("Enter")
    await expect(capture).toBeDisabled()
    expect(
      await page.evaluate(
        () =>
          (window as unknown as { headerRequests: { type: string }[] }).headerRequests.filter(
            (request) => request.type === "captureDesktop",
          ).length,
      ),
    ).toBe(1)
  }
})

test("各主题和缩放等效宽度无溢出、按钮同排且图标处于正常流", async ({ page }) => {
  for (const theme of ["dark-modern", "light-modern", "hc-black"]) {
    for (const width of [200, 280, 320, 420, 640, 1024]) {
      await load(page, width, theme)
      const result = await page.locator('[data-component="task-header-shell"]').evaluate((shell) => ({
        overflow: document.documentElement.scrollWidth - window.innerWidth,
        height: shell.getBoundingClientRect().height,
        buttons: [
          ...document.querySelectorAll<HTMLButtonElement>(
            '[data-ui="qa-composer-footer"] button, [data-component="task-header-shell"] button',
          ),
        ]
          .filter((e) => e.getClientRects().length)
          .map((e) => {
            const r = e.getBoundingClientRect()
            return { left: r.left, right: r.right, height: r.height }
          }),
        absolute: [
          ...document.querySelectorAll(
            '[data-component="task-header-shell"] .codicon, [data-ui="qa-composer-footer"] .codicon',
          ),
        ].some((e) => getComputedStyle(e).position === "absolute"),
      }))
      expect(result.overflow, `${width} ${theme}`).toBeLessThanOrEqual(0)
      expect(result.height).toBeLessThanOrEqual(42)
      expect(result.absolute).toBe(false)
      for (const rect of result.buttons) {
        expect(rect.left).toBeGreaterThanOrEqual(0)
        expect(rect.right, `${width} ${theme}`).toBeLessThanOrEqual(width)
        expect(rect.height).toBeGreaterThanOrEqual(28)
      }
      const tops = await page
        .locator('[data-ui="qa-composer-footer"] button')
        .evaluateAll((es) =>
          es.filter((e) => e.getClientRects().length).map((e) => Math.round(e.getBoundingClientRect().top)),
        )
      expect(Math.max(...tops) - Math.min(...tops)).toBeLessThanOrEqual(2)
      if (width === 320 || width === 640)
        await page.screenshot({ animations: "disabled", path: path.join(evidence, `${theme}-${width}.png`) })
    }
  }
})

test("短窗口的组合极端状态与停止操作", async ({ page }) => {
  await load(page, 320)
  await page.setViewportSize({ width: 320, height: 480 })
  await state(page, { title: "TransactionRecoveryManager_".repeat(12), longModel: true, longTodos: true })
  const panel = await openTodos(page, true)
  const box = await panel.boundingBox()
  expect(box!.x).toBeGreaterThanOrEqual(0)
  expect(box!.y).toBeGreaterThanOrEqual(0)
  expect(box!.x + box!.width).toBeLessThanOrEqual(320)
  expect(box!.y + box!.height).toBeLessThanOrEqual(480)
  await page.keyboard.press("Escape")
  await state(page, { status: "busy" })
  await expect(page.getByRole("button", { name: "停止", exact: true })).toBeVisible()
  await page.getByRole("button", { name: "停止", exact: true }).click()
  await expect(page.getByTestId("header-design")).toHaveAttribute("data-abort-count", "1")
  await expect(page.getByRole("button", { name: "发送", exact: true })).toBeVisible()
})

test("正文待办默认折叠，仍可展开历史和定位搜索结果", async ({ page }) => {
  await load(page, 320)
  const record = page.locator('[data-part-id="todo-checkpoint"]')
  await expect(record).toBeVisible()
  const trigger = record.locator('[data-slot="collapsible-trigger"]')
  await expect(trigger).toHaveAttribute("aria-expanded", "false")
  await expect(record.getByRole("checkbox")).toHaveCount(0)
  await trigger.click()
  await expect(record.getByRole("checkbox")).toHaveCount(6)
  await trigger.click()
  await expect(record.getByRole("checkbox")).toHaveCount(0)
  const panel = await openTodos(page, true)
  await expect(panel.getByRole("listitem")).toHaveCount(6)
  await page.keyboard.press("Escape")
  await expect(panel).toHaveCount(0)
  await expect(page.locator('[data-slot="task-header-more"]')).toBeFocused()
  await page.getByRole("button", { name: "对话导航", exact: true }).click()
  await page.getByRole("tab", { name: "全文搜索", exact: true }).click()
  await page.getByRole("textbox", { name: "搜索聊天", exact: true }).fill("整理修改说明")
  await expect(page.locator('[data-slot="transcript-search-counter"]')).toHaveText("1 / 1")
  await page.getByRole("button", { name: "下一个匹配项", exact: true }).click()
  await expect(trigger).toHaveAttribute("aria-expanded", "true")
  await expect(record.getByRole("checkbox", { name: "整理修改说明", exact: true })).toBeVisible()
})

test("窄侧栏直接显示思考档位，进一步缩窄后可从更多菜单继续切换", async ({ page }) => {
  await load(page, 470)
  await state(page, { longModel: true, status: "busy" })
  const composer = page.locator('[data-ui="qa-composer"]')
  const thinking = composer.locator(".prompt-selector-trigger--thinking")
  await expect(composer).toHaveAttribute("data-compact-tools", "true")
  await expect(thinking).toBeVisible()
  await expect(thinking).toHaveText("High")
  const row = composer.locator(
    '.prompt-selector-trigger--model, .prompt-selector-trigger--thinking, [data-ui="qa-action-more"], [data-ui="qa-action-submit"]',
  )
  const boxes = await row.evaluateAll((items) => items.map((item) => item.getBoundingClientRect().toJSON()))
  expect(boxes).toHaveLength(4)
  for (const [index, box] of boxes.entries()) {
    expect(Math.abs(box.top - boxes[0].top)).toBeLessThanOrEqual(2)
    if (index > 0) expect(box.left - boxes[index - 1].right).toBeGreaterThanOrEqual(4)
  }
  await thinking.click()
  await expect(page.getByRole("option", { name: "High" })).toBeFocused()
  await page.keyboard.press("Home")
  await page.keyboard.press("Enter")
  await expect(page.getByTestId("header-design")).toHaveAttribute("data-variant", "low")
  await expect(thinking).toHaveText("Low")
  await expect(page.locator("textarea.prompt-input")).toBeFocused()

  await page.setViewportSize({ width: 240, height: 720 })
  await expect(thinking).toBeHidden()
  await composer.locator('[data-ui="qa-action-more"]').click()
  const fallback = page.getByRole("menuitem", { name: "推理强度", exact: true })
  await expect(fallback).toContainText("Low")
  await fallback.click()
  await page.getByRole("menuitem", { name: "Medium", exact: true }).click()
  await page.setViewportSize({ width: 420, height: 720 })
  await expect(thinking).toBeVisible()
  await expect(thinking).toHaveText("Medium")
  await composer.getByRole("button", { name: "停止", exact: true }).click()
  await expect(page.getByTestId("header-design")).toHaveAttribute("data-abort-count", "1")
})

test("常规模式名称与窄屏推理选项保持完整显示", async ({ page }) => {
  await load(page)
  const mode = page.locator(".mode-switcher-trigger-label")
  expect(await mode.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true)
  await page.setViewportSize({ width: 320, height: 720 })
  await page.locator('[data-ui="qa-action-more"]').click()
  await page.getByRole("menuitem", { name: /推理强度/ }).click()
  const labels = page.locator('[data-ui="qa-thinking-menu"] [data-slot="dropdown-menu-item-label"]')
  await expect(labels).toHaveText(["Low", "Medium", "High"])
  for (const label of await labels.all()) {
    expect(await label.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true)
    expect((await label.boundingBox())!.height).toBeLessThan(30)
  }
})
