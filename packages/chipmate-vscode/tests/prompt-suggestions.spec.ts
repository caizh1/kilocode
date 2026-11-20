import { expect, test, type Locator, type Page } from "@playwright/test"

async function load(page: Page, width = 420, height = 760, theme = "dark-modern") {
  await page.setViewportSize({ width, height })
  const scheme = theme === "light-modern" ? "light" : "dark"
  await page.goto(
    `/iframe.html?id=chat--manual-compaction-confirmation&viewMode=story&globals=colorScheme:${scheme};theme:chipmate-vscode;vscodeTheme:${theme}`,
  )
  await page.locator('[data-testid="manual-compaction-story"]').evaluate((element) => {
    element.style.height = "100vh"
  })
  await expect(page.locator("textarea.prompt-input")).toBeVisible()
  await page.evaluate(() => {
    window.dispatchEvent(
      new MessageEvent("message", {
        data: {
          type: "commandsLoaded",
          commands: [
            { name: "compile", description: "编译当前项目", hints: [] },
            { name: "compare", description: "对比当前变更与基线", hints: [] },
            { name: "complete", description: "检查任务完成情况", hints: [] },
            {
              name: "company-repository-full-analysis-command",
              description: "检查包含超长名称和说明的项目命令在窄侧栏中的布局",
              hints: [],
            },
          ],
        },
      }),
    )
  })
}

async function unobscured(item: Locator) {
  await expect(item).toBeVisible()
  await expect
    .poll(() =>
      item.evaluate((element) => {
        const box = element.getBoundingClientRect()
        return [box.top + 2, box.top + box.height / 2, box.bottom - 2].every((y) =>
          element.contains(document.elementFromPoint(box.left + box.width / 2, y)),
        )
      }),
    )
    .toBe(true)
}

for (const [width, height, theme] of [
  [700, 850, "dark-modern"],
  [420, 760, "dark-modern"],
  [320, 600, "light-modern"],
  [210, 600, "hc-black"],
  [300, 420, "dark-modern"],
] as const) {
  // 覆盖窄侧栏、短窗口、主题与真实鼠标命中，防止只检查 DOM 可见性漏掉裁剪。
  test(`compact-suggestion-${width}x${height}-${theme}`, async ({ page }) => {
    await load(page, width, height, theme)
    const input = page.locator("textarea.prompt-input")
    await input.fill("/com")
    const item = page.locator(".slash-command-item").filter({ hasText: "/compact" })
    await unobscured(item)
    await expect(input).toBeFocused()
    await expect
      .poll(() => page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth))
      .toBeLessThanOrEqual(0)
    await item.click()
    await expect(page.getByRole("alertdialog")).toBeVisible()
    await expect(page.locator(".slash-command-dropdown")).toHaveCount(0)
    await expect(page.locator('[data-testid="manual-compaction-story"]')).toHaveAttribute("data-compact-count", "0")
    await page.getByRole("button", { name: "取消", exact: true }).click()
    await expect(input).toBeFocused()
  })
}

test("suggestion-keyboard-and-resize", async ({ page }) => {
  await load(page)
  const input = page.locator("textarea.prompt-input")
  await input.fill("/")
  for (let index = 0; index < 12; index++) await input.press("ArrowDown")
  await unobscured(page.locator(".slash-command-item--active"))
  await expect(input).toBeFocused()
  await input.press("Escape")
  await expect(page.locator(".slash-command-dropdown")).toHaveCount(0)

  await input.fill("/com")
  await page.setViewportSize({ width: 210, height: 600 })
  await unobscured(page.locator(".slash-command-item").filter({ hasText: "/compact" }))
  await input.press("Enter")
  await expect(page.getByRole("alertdialog")).toBeVisible()
  await page.locator(".manual-compaction-acknowledgement").click()
  await page.getByRole("button", { name: "确认并精简", exact: true }).click()
  await expect(page.locator('[data-testid="manual-compaction-story"]')).toHaveAttribute("data-compact-count", "1")
})

test("suggestion-zoom-and-cleanup", async ({ page }) => {
  await load(page)
  const input = page.locator("textarea.prompt-input")
  await input.fill("/com")
  const dropdown = page.locator(".slash-command-dropdown")
  // 打开期间改变缩放，候选列表应持续对齐输入框并保持在视口内。
  for (const scale of [1.25, 1.5, 2]) {
    await page.evaluate((value) => {
      document.body.style.zoom = String(value)
      const host = document.querySelector<HTMLElement>('[data-testid="manual-compaction-story"]')!
      host.style.height = `calc(100vh / ${value})`
    }, scale)
    await unobscured(page.locator(".slash-command-item").filter({ hasText: "/compact" }))
    await expect
      .poll(async () => {
        const box = (await dropdown.boundingBox())!
        const anchor = (await page.locator(".prompt-input-container").boundingBox())!
        return Math.max(Math.abs(box.x - anchor.x), Math.abs(box.width - anchor.width))
      })
      .toBeLessThanOrEqual(2)
    const box = (await dropdown.boundingBox())!
    expect(box.x).toBeGreaterThanOrEqual(0)
    expect(box.y).toBeGreaterThanOrEqual(0)
    expect(box.x + box.width).toBeLessThanOrEqual(420)
    expect(box.y + box.height).toBeLessThanOrEqual(760)
  }
  await page.evaluate(() => {
    window.dispatchEvent(new CustomEvent("manualCompactionStoryState", { detail: { readonly: true } }))
  })
  await expect(dropdown).toHaveCount(0)
})

test("file-suggestion-selection", async ({ page }) => {
  await page.addInitScript(() => {
    Object.assign(window, {
      acquireVsCodeApi: () => ({
        postMessage: (message: { type: string; requestId?: string }) => {
          if (message.type !== "requestFileSearch") return
          queueMicrotask(() => {
            window.dispatchEvent(
              new MessageEvent("message", {
                data: {
                  type: "fileSearchResult",
                  requestId: message.requestId,
                  dir: "/project",
                  paths: ["src/index.ts", "src/config.ts", "src/commands.ts", "src/model.ts"],
                },
              }),
            )
          })
        },
        getState: () => undefined,
        setState: () => {},
      }),
    })
  })
  await load(page, 320, 600)
  const input = page.locator("textarea.prompt-input")
  await input.fill("@src")
  const item = page.locator(".file-mention-item").filter({ hasText: "index.ts" })
  await unobscured(item)
  await item.click()
  await expect(input).toHaveValue("@src/index.ts ")
  await expect(input).toBeFocused()
  await expect(page.locator(".file-mention-dropdown")).toHaveCount(0)
})
