import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import test from "node:test"
import AxeBuilder from "@axe-core/playwright"
import { chromium } from "@playwright/test"
import { MarketDb } from "@chipmate/market-db"
import { build } from "../src/index.ts"
import { authentication, deviceTokens } from "./auth-fixture.ts"

test("后台 Chrome：分析页按真实服务端数据合并同日计数并隔离作者数据", { timeout: 60000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), "chipmate-analytics-browser-"))
  const db = new MarketDb({ dir: join(dir, "db") })
  const previous = process.env.MARKET_WEB_ROOT
  process.env.MARKET_WEB_ROOT = resolve("apps/web/dist")
  const app = build(db, { auth: await authentication(db) })
  if (previous === undefined) delete process.env.MARKET_WEB_ROOT
  else process.env.MARKET_WEB_ROOT = previous
  const browser = await chromium.launch({ channel: "chrome", headless: true })
  try {
    const alice = await deviceTokens(app, "alice")
    const source = join(dir, "fixture")
    await mkdir(join(source, "ui-test-skill"), { recursive: true })
    await writeFile(join(source, "ui-test-skill", "SKILL.md"), "---\nname: ui-test-skill\ndescription: 根据证据检查实现。\n---\n\n# 测试技能\n\n根据源码与测试检查实现。\n")
    const archive = join(dir, "fixture.tar.gz")
    execFileSync("tar", ["-czf", archive, "-C", source, "ui-test-skill"], { env: { ...process.env, COPYFILE_DISABLE: "1" } })
    const publication = await app.inject({
      method: "POST", url: "/api/v1/publications",
      headers: { authorization: `Bearer ${alice.accessToken}`, "content-type": "application/gzip", "idempotency-key": "analytics-browser-skill-01" },
      payload: await readFile(archive),
    })
    assert.equal(publication.statusCode, 200, publication.body)
    assert.equal(publication.json().status, "PUBLISHED")
    const skillId = publication.json().skillId as string
    assert.equal(skillId, "ui-test-skill")
    await db.events([
      { id: "analytics-browser-01", name: "skill_open", surface: "web", userId: alice.user.id, clientId: "analytics-client-01", skillId, occurredAt: "2026-11-08T01:00:00.000Z", context: {} },
      { id: "analytics-browser-02", name: "skill_open", surface: "web", userId: alice.user.id, clientId: "analytics-client-01", skillId: "another-skill", occurredAt: "2026-11-08T02:00:00.000Z", context: {} },
      { id: "analytics-browser-03", name: "skill_open", surface: "web", userId: alice.user.id, clientId: "analytics-client-01", skillId, occurredAt: "2026-11-09T01:00:00.000Z", context: {} },
      { id: "analytics-browser-04", name: "skill_install", surface: "web", userId: alice.user.id, clientId: "analytics-client-01", skillId, occurredAt: "2026-11-09T02:00:00.000Z", context: {} },
    ])
    const server = await app.listen({ port: 0, host: "127.0.0.1" })
    const context = await browser.newContext({ viewport: { width: 1484, height: 1060 } })
    // 独立事件流断线时，身份切换仍须清空作者缓存，不能依赖迟到的统计刷新事件。
    await context.route("**/api/v1/market/stream**", (route) => route.abort())
    const page = await context.newPage()
    await page.goto(`${server}/analytics`)
    await page.getByRole("button", { name: "登录后查看", exact: true }).click()
    await page.getByLabel("用户名", { exact: true }).fill("alice")
    await page.getByLabel("密码", { exact: true }).fill("password")
    await page.getByRole("button", { name: "安全登录", exact: true }).click()
    const global = page.locator('section[aria-labelledby="market-overview-title"]')
    const views = global.locator(".data-metric").filter({ hasText: "技能详情浏览" })
    await views.getByText("3", { exact: true }).waitFor()
    assert.equal(await views.getByText("2 个统计日", { exact: true }).count(), 1)
    await page.getByLabel("指标", { exact: true }).selectOption("skill_open")
    const days = page.locator('ol[aria-label="技能详情浏览每日事件数"]')
    assert.deepEqual(await days.locator("li").allTextContents(), ["2026-11-08：2 次", "2026-11-09：1 次"])
    const author = page.locator(".author-skill").filter({ hasText: skillId })
    await author.getByText("2", { exact: true }).waitFor()
    assert.ok((await author.innerText()).includes("技能详情浏览"))
    await page.getByLabel("指标", { exact: true }).selectOption("skill_install")
    assert.deepEqual(await page.locator('ol[aria-label="技能安装每日事件数"] li').allTextContents(), ["2026-11-09：1 次"])
    for (const width of [1484, 1440, 1050]) {
      await page.setViewportSize({ width, height: 1024 })
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true)
    }
    const accessibility = await new AxeBuilder({ page }).include(".data-page").withTags(["wcag2a", "wcag2aa", "wcag21aa"]).analyze()
    assert.deepEqual(accessibility.violations.map((item) => item.id), [])
    await page.getByRole("button", { name: "主题：跟随系统", exact: true }).click()
    const darkAccessibility = await new AxeBuilder({ page }).include(".data-page").withTags(["wcag2a", "wcag2aa", "wcag21aa"]).analyze()
    assert.deepEqual(darkAccessibility.violations.map((item) => item.id), [])
    const login = await context.newPage()
    await login.goto(`${server}/login?return=/analytics`)
    await login.getByLabel("用户名", { exact: true }).fill("bob")
    await login.getByLabel("密码", { exact: true }).fill("password")
    await login.getByRole("button", { name: "安全登录", exact: true }).click()
    await page.getByText("发布 Skill 后会显示作者漏斗。", { exact: true }).waitFor()
    assert.equal(await page.locator(".author-skill").count(), 0, "跨标签页切换账号必须清除上一账号的作者数据")
    await login.close()
    await page.route("**/api/v1/analytics/overview", (route) => route.fulfill({ status: 503, contentType: "application/json", body: JSON.stringify({ message: "模拟聚合接口不可用" }) }))
    await page.reload()
    await page.getByRole("alert").filter({ hasText: "模拟聚合接口不可用" }).waitFor()
    assert.equal(await page.getByText("暂无聚合事件。", { exact: true }).count(), 0)
    await page.unroute("**/api/v1/analytics/overview")
    await page.route("**/api/v1/me/publications", (route) => route.fulfill({ status: 503, contentType: "application/json", body: JSON.stringify({ message: "模拟发布记录不可用" }) }))
    await page.reload()
    await page.getByRole("alert").filter({ hasText: "模拟发布记录不可用" }).waitFor()
    assert.equal(await page.getByText("发布 Skill 后会显示作者漏斗。", { exact: true }).count(), 0)
    await context.close()

    const other = await browser.newContext({ viewport: { width: 1484, height: 1060 } })
    const bob = await other.newPage()
    await bob.goto(`${server}/analytics`)
    await bob.getByRole("button", { name: "登录后查看", exact: true }).click()
    await bob.getByLabel("用户名", { exact: true }).fill("bob")
    await bob.getByLabel("密码", { exact: true }).fill("password")
    await bob.getByRole("button", { name: "安全登录", exact: true }).click()
    await bob.getByText("发布 Skill 后会显示作者漏斗。", { exact: true }).waitFor()
    assert.equal(await bob.locator(".author-skill").count(), 0)
    await other.close()
  } finally {
    await browser.close()
    await app.close()
    await db.close()
    await rm(dir, { recursive: true, force: true })
  }
})
