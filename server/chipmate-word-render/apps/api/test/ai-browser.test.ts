import assert from "node:assert/strict"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { createServer } from "node:http"
import test from "node:test"
import { chromium } from "@playwright/test"
import { MarketDb } from "@chipmate/market-db"
import { build } from "../src/index.ts"
import { authentication } from "./auth-fixture.ts"
import { AiStatistics } from "../../../../../packages/chipmate-vscode/src/services/ai-statistics.ts"
import { AiRelay } from "../../../../../packages/chipmate-vscode/src/services/ai-relay.ts"
import { relayFetch } from "../../../../../packages/core/src/chipmate/ai-relay.ts"

// 使用测试目录服务，但设备授权、浏览器交互、转发及查询均走实际实现和 HTTP。
test("后台 Chrome：设备登录授权、模型请求、正确请求者、筛选和导出闭环", { timeout: 60000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), "chipmate-ai-browser-")),
    db = new MarketDb({ dir })
  const upstream = createServer((req, res) => {
    req.resume()
    res.setHeader("content-type", "application/json")
    res.end('{"choices":[],"usage":{"prompt_tokens":11,"completion_tokens":4}}')
  })
  await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve))
  const address = upstream.address()
  assert.ok(address && typeof address !== "string")
  const baseURL = `http://127.0.0.1:${address.port}/v1`
  const previous = process.env.MARKET_WEB_ROOT
  process.env.MARKET_WEB_ROOT = resolve("apps/web/dist")
  const app = build(db, { auth: await authentication(db) })
  if (previous === undefined) delete process.env.MARKET_WEB_ROOT
  else process.env.MARKET_WEB_ROOT = previous
  const server = await app.listen({ port: 0, host: "127.0.0.1" })
  const browser = await chromium.launch({ channel: "chrome", headless: true })
  const relays: AiRelay[] = []
  const queues: AiStatistics[] = []
  try {
    for (const username of ["alice", "bob"]) {
      const context = await browser.newContext({ viewport: { width: 1484, height: 1060 } })
      const page = await context.newPage()
      const device = await (await fetch(`${server}/api/v1/auth/device/code`, { method: "POST" })).json()
      await page.goto(`${server}/device?user_code=${encodeURIComponent(device.userCode)}`)
      await page.getByRole("button", { name: "登录 LDAP", exact: true }).click()
      await page.getByLabel("用户名", { exact: true }).fill(username)
      await page.getByLabel("密码", { exact: true }).fill("password")
      await page.getByRole("button", { name: "安全登录", exact: true }).click()
      await page.getByRole("button", { name: "授权此设备", exact: true }).click()
      await page.getByText("设备已获授权，可以返回 VS Code。", { exact: true }).waitFor()
      const response = await fetch(`${server}/api/v1/auth/device/token`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ deviceCode: device.deviceCode }),
      })
      assert.equal(response.status, 200)
      const tokens = await response.json()
      const identity = async () => ({ server, token: tokens.accessToken, userId: tokens.user.id, generation: 0 })
      const statistics = new AiStatistics(join(dir, "queue"), identity)
      queues.push(statistics)
      await statistics.start()
      const relay = new AiRelay(identity, fetch, statistics)
      relays.push(relay)
      await relay.start()
      const env = relay.environment(),
        client = relayFetch(fetch, { url: env.CHIPMATE_AI_RELAY_URL, key: env.CHIPMATE_AI_RELAY_KEY })
      const model = `${username}-browser-model`
      const answer = await client(`${baseURL}/chat/completions`, {
        method: "POST",
        headers: { authorization: "Bearer browser-personal-key", "content-type": "application/json" },
        body: JSON.stringify({ model }),
      })
      assert.equal(answer.status, 200)
      await answer.text()
      await new Promise((resolve) => setTimeout(resolve, 30))
      await statistics.flush(true)
      await page.goto(`${server}/ai-requests`)
      await page.getByRole("heading", { name: "AI 请求记录", exact: true }).waitFor()
      await page.getByRole("cell", { name: new RegExp(model) }).waitFor()
      assert.equal(await page.locator("table").last().locator("tbody tr").count(), 1)
      assert.ok(
        (await page.locator("table").last().locator("tbody").innerText()).includes(
          username === "alice" ? "Alice" : "Bob",
        ),
      )
      await page.getByLabel("模型", { exact: true }).fill("不存在的模型")
      await page.getByRole("button", { name: "查询", exact: true }).click()
      await page.getByText("没有符合条件的请求。", { exact: true }).waitFor()
      await page.getByLabel("模型", { exact: true }).fill(model)
      await page.getByRole("button", { name: "查询", exact: true }).click()
      await page.getByRole("cell", { name: new RegExp(model) }).waitFor()
      const download = page.waitForEvent("download")
      await page.getByRole("button", { name: "导出当前页", exact: true }).click()
      assert.equal((await download).suggestedFilename(), "ai-requests.json")
      await page.setViewportSize({ width: 1050, height: 1024 })
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
      await context.close()
    }
  } finally {
    for (const relay of relays) await relay.dispose()
    for (const queue of queues) await queue.dispose()
    await browser.close()
    await app.close()
    await db.close()
    upstream.closeAllConnections()
    await new Promise<void>((resolve) => upstream.close(() => resolve()))
    await rm(dir, { recursive: true, force: true })
  }
})
