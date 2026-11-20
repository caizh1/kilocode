import { expect, test, type Page } from "@playwright/test"
import type { EnterpriseState } from "../webview-ui/src/components/EnterpriseAccount"

const story = "/iframe.html?id=chipmate-enterprise-login--account&viewMode=story"
const state: EnterpriseState = {
  authenticated: true,
  name: "caizh",
  statistics: { pending: 2, lost: 0, lastSuccess: Date.now() - 120000 },
}

async function publish(page: Page, next: EnterpriseState, requestId?: string) {
  await page.evaluate(
    ({ state, requestId }) => {
      window.postMessage({ type: "enterpriseAuthState", state, requestId }, "*")
    },
    { state: next, requestId },
  )
}

async function open(page: Page, suffix = "") {
  await page.goto(story + suffix)
  await expect(page.getByRole("button", { name: "LDAP 登录", exact: true })).toBeVisible()
  await publish(page, state)
  await expect(page.getByRole("button", { name: /^账户 caizh/ })).toBeVisible()
}

test("account-header-menu", async ({ page }) => {
  const errors: string[] = []
  page.on("pageerror", (error) => errors.push(error.message))
  await open(page)
  const header = page.locator('[data-component="task-header"]')
  const trigger = page.locator(".enterprise-account-toolbar").getByRole("button", { name: /^账户 caizh/ })
  await expect(trigger).toBeVisible()
  await expect(header.locator(".enterprise-account")).toHaveCount(0)
  const position = await trigger.boundingBox()
  const title = await header.boundingBox()
  expect(position!.y + position!.height).toBeLessThanOrEqual(title!.y)
  await expect(page.getByRole("button", { name: "退出登录", exact: true })).toHaveCount(0)
  await trigger.click()
  const menu = page.getByRole("dialog", { name: "企业账户", exact: true })
  await expect(menu).toBeVisible()
  await expect(menu.locator(".enterprise-account-identity")).toContainText("caizh")
  await expect(menu).toContainText("LDAP 已登录")
  await expect(menu.locator("dl > div").nth(0)).toHaveText("待上报2")
  await expect(menu.locator("dl > div").nth(1)).toHaveText("记录缺失0")
  await expect(menu.locator(".enterprise-account-last-sync")).toContainText("2 分钟前")
  await expect(menu.getByRole("button", { name: "立即同步", exact: true })).toBeFocused()
  await page.keyboard.press("Tab")
  await expect(menu.getByRole("button", { name: "退出登录", exact: true })).toBeFocused()
  await page.keyboard.press("Escape")
  await expect(menu).toHaveCount(0)
  await expect(trigger).toBeFocused()
  await page.keyboard.press("Enter")
  await expect(menu).toBeVisible()
  await header.locator('[data-slot="task-header-title"]').click()
  await expect(menu).toHaveCount(0)
  expect(errors).toEqual([])
})

test("sync-correlation-and-logout", async ({ page }) => {
  await page.addInitScript(() => {
    const messages: Array<{ type: string; requestId?: string }> = []
    Object.assign(window, {
      accountMessages: messages,
      acquireVsCodeApi: () => ({
        postMessage: (message: (typeof messages)[number]) => messages.push(message),
        getState: () => undefined,
        setState: () => {},
      }),
    })
  })
  await open(page)
  await page.getByRole("button", { name: /^账户 caizh/ }).click()
  await page.getByRole("button", { name: "立即同步", exact: true }).click()
  const syncing = page.getByRole("button", { name: "正在同步…", exact: true })
  await expect(syncing).toBeDisabled()
  const messages = () =>
    page.evaluate(
      () =>
        (window as typeof window & { accountMessages: Array<{ type: string; requestId?: string }> }).accountMessages,
    )
  const request = (await messages()).find((message) => message.type === "enterpriseAuthSync")!
  expect(request.requestId).toBeTruthy()
  await publish(page, { ...state, statistics: { pending: 7, lost: 0 } })
  await expect(page.locator(".enterprise-account-menu dd").first()).toHaveText("7")
  await publish(page, { ...state, statistics: { pending: 8, lost: 0 } }, "过期请求")
  await expect(page.locator(".enterprise-account-menu dd").first()).toHaveText("8")
  await expect(syncing).toBeDisabled()
  expect((await messages()).filter((message) => message.type === "enterpriseAuthSync")).toHaveLength(1)
  await publish(
    page,
    { ...state, statistics: { pending: 2, lost: 0, error: "连接暂时失败，可再次同步" } },
    request.requestId,
  )
  await expect(page.getByRole("button", { name: "立即同步", exact: true })).toBeEnabled()
  await expect(page.getByRole("alert")).toHaveText("连接暂时失败，可再次同步")
  await page.getByRole("button", { name: "退出登录", exact: true }).click()
  expect((await messages()).filter((message) => message.type === "enterpriseAuthLogout")).toHaveLength(1)
  await publish(page, { authenticated: false })
  await expect(page.getByRole("button", { name: "LDAP 登录", exact: true })).toBeVisible()
  await expect(page.locator(".enterprise-account-menu")).toHaveCount(0)
  await expect(page.locator(".enterprise-account-trigger")).toHaveCount(0)
})

