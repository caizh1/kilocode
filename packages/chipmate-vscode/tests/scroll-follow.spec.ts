import { expect, test, type Page } from "@playwright/test"

const url = "/iframe.html?id=chat-auto-scroll--streaming&viewMode=story"
const list = ".message-list"
const arrow = ".scroll-to-bottom-button"
const distance = (page: Page) => page.locator(list).evaluate((el) => el.scrollHeight - el.clientHeight - el.scrollTop)

async function open(page: Page, options = "") {
  await page.goto(url + options)
  await expect(page.locator(list)).toBeVisible()
  await expect.poll(() => page.locator(list).evaluate((el) => el.scrollHeight - el.clientHeight)).toBeGreaterThan(100)
  await expect.poll(() => distance(page)).toBeLessThan(2)
  await expect(page.locator(arrow)).toHaveCount(0)
}

async function output(page: Page) {
  await page.getByRole("button", { name: "快速追加工具与正文" }).click()
  await expect(page.getByTestId("scroll-phase")).toHaveText("完成")
}

test("快速工具和正文输出持续跟随，无需点击回到底部", async ({ page }) => {
  await open(page)
  const before = await page.locator(list).evaluate((el) => el.scrollHeight)
  await output(page)
  await expect.poll(() => distance(page)).toBeLessThan(2)
  await expect(page.locator(arrow)).toHaveCount(0)
  expect(await page.locator(list).evaluate((el) => el.scrollHeight)).toBeGreaterThan(before + 500)
})

test("点击正文和向下滚轮后，快速输出仍保持跟随", async ({ page }) => {
  await open(page)
  await page.locator(list).click({ position: { x: 3, y: 10 } })
  await page.locator(list).hover()
  await page.mouse.wheel(0, 40)
  await output(page)
  await expect.poll(() => distance(page)).toBeLessThan(2)
  await expect(page.locator(arrow)).toHaveCount(0)
})

test("主动上滚保持历史位置，点击箭头后恢复后续输出", async ({ page }) => {
  await open(page)
  const bottom = await page.locator(list).evaluate((el) => el.scrollTop)
  await page.locator(list).hover()
  await page.mouse.wheel(0, -700)
  await expect.poll(() => page.locator(list).evaluate((el) => el.scrollTop)).toBeCloseTo(bottom - 700, 0)
  await expect(page.locator(arrow)).toBeVisible()
  const before = await page.locator(list).evaluate((el) => el.scrollTop)
  await output(page)
  await expect(page.locator(arrow)).toBeVisible()
  expect(Math.abs((await page.locator(list).evaluate((el) => el.scrollTop)) - before)).toBeLessThanOrEqual(2)
  await page.locator(arrow).click()
  await expect.poll(() => distance(page)).toBeLessThan(2)
  await output(page)
  await expect.poll(() => distance(page)).toBeLessThan(2)
  await expect(page.locator(arrow)).toHaveCount(0)
})

test("窄屏放大和视口变更后保持跟随", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 480 })
  await open(page, "&globals=vscodeTheme:light-modern")
  await page.evaluate(() => {
    document.body.style.zoom = "1.25"
  })
  await output(page)
  await expect.poll(() => distance(page)).toBeLessThan(2)
  await page.setViewportSize({ width: 420, height: 640 })
  await expect.poll(() => distance(page)).toBeLessThan(2)
  await expect(page.locator(arrow)).toHaveCount(0)
})

test("工具卡片折叠展开后继续跟随", async ({ page }) => {
  await open(page)
  const trigger = page.locator('[data-part-id="history-11"] button[aria-expanded]').first()
  await expect(trigger).toHaveAttribute("aria-expanded", "true")
  await trigger.click()
  await expect(trigger).toHaveAttribute("aria-expanded", "false")
  await expect.poll(() => distance(page)).toBeLessThan(2)
  await trigger.click()
  await expect(trigger).toHaveAttribute("aria-expanded", "true")
  await output(page)
  await expect.poll(() => distance(page)).toBeLessThan(2)
  await expect(page.locator(arrow)).toHaveCount(0)
})
