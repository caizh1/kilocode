import { expect, test, type Page } from "@playwright/test"

type Theme = "dark-modern" | "light-modern" | "hc-black" | "hc-light"

const SIDEBAR_STORY = "prompt-input--qa-auto-approve-disabled-420"
const AGENT_MANAGER_STORY = "agentmanager--readable-chat-420"

function story(id: string, theme: Theme) {
  const scheme = theme === "light-modern" || theme === "hc-light" ? "light" : "dark"
  return `/iframe.html?id=${id}&viewMode=story&globals=colorScheme:${scheme};theme:chipmate-vscode;vscodeTheme:${theme}`
}

async function installHost(page: Page) {
  await page.addInitScript(() => {
    const messages: unknown[] = []
    Object.defineProperty(window, "__chipmateAutoApproveMessages", {
      configurable: true,
      value: messages,
    })
    Object.defineProperty(window, "acquireVsCodeApi", {
      configurable: true,
      value: () => ({
        postMessage: (message: unknown) => messages.push(structuredClone(message)),
        getState: () => undefined,
        setState: () => {},
      }),
    })
  })
}

async function load(page: Page, id: string, width: number, theme: Theme) {
  await page.setViewportSize({ width, height: 720 })
  await page.goto(story(id, theme), { waitUntil: "load" })
  await page.waitForSelector("#storybook-root *", { state: "attached" })
}

async function sendState(page: Page, active: boolean) {
  await page.evaluate((value) => {
    window.dispatchEvent(new MessageEvent("message", { data: { type: "autoApproveState", active: value } }))
  }, active)
}

async function requests(page: Page) {
  return page.evaluate(() =>
    (window as typeof window & { __chipmateAutoApproveMessages: { type: string; enabled?: boolean }[] })
      .__chipmateAutoApproveMessages.filter((message) => message.type === "toggleAutoApprove")
      .map((message) => message.enabled),
  )
}

test("显式选择审批方式；收到宿主确认才更新底栏", async ({ page }) => {
  await installHost(page)
  await load(page, SIDEBAR_STORY, 420, "dark-modern")
  const button = page.locator('[data-ui="qa-action-auto-approve"]')
  await expect(button).toHaveAccessibleName("Request approval")
  await button.click()
  await expect(page.getByRole("option", { selected: true })).toHaveText("Request approval")
  await page.keyboard.press("End")
  await expect(page.getByRole("option", { name: "Auto-approve" })).toBeFocused()
  await page.keyboard.press("Enter")
  await expect.poll(() => requests(page)).toEqual([true])
  await expect(button).toHaveAccessibleName("Request approval")
  await sendState(page, true)
  await expect(button).toHaveAccessibleName("Auto-approve")
  await button.click()
  await page.getByRole("option", { name: "Request approval" }).click()
  await expect.poll(() => requests(page)).toEqual([true, false])
  await sendState(page, false)
  await expect(button).toHaveAccessibleName("Request approval")
  await button.press("Enter")
  await page.keyboard.press("Escape")
  await expect(button).toBeFocused()
  await expect(button).toHaveAttribute("aria-expanded", "false")
  await expect.poll(() => requests(page)).toEqual([true, false])
})

const themes: Theme[] = ["dark-modern", "light-modern", "hc-black", "hc-light"]
for (const theme of themes) {
  test(`窄屏和宽屏显示当前审批策略 · ${theme}`, async ({ page }) => {
    await installHost(page)
    for (const width of [200, 420, 1024]) {
      await load(page, SIDEBAR_STORY, width, theme)
      const button = page.locator('[data-ui="qa-action-auto-approve"]')
      await sendState(page, true)
      await expect(button).toHaveAccessibleName("Auto-approve")
      await button.click()
      await expect(page.getByRole("option", { selected: true })).toHaveText("Auto-approve")
      await expect(page.getByRole("option", { name: "Request approval" })).toBeInViewport()
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width)
      await page.keyboard.press("Escape")
      await expect(button).toBeFocused()
    }
  })
}

test("Agent Manager 同步宿主审批方式", async ({ page }) => {
  await installHost(page)
  await load(page, AGENT_MANAGER_STORY, 420, "dark-modern")
  const button = page.locator('[data-ui="qa-action-auto-approve"]')
  await expect(button).toHaveAccessibleName("Request approval")
  await sendState(page, true)
  await expect(button).toHaveAccessibleName("Auto-approve")
})
