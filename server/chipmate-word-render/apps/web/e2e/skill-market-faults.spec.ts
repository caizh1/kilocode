import { expect, test, type Page } from "@playwright/test"
import { readFile } from "node:fs/promises"
import { assertContents, skill, source, zip, type SourceFile } from "../../../test-support/fixtures.ts"

test.beforeEach(async ({ page, browser }, info) => {
  info.annotations.push({ type: "browser-version", description: browser.version() })
  page.on("pageerror", (error) => { throw error })
})

async function login(page: Page, name: string) {
  await page.goto("/login?return=%2Fpublish")
  await page.getByLabel("用户名", { exact: true }).fill(name)
  await page.getByLabel("密码", { exact: true }).fill("password")
  await page.getByRole("button", { name: "安全登录", exact: true }).click()
  await expect(page.getByRole("button", { name: name[0]!.toUpperCase() + name.slice(1), exact: true })).toBeVisible()
}

async function publish(page: Page, files: SourceFile[]) {
  await page.goto("/publish")
  await page.getByLabel("Skill 归档", { exact: true }).setInputFiles({ name: "journey.zip", mimeType: "application/zip", buffer: await zip(files) })
  await page.getByRole("button", { name: "校验并发布", exact: true }).click()
}

async function download(page: Page, files: SourceFile[], id: string, revision: number) {
  await page.goto(`/skills/${id}`)
  await page.getByLabel("选择版本").selectOption(String(revision))
  const event = page.waitForEvent("download")
  await page.getByRole("button", { name: "下载归档", exact: true }).click()
  const result = await event
  expect(await result.failure()).toBeNull()
  assertContents(await readFile((await result.path())!), files, id)
}

test("S07,M02,M03 web-two-author-journey", async ({ page, browser }) => {
  const id = "web-two-author"
  const original = skill(id, [source("example/original.txt")])
  const changed = skill(id, [source("example/changed.txt")])
  await login(page, "journeya")
  await publish(page, original)
  await expect(page.locator(".publication-success")).toBeVisible()
  const guest = await browser.newContext()
  try {
    const other = await guest.newPage()
    await login(other, "journeyb")
    await download(other, original, id, 1)
    await publish(other, changed)
    await expect(other.getByRole("alert")).toContainText("作者")
    const csrf = await other.evaluate(() => sessionStorage.getItem("chipmate-market-csrf"))
    const refused = await other.request.post(`/api/v1/skills/${id}/unpublish`, { headers: { "x-csrf-token": csrf!, origin: new URL(other.url()).origin } })
    expect(refused.status()).toBe(403)
    await publish(page, changed)
    await expect(page.locator(".publication-success")).toBeVisible()
    await download(other, original, id, 1)
    await download(other, changed, id, 2)
  } finally { await guest.close() }
})

test("S06,K03 web-uncertain-result-history", async ({ page }) => {
  const id = "web-history-reconcile"
  const files = skill(id)
  await login(page, "reconcile")
  await page.route("**/api/v1/publications", async (route) => { await route.fetch(); await route.abort("connectionreset") })
  await publish(page, files)
  await expect(page.getByRole("alert")).toContainText("连接中断")
  await page.unroute("**/api/v1/publications")
  await page.goto("/me")
  await expect(page.locator(".publication-row").filter({ hasText: id })).toHaveCount(1)
  await publish(page, files)
  await expect(page.locator(".publication-success, .publication-duplicate")).toBeVisible()
  expect((await (await page.request.get(`/api/v1/skills/${id}/releases`)).json()).length).toBe(1)
  await download(page, files, id, 1)
})

test("L12,A15 web-account-switch-inflight", async ({ page, context }) => {
  await login(page, "switchalice")
  let release!: () => void
  const barrier = new Promise<void>((resolve) => { release = resolve })
  let committed = false
  await page.route("**/api/v1/publications", async (route) => {
    const response = await route.fetch()
    expect((await response.json()).status).toBe("PUBLISHED")
    committed = true
    await barrier
    if (!route.request().failure()) await route.fulfill({ response })
  })
  try {
    await page.getByLabel("Skill 归档", { exact: true }).setInputFiles({ name: "switch.zip", mimeType: "application/zip", buffer: await zip(skill("web-switch-owner")) })
    await page.getByRole("button", { name: "校验并发布", exact: true }).click()
    await expect.poll(() => committed).toBe(true)
    const other = await context.newPage()
    await login(other, "switchbob")
    await expect(page.getByRole("button", { name: "Switchbob", exact: true })).toBeVisible()
    release()
    await expect(page.getByRole("button", { name: "校验并发布", exact: true })).toBeDisabled()
    await expect(page.locator(".publication-success, .publication-duplicate")).toHaveCount(0)
    expect(await (await page.request.get("/api/v1/me/publications")).json()).toEqual([])
  } finally { release() }
})

test("A15,N10 web-stale-session-restore", async ({ page, context }) => {
  await login(page, "restorealice")
  let release!: () => void
  const barrier = new Promise<void>((resolve) => { release = resolve })
  let pending = false
  let delivered = false
  await page.route("**/api/v1/auth/me", async (route) => {
    const response = await route.fetch()
    pending = true
    await barrier
    await route.fulfill({ response })
    delivered = true
  })
  try {
    await page.reload()
    await expect.poll(() => pending).toBe(true)
    const other = await context.newPage()
    await login(other, "restorebob")
    await expect(page.getByRole("button", { name: "Restorebob", exact: true })).toBeVisible()
    release()
    await expect.poll(() => delivered).toBe(true)
    await expect(page.getByRole("button", { name: "Restorebob", exact: true })).toBeVisible()
    await expect(page.getByRole("button", { name: "Restorealice", exact: true })).toHaveCount(0)
  } finally { release() }
})

test("N12 web-sse-reconnect", async ({ page }) => {
  await login(page, "streamauthor")
  const id = "web-sse-recovery"
  await page.getByLabel("Skill 归档", { exact: true }).setInputFiles({ name: "stream.zip", mimeType: "application/zip", buffer: await zip(skill(id, [source("example/old.txt")])) })
  await page.getByRole("button", { name: "校验并发布", exact: true }).click()
  await expect(page.locator(".publication-success")).toBeVisible()
  await page.goto(`/skills/${id}`)
  await expect(page.getByRole("button", { name: /example\/old.txt/ })).toBeVisible()
  const csrf = await page.evaluate(() => sessionStorage.getItem("chipmate-market-csrf"))
  expect((await page.request.post("/api/__test__/streams/pause")).status()).toBe(200)
  try {
    const response = await page.request.post("/api/v1/publications", {
      headers: { "content-type": "application/zip", "x-csrf-token": csrf!, origin: new URL(page.url()).origin, "idempotency-key": "stream-recovery-0002" },
      data: await zip(skill(id, [source("example/new.txt")])),
    })
    expect((await response.json()).release.revision).toBe(2)
    await expect(page.getByRole("button", { name: /example\/new.txt/ })).toHaveCount(0)
  } finally { expect((await page.request.post("/api/__test__/streams/resume")).status()).toBe(200) }
  await expect(page.getByRole("button", { name: /example\/new.txt/ })).toBeVisible({ timeout: 15_000 })
  await expect(page.getByRole("button", { name: /example\/old.txt/ })).toHaveCount(0)
})
