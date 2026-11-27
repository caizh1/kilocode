import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import test from "node:test"
import AxeBuilder from "@axe-core/playwright"
import { chromium } from "@playwright/test"
import { MarketDb } from "@chipmate/market-db"
import { build } from "../src/index.ts"
import { authentication, deviceTokens } from "./auth-fixture.ts"

test("后台 Chrome：请求记录的分组、分页、筛选及导出使用真实统计服务", { timeout: 60000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), "chipmate-ai-interface-"))
  const db = new MarketDb({ dir })
  const previous = process.env.MARKET_WEB_ROOT
  process.env.MARKET_WEB_ROOT = resolve("apps/web/dist")
  const app = build(db, { auth: await authentication(db) })
  if (previous === undefined) delete process.env.MARKET_WEB_ROOT
  else process.env.MARKET_WEB_ROOT = previous
  const browser = await chromium.launch({ channel: "chrome", headless: true })
  try {
    const alice = await deviceTokens(app, "alice")
    const now = Date.now()
    const records = Array.from({ length: 51 }, (_, index) => ({
      id: randomUUID(), feature: "chat", model: index % 2 ? "beta" : "alpha",
      startedAt: now - index * 1000, finishedAt: now - index * 1000 + 10, durationMs: 10,
      outcome: index === 0 ? "unknown" : "success", ...(index === 0 ? { unknownReason: "observer_limit" } : { inputTokens: 10, outputTokens: 2 }),
      operationId: `operation-${index}`,
    }))
    const batch = await app.inject({
      method: "POST", url: "/api/v1/ai/requests/batch",
      headers: { authorization: `Bearer ${alice.accessToken}`, "content-type": "application/json" },
      payload: { schemaVersion: 1, installationId: randomUUID(), expectedUserId: alice.user.id, records },
    })
    assert.equal(batch.statusCode, 200, batch.body)
    assert.equal(batch.json().accepted.length, 51)
    const server = await app.listen({ port: 0, host: "127.0.0.1" })
    const context = await browser.newContext({ viewport: { width: 1484, height: 1060 } })
    const page = await context.newPage()
    await page.goto(`${server}/ai-requests`)
    await page.getByRole("button", { name: "LDAP 登录", exact: true }).click()
    await page.getByLabel("用户名", { exact: true }).fill("alice")
    await page.getByLabel("密码", { exact: true }).fill("password")
    await page.getByRole("button", { name: "安全登录", exact: true }).click()
    await page.getByText("共 51 笔 · 第 1 页", { exact: true }).waitFor()
    const table = page.getByRole("table", { name: "请求记录" })
    assert.equal(await page.getByRole("button", { name: "上一页", exact: true }).isDisabled(), true)
    assert.equal(await table.locator("tbody tr").count(), 50)
    assert.ok((await table.locator("tbody tr").first().innerText()).includes("未知 / 未知"))
    assert.ok((await table.locator("tbody tr").first().innerText()).includes("超出用量解析上限"))
    await table.locator("tbody tr").first().getByText("请求关联", { exact: true }).click()
    await table.locator("tbody tr").first().getByText("操作：operation-0", { exact: true }).waitFor()
    await page.getByRole("button", { name: "下一页", exact: true }).click()
    await page.getByText("共 51 笔 · 第 2 页", { exact: true }).waitFor()
    assert.equal(await table.locator("tbody tr").count(), 1)
    await page.getByLabel("模型", { exact: true }).fill("beta")
    await page.getByRole("button", { name: "查询", exact: true }).click()
    await page.getByText("共 25 笔 · 第 1 页", { exact: true }).waitFor()
    assert.equal(await table.locator("tbody tr").count(), 25)
    const disclosure = page.locator(".ai-groups > summary")
    await disclosure.focus()
    await disclosure.press("Enter")
    await page.getByLabel("统计分组", { exact: true }).selectOption("model")
    const groups = page.getByRole("table", { name: "分组统计" })
    await groups.getByRole("cell", { name: "beta", exact: true }).waitFor()
    assert.equal(await groups.locator("tbody tr").count(), 1)
    await page.getByRole("button", { name: "刷新", exact: true }).click()
    await page.getByText("共 25 笔 · 第 1 页", { exact: true }).waitFor()
    const download = page.waitForEvent("download")
    await page.getByRole("button", { name: "导出当前页", exact: true }).click()
    const file = await download
    assert.equal(file.suggestedFilename(), "ai-requests.json")
    const path = await file.path()
    assert.ok(path)
    const exported = JSON.parse(await readFile(path, "utf8")) as { total: number; items: Array<{ model: string }> }
    assert.equal(exported.total, 25)
    assert.equal(exported.items.length, 25)
    assert.ok(exported.items.every((row) => row.model === "beta"))
    for (const width of [1484, 1440, 1251, 1050]) {
      await page.setViewportSize({ width, height: 1024 })
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true)
      assert.equal(await page.locator(".ai-filter-form").evaluate((form) => {
        const controls = [...form.querySelectorAll("input, select, button")].map((element) => element.getBoundingClientRect())
        return controls.every((box, index) => box.width > 0 && controls.slice(index + 1).every((other) =>
          Math.min(box.right, other.right) <= Math.max(box.left, other.left) ||
          Math.min(box.bottom, other.bottom) <= Math.max(box.top, other.top)))
      }), true)
      assert.equal(await page.locator(".ai-search").evaluate((button) => button.scrollWidth <= button.clientWidth), true)
    }
    const accessibility = await new AxeBuilder({ page }).include(".data-page").withTags(["wcag2a", "wcag2aa", "wcag21aa"]).analyze()
    assert.deepEqual(accessibility.violations.map((item) => item.id), [])
    await page.getByRole("button", { name: "主题：跟随系统", exact: true }).click()
    const darkAccessibility = await new AxeBuilder({ page }).include(".data-page").withTags(["wcag2a", "wcag2aa", "wcag21aa"]).analyze()
    assert.deepEqual(darkAccessibility.violations.map((item) => item.id), [])
    await context.close()
  } finally {
    await browser.close()
    await app.close()
    await db.close()
    await rm(dir, { recursive: true, force: true })
  }
})