for (const theme of ["dark-modern", "light-modern", "hc-black"]) {
  test(`responsive-account-${theme}`, async ({ page }) => {
    await open(page, `&globals=theme:chipmate-vscode;vscodeTheme:${theme}`)
    await publish(page, {
      ...state,
      name: "企业用户名称".repeat(20),
      statistics: { pending: 1234, lost: 3, error: "网络连接失败".repeat(30) },
    })
    for (const width of [240, 320, 390, 720]) {
      for (const zoom of [1, 2]) {
        await page.setViewportSize({ width, height: 860 })
        await page.evaluate((value) => {
          document.body.style.zoom = String(value)
        }, zoom)
        const trigger = page.locator(".enterprise-account-trigger")
        await trigger.click()
        const menu = page.locator(".enterprise-account-menu")
        await expect(menu).toBeVisible()
        for (const element of [
          trigger,
          menu,
          menu.getByRole("button", { name: "立即同步", exact: true }),
          menu.getByRole("button", { name: "退出登录", exact: true }),
        ]) {
          await element.scrollIntoViewIfNeeded()
          const bounds = await element.boundingBox()
          expect(bounds).not.toBeNull()
          expect(bounds!.x).toBeGreaterThanOrEqual(-1)
          expect(bounds!.x + bounds!.width).toBeLessThanOrEqual(width + 1)
        }
        await expect(menu.locator(".enterprise-account-identity strong")).toHaveText("企业用户名称".repeat(20))
        await expect(menu.locator("dd[data-error]")).toHaveText("3")
        expect(
          await trigger
            .locator(".codicon")
            .evaluateAll((icons) => icons.every((icon) => getComputedStyle(icon).position !== "absolute")),
        ).toBe(true)
        await page.keyboard.press("Escape")
        expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width)
      }
    }
  })
}

test("healthy-account-without-header", async ({ page }) => {
  await page.goto("/iframe.html?id=chipmate-enterprise-login--default&viewMode=story")
  await expect(page.getByRole("button", { name: "LDAP 登录", exact: true })).toBeVisible()
  await publish(page, { authenticated: true, name: "caizh", statistics: { pending: 0, lost: 0 } })
  await expect(page.locator(".enterprise-account-toolbar .enterprise-account-trigger")).toBeVisible()
  await expect(page.locator(".enterprise-account-status")).toHaveCount(0)
  await page.getByRole("button", { name: "账户 caizh", exact: true }).click()
  await expect(page.locator(".enterprise-account-last-sync")).toContainText("尚未同步")
})

test("native-title-opens-menu-without-account-row-in-conversation", async ({ page }) => {
  await page.goto("/iframe.html?id=chipmate-enterprise-login--native-account&viewMode=story")
  await expect(page.getByRole("button", { name: "LDAP 登录", exact: true })).toBeVisible()
  await publish(page, state)
  await expect(page.locator('[data-component="task-header"]')).toBeVisible()
  await expect(page.locator('[data-component="task-header"] .enterprise-account')).toHaveCount(0)
  await expect(page.getByRole("button", { name: /^账户 caizh/ })).toHaveCount(0)
  expect((await page.locator(".enterprise-account-toolbar").boundingBox())!.height).toBe(0)
  await page.evaluate(() => window.postMessage({ type: "enterpriseAccountOpen" }, "*"))
  await expect(page.getByRole("dialog", { name: "企业账户", exact: true })).toBeVisible()
  await expect(page.getByRole("button", { name: "立即同步", exact: true })).toBeVisible()
  await page.keyboard.press("Escape")
  await expect(page.getByRole("dialog", { name: "企业账户", exact: true })).toHaveCount(0)
})
