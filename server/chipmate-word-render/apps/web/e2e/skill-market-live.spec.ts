import { expect, test, type Page, type TestInfo } from "@playwright/test"
import AxeBuilder from "@axe-core/playwright"
import { mkdir, readFile, writeFile } from "node:fs/promises"
import { dirname, join } from "node:path"
import { assertContents, canonicalExpected, contentCases, fixtureId, hash, skill, source, tar, zip, type SourceFile } from "../../../test-support/fixtures.ts"

test.beforeEach(async ({ page, browser }, info) => {
  info.annotations.push({ type: "browser-version", description: browser.version() })
  page.on("pageerror", (error) => { throw error })
})

async function login(page: Page, name = "alice") {
  await page.goto("/login?return=%2Fpublish")
  await page.getByLabel("用户名", { exact: true }).fill(name)
  await page.getByLabel("密码", { exact: true }).fill("password")
  await page.getByRole("button", { name: "安全登录", exact: true }).click()
  await expect(page.getByRole("button", { name: name.charAt(0).toUpperCase() + name.slice(1), exact: true })).toBeVisible()
}

function renamed(files: SourceFile[], id: string) {
  return files.map((file) => ["skill.md", "skill.json"].includes(file.path.toLowerCase()) ? source(file.path, file.data.toString().replaceAll(fixtureId, id)) : file)
}

async function publish(page: Page, files: SourceFile[], info: TestInfo, kind: "文件夹" | "ZIP" | "TAR.GZ" = "ZIP", stem = "source") {
  if (new URL(page.url()).pathname !== "/publish") await page.goto("/publish")
  if (kind === "文件夹") {
    const root = info.outputPath(stem)
    for (const file of files) {
      const path = join(root, file.path)
      await mkdir(dirname(path), { recursive: true })
      await writeFile(path, file.data)
    }
    await page.getByLabel("Skill 文件夹", { exact: true }).setInputFiles(root)
  } else {
    const buffer = kind === "ZIP" ? await zip(files) : tar(files)
    await page.getByLabel("Skill 归档", { exact: true }).setInputFiles({ name: kind === "ZIP" ? "source.zip" : "source.tar.gz", mimeType: kind === "ZIP" ? "application/zip" : "application/gzip", buffer })
  }
  const response = page.waitForResponse((item) => item.url().endsWith("/api/v1/publications") && item.request().method() === "POST")
  await page.getByRole("button", { name: "校验并发布", exact: true }).click()
  const result = await response
  expect(result.status()).toBe(200)
  const run = await result.json()
  expect(run.report.valid, JSON.stringify(run.report)).toBe(true)
  await expect(page.locator(".publication-success, .publication-duplicate")).toBeVisible()
  return run
}

async function download(page: Page, id: string, risk = false) {
  await page.goto(`/skills/${id}`)
  await expect(page.getByRole("heading", { name: id, exact: true })).toBeVisible()
  const event = page.waitForEvent("download")
  await page.getByRole("button", { name: "下载归档", exact: true }).click()
  if (risk) {
    await page.getByRole("checkbox").check()
    await page.getByRole("button", { name: "继续下载", exact: true }).click()
  }
  const result = await event
  expect(await result.failure()).toBeNull()
  return { bytes: await readFile((await result.path())!), filename: result.suggestedFilename() }
}

for (const [index, sample] of contentCases().filter((item) => item.valid).entries()) {
  for (const kind of ["文件夹", "ZIP", "TAR.GZ"] as const) {
    if (kind === "文件夹" && sample.files.some((file) => /[^\x20-\x7e]/.test(file.path))) continue
    test(`${sample.ids.join(",")},${kind === "文件夹" ? "B01" : kind === "ZIP" ? "B03" : "B02"},J10,J11,J13 web-fixture-${index}-${kind === "文件夹" ? "folder" : kind === "ZIP" ? "zip" : "tar"}`, async ({ page }, info) => {
      const id = `web-${index}-${kind === "文件夹" ? "folder" : kind === "ZIP" ? "zip" : "tar"}`
      const files = renamed(sample.files, id)
      const expected = canonicalExpected(files).map((file) => file.path === "skill.json" ? source(file.path, file.data.toString().replaceAll(fixtureId, id)) : file)
      const before = files.map((file) => hash(file.data))
      await login(page)
      const run = await publish(page, files, info, kind)
      const result = await download(page, id, run.report.risk.level === "medium")
      expect(result.filename).toBe(`${id}-r1.tar.gz`)
      expect(hash(result.bytes)).toBe(run.release.sha256)
      assertContents(result.bytes, expected, id)
      expect(files.map((file) => hash(file.data))).toEqual(before)
      await page.goto("/publish")
      await page.getByLabel("Skill 归档", { exact: true }).setInputFiles({ name: "roundtrip.tar.gz", mimeType: "application/gzip", buffer: result.bytes })
      const response = page.waitForResponse((item) => item.url().endsWith("/api/v1/publications") && item.request().method() === "POST")
      await page.getByRole("button", { name: "校验并发布", exact: true }).click()
      const repeated = await (await response).json()
      expect(repeated.release.revision).toBe(1)
      expect((await (await page.request.get(`/api/v1/skills/${id}/releases`)).json()).length).toBe(1)
      if (kind === "文件夹") for (const file of files) expect(hash(await readFile(join(info.outputPath("source"), file.path)))).toBe(hash(file.data))
    })
  }
}

test("S01,S02,S03,S04,S05,S07,A01,A02,A03,A15,B04,B05,B06,B10,B11,B13,B14,J01,J03,J04,J05,J06,N07,N08 web-lifecycle", async ({ page, browser }, info) => {
  const id = "web-full-journey"
  await login(page)
  const one = skill(id, [source("example/guide.custom"), source("example/old.txt")], "1.0.0")
  await publish(page, one, info, "文件夹")
  expect((await publish(page, one, info, "ZIP")).release.revision).toBe(1)
  expect((await publish(page, one, info, "TAR.GZ")).release.revision).toBe(1)
  await page.reload()
  await expect(page.getByRole("button", { name: "Alice", exact: true })).toBeVisible()
  await page.getByRole("button", { name: "技能市场", exact: true }).click()
  await page.getByLabel("搜索技能", { exact: true }).fill(id)
  await page.getByRole("button", { name: "搜索", exact: true }).click()
  await expect(page.locator(".skill-card").filter({ hasText: id })).toHaveCount(1)
  assertContents((await download(page, id)).bytes, one, id)
  await page.getByRole("button", { name: "收藏", exact: true }).click()
  await expect(page.getByRole("button", { name: "已收藏", exact: true })).toBeVisible()
  await page.getByRole("button", { name: "已收藏", exact: true }).click()
  const two = skill(id, [source("example/guide.custom", "更新后的资源"), source("example/new.txt")], "1.1.0")
  await publish(page, two, info, "TAR.GZ", "second")
  await page.goto(`/skills/${id}`)
  await page.getByLabel("选择版本").selectOption("1")
  await expect(page.getByRole("button", { name: /example\/old.txt/ })).toBeVisible()
  await expect(page.getByRole("button", { name: /example\/new.txt/ })).toHaveCount(0)
  await page.getByLabel("选择版本").selectOption("2")
  await expect(page.getByRole("button", { name: /example\/new.txt/ })).toBeVisible()
  assertContents((await download(page, id)).bytes, two, id)
  await page.goto("/me")
  const row = page.locator(".publication-row").filter({ has: page.getByRole("button", { name: "下架", exact: true }) }).filter({ hasText: id })
  await row.getByRole("button", { name: "下架", exact: true }).click()
  await page.getByRole("group", { name: `确认下架 ${id}` }).getByRole("button", { name: "取消", exact: true }).click()
  expect((await page.request.get(`/api/v1/skills/${id}`)).status()).toBe(200)
  await row.getByRole("button", { name: "下架", exact: true }).click()
  await page.getByRole("group", { name: `确认下架 ${id}` }).getByRole("button", { name: "确认下架", exact: true }).click()
  await expect(page.getByText(`${id} 已下架；历史版本和审计记录仍然保留。`, { exact: true })).toBeVisible()
  expect((await page.request.get(`/api/v1/skills/${id}`)).status()).toBe(404)
  expect((await page.request.get(`/api/v1/skills/${id}/releases/1/archive`)).status()).toBe(200)
  const restored = await publish(page, two, info)
  expect(restored.release.revision).toBe(2)
  const guest = await browser.newContext()
  const guestPage = await guest.newPage()
  assertContents((await download(guestPage, id)).bytes, two, id)
  await guest.close()
  await page.goto("/publish")
  await page.getByLabel("Skill 归档", { exact: true }).setInputFiles({ name: "invalid.zip", mimeType: "application/zip", buffer: Buffer.from("损坏输入") })
  await page.getByRole("button", { name: "校验并发布", exact: true }).click()
  await expect(page.getByRole("alert")).toContainText("归档")
  assertContents((await download(page, id)).bytes, two, id)
  await page.goto("/me")
  await page.getByRole("button", { name: "退出登录", exact: true }).click()
  await login(page, "bob")
  expect((await page.request.get("/api/v1/me/publications")).status()).toBe(200)
  await expect(page.getByText(id, { exact: true })).toHaveCount(0)
})

test("I01,I02,I03,I10,I11,I12,I13,I14,K04,K05,K06 web-selection-recovery", async ({ page }, info) => {
  await login(page)
  await page.goto("/publish")
  const input = page.getByLabel("Skill 归档", { exact: true })
  const buffer = await zip(skill("web-actions"))
  const payload = { name: "source.zip", mimeType: "application/zip", buffer }
  await input.setInputFiles(payload)
  await input.setInputFiles(payload)
  await input.setInputFiles([])
  await expect(page.getByRole("button", { name: "校验并发布", exact: true })).toBeEnabled()
  await input.setInputFiles({ name: "bad.txt", mimeType: "text/plain", buffer: Buffer.from("错误选择") })
  await expect(page.getByRole("button", { name: "校验并发布", exact: true })).toBeDisabled()
  for (const response of [
    { status: 502, contentType: "application/json", body: '{"message":"网关故障"}' },
    { status: 502, contentType: "text/html", body: "<html>网关故障</html>" },
    ...["{损坏", '{"id":"bad","status":"toString"}', '{"id":"bad","status":"PUBLISHED","report":{"valid":true}}', '{"id":"bad","status":"PUBLISHED","report":{"valid":false},"release":{"revision":1,"sha256":"wrong"}}'].map((body) => ({ status: 200, contentType: "application/json", body })),
  ]) {
    await input.setInputFiles(payload)
    let calls = 0
    await page.route("**/api/v1/publications", async (route) => {
      calls++
      await expect(page.getByLabel("Skill 归档", { exact: true })).toBeDisabled()
      await route.fulfill(response)
    })
    await page.getByRole("button", { name: "校验并发布", exact: true }).evaluate((node: HTMLButtonElement) => { node.click(); node.click() })
    await expect(page.getByRole("alert")).toBeVisible()
    await expect(page.getByRole("button", { name: "校验并发布", exact: true })).toBeEnabled()
    expect(calls).toBe(1)
    await page.unroute("**/api/v1/publications")
  }
  await publish(page, skill("web-actions"), info)
})

test("J07,J08,J09,N13,N14,N15 web-storage-risk", async ({ page }, info) => {
  await page.addInitScript(() => {
    for (const kind of ["localStorage", "sessionStorage"]) Object.defineProperty(window, kind, { configurable: true, get() { throw new DOMException("测试存储不可用", "SecurityError") } })
  })
  await login(page)
  const id = "web-storage-risk"
  await publish(page, skill(id, [source("scripts/tool.sh", 'printf "样本"\n')]), info)
  await page.getByRole("button", { name: "发布技能", exact: true }).click()
  await page.goto(`/skills/${id}`)
  await page.getByRole("button", { name: "下载归档", exact: true }).click()
  await expect(page.getByRole("button", { name: "继续下载", exact: true })).toBeDisabled()
  await page.getByRole("button", { name: "取消", exact: true }).click()
  await page.getByRole("button", { name: "下载归档", exact: true }).click()
  await page.getByRole("checkbox").check()
  const event = page.waitForEvent("download")
  await page.getByRole("button", { name: "继续下载", exact: true }).click()
  const downloaded = await event
  assertContents(await readFile((await downloaded.path())!), skill(id, [source("scripts/tool.sh", 'printf "样本"\n')]), id)
  for (const width of [1484, 1440, 1050]) {
    await page.setViewportSize({ width, height: 1060 })
    await page.evaluate(() => { document.documentElement.style.zoom = "1.25" })
    await page.keyboard.press("Tab")
    expect(await page.locator("html").evaluate((node) => node.scrollWidth <= node.clientWidth)).toBe(true)
  }
})

test("N13 web-keyboard-journey", async ({ page }, info) => {
  const id = "web-keyboard"
  const files = skill(id)
  await page.goto("/login?return=%2Fpublish")
  await page.getByLabel("用户名", { exact: true }).focus()
  await page.keyboard.type("alice")
  await page.keyboard.press("Tab")
  await page.keyboard.type("password")
  await page.keyboard.press("Enter")
  await expect(page.getByRole("button", { name: "Alice", exact: true })).toBeVisible()
  await page.getByRole("button", { name: "选择 Skill 压缩包", exact: true }).focus()
  await expect(page.getByRole("button", { name: "选择 Skill 压缩包", exact: true })).toHaveCSS("color", "rgb(255, 255, 255)")
  const chooser = page.waitForEvent("filechooser")
  await page.keyboard.press("Enter")
  await (await chooser).setFiles({ name: "keyboard.zip", mimeType: "application/zip", buffer: await zip(files) })
  await page.screenshot({ path: info.outputPath("keyboard-selection.png") })
  expect((await new AxeBuilder({ page }).include(".publish-page").analyze()).violations).toEqual([])
  await page.getByRole("button", { name: "校验并发布", exact: true }).focus()
  await page.keyboard.press("Enter")
  await expect(page.locator(".publication-success")).toBeVisible()
  await page.getByRole("button", { name: "技能市场", exact: true }).focus()
  await page.keyboard.press("Enter")
  await page.getByLabel("搜索技能", { exact: true }).focus()
  await page.keyboard.type(id)
  await page.getByRole("button", { name: "搜索", exact: true }).focus()
  await page.keyboard.press("Enter")
  const card = page.locator(".skill-card").filter({ hasText: id })
  await expect(card).toHaveCount(1)
  await card.focus()
  await page.keyboard.press("Enter")
  await expect(page.getByRole("heading", { name: id, exact: true })).toBeVisible()
  await page.getByRole("button", { name: "下载归档", exact: true }).focus()
  await page.screenshot({ path: info.outputPath("keyboard-detail.png") })
  const event = page.waitForEvent("download")
  await page.keyboard.press("Enter")
  const result = await event
  expect(await result.failure()).toBeNull()
  assertContents(await readFile((await result.path())!), files, id)
})

test("I15,K01,K03,S06 web-network-recovery", async ({ page, context }, info) => {
  await login(page)
  await page.goto("/publish")
  const buffer = await zip(skill("web-recovery"))
  await page.getByLabel("Skill 归档", { exact: true }).setInputFiles({ name: "source.zip", mimeType: "application/zip", buffer })
  await context.setOffline(true)
  await page.getByRole("button", { name: "校验并发布", exact: true }).click()
  await expect(page.getByRole("alert")).toContainText("连接中断")
  await context.setOffline(false)
  await page.route("**/api/v1/publications", async (route) => { await route.fetch(); await route.abort("connectionreset") })
  await page.getByRole("button", { name: "校验并发布", exact: true }).click()
  await expect(page.getByRole("alert")).toContainText("连接中断")
  await page.unroute("**/api/v1/publications")
  await page.reload()
  await page.getByLabel("Skill 归档", { exact: true }).setInputFiles({ name: "source.zip", mimeType: "application/zip", buffer })
  await page.getByRole("button", { name: "校验并发布", exact: true }).click()
  await expect(page.locator(".publication-success")).toBeVisible()
  expect((await (await page.request.get("/api/v1/skills/web-recovery/releases")).json()).length).toBe(1)
  assertContents((await download(page, "web-recovery")).bytes, skill("web-recovery"), "web-recovery")
  await mkdir(info.outputPath("evidence"), { recursive: true })
})

for (const [index, sample] of contentCases().filter((item) => !item.valid).entries()) test(`${sample.ids.join(",")} web-rejection-${index}`, async ({ page }) => {
  await login(page)
  const buffer = await zip(sample.files)
  await page.getByLabel("Skill 归档", { exact: true }).setInputFiles({ name: "invalid.zip", mimeType: "application/zip", buffer })
  const response = page.waitForResponse((item) => item.url().endsWith("/api/v1/publications") && item.request().method() === "POST")
  await page.getByRole("button", { name: "校验并发布", exact: true }).click()
  const result = await response
  if (result.status() === 200) expect((await result.json()).report.valid).toBe(false)
  else expect(result.status()).toBe(400)
  await expect(page.locator(".publication-success")).toHaveCount(0)
  await expect(page.locator(".inline-error, .validation-report")).toBeVisible()
})

for (const kind of ["ZIP", "TAR.GZ"] as const) test(`${kind === "ZIP" ? "I05" : "I06"} web-drop-${kind === "ZIP" ? "zip" : "tar"}`, async ({ page }) => {
  await login(page)
  const id = kind === "ZIP" ? "web-drop-zip" : "web-drop-tar"
  const files = skill(id)
  const buffer = kind === "ZIP" ? await zip(files) : tar(files)
  const data = await page.evaluateHandle(({ bytes, name }) => {
    const transfer = new DataTransfer()
    transfer.items.add(new File([Uint8Array.from(bytes)], name))
    return transfer
  }, { bytes: [...buffer], name: kind === "ZIP" ? "source.zip" : "source.tar.gz" })
  await page.locator(".publish-form").dispatchEvent("drop", { dataTransfer: data })
  const response = page.waitForResponse((item) => item.url().endsWith("/api/v1/publications") && item.request().method() === "POST")
  await page.getByRole("button", { name: "校验并发布", exact: true }).click()
  expect((await response).status()).toBe(200)
  assertContents((await download(page, id)).bytes, files, id)
  await data.dispose()
})

test("I10,I11,I12 web-submit-race", async ({ page }) => {
  await login(page)
  await page.getByLabel("Skill 归档", { exact: true }).setInputFiles({ name: "source.zip", mimeType: "application/zip", buffer: await zip(skill("web-click-race")) })
  let release!: () => void
  const barrier = new Promise<void>((resolve) => { release = resolve })
  let calls = 0
  await page.route("**/api/v1/publications", async (route) => { calls++; await barrier; await route.fulfill({ response: await route.fetch() }) })
  const button = page.getByRole("button", { name: "校验并发布", exact: true })
  const target = await button.elementHandle()
  await button.focus()
  await Promise.all([page.keyboard.press("Enter"), target!.evaluate((node: HTMLButtonElement) => { for (let index = 0; index < 5; index++) node.click() })])
  await expect.poll(() => calls).toBe(1)
  release()
  await expect(page.locator(".publication-success")).toBeVisible()
  expect(calls).toBe(1)
})

test("A13,A14,L10 web-tabs-session", async ({ page, context }) => {
  await login(page)
  const other = await context.newPage()
  await login(other)
  await expect(page.getByRole("button", { name: "Alice", exact: true })).toBeVisible()
  await other.goto("/me")
  await other.getByRole("button", { name: "退出登录", exact: true }).click()
  await expect(page.getByRole("button", { name: "Alice", exact: true })).toHaveCount(0)
  await expect(page.getByRole("button", { name: "先登录市场身份", exact: true })).toBeVisible()
})

test("K02 web-upload-disconnect", async ({ page }) => {
  await login(page)
  const id = "web-mid-upload"
  const buffer = await zip(skill(id, [source("resources/large.txt", Buffer.alloc(256 * 1024, 65))]), "", "STORE")
  await page.getByLabel("Skill 归档", { exact: true }).setInputFiles({ name: "source.zip", mimeType: "application/zip", buffer })
  expect((await page.request.post("/api/__test__/disconnect-upload")).status()).toBe(200)
  await page.getByRole("button", { name: "校验并发布", exact: true }).click()
  await expect(page.getByRole("alert")).toContainText(/连接中断|HTTP 500|HTTP 502/)
  const fault = await (await page.request.get("/api/__test__/disconnect-upload")).json()
  expect(fault.已中断).toBe(true)
  expect(fault.接收字节).toBeLessThan(buffer.length)
  await expect(page.getByRole("button", { name: "校验并发布", exact: true })).toBeEnabled()
  expect((await page.request.get(`/api/v1/skills/${id}`)).status()).toBe(404)
})

test("N09 web-history-pagination", async ({ page }) => {
  await login(page, "paging")
  const csrf = await page.evaluate(() => sessionStorage.getItem("chipmate-market-csrf"))
  for (let index = 0; index < 31; index++) {
    const response = await page.request.post("/api/v1/publications", { headers: { "content-type": "application/zip", "x-csrf-token": csrf!, origin: new URL(page.url()).origin, "idempotency-key": `paging-case-${index}` }, data: await zip(skill(`paging-${index}`)) })
    expect(response.status()).toBe(200)
  }
  await page.goto("/me")
  await expect(page.locator(".publication-row")).toHaveCount(25)
  await page.getByRole("button", { name: "加载更多发布记录", exact: true }).click()
  await expect(page.locator(".publication-row")).toHaveCount(31)
  await expect(page.getByRole("button", { name: "加载更多发布记录", exact: true })).toHaveCount(0)
})

test("N10,N11 web-stale-responses", async ({ page }, info) => {
  await login(page)
  await publish(page, skill("web-preview-one", [source("example/one.txt", "第一份资源"), source("example/two.txt", "第二份资源")]), info)
  await publish(page, skill("web-preview-two"), info)
  let release!: () => void
  const barrier = new Promise<void>((resolve) => { release = resolve })
  let waiting = false
  let finished = false
  await page.route("**/api/v1/skills/web-preview-one", async (route) => {
    const response = await route.fetch()
    waiting = true
    await barrier
    if (!route.request().failure()) await route.fulfill({ response })
    finished = true
  })
  await page.goto("/skills/web-preview-one")
  await expect.poll(() => waiting).toBe(true)
  await page.evaluate(() => { history.pushState({}, "", "/skills/web-preview-two"); dispatchEvent(new PopStateEvent("popstate")) })
  await expect(page.getByRole("heading", { name: "web-preview-two", exact: true })).toBeVisible()
  release()
  await expect.poll(() => finished).toBe(true)
  await expect(page.getByRole("heading", { name: "web-preview-two", exact: true })).toBeVisible()
  await page.unroute("**/api/v1/skills/web-preview-one")
  await page.goto("/skills/web-preview-one")
  await page.getByRole("button", { name: /example\/one.txt/ }).click()
  await expect(page.locator(".preview-panel")).toContainText("第一份资源")
  await page.getByRole("button", { name: /example\/two.txt/ }).click()
  await expect(page.locator(".preview-panel")).toContainText("第二份资源")
})

test("S08 web-ten-cycles", async ({ page }, info) => {
  test.setTimeout(180_000)
  await login(page)
  const id = "web-ten-cycles"
  for (let index = 0; index < 10; index++) {
    const files = skill(id, [source("example/guide.txt", `第${index}轮资源`)])
    const published = await publish(page, files, info)
    assertContents((await download(page, id)).bytes, files, id)
    await page.goto("/me")
    const action = page.locator(".publication-row").filter({ hasText: id }).getByRole("button", { name: "下架", exact: true })
    await action.click()
    await page.getByRole("group", { name: `确认下架 ${id}` }).getByRole("button", { name: "确认下架", exact: true }).click()
    await expect(page.getByText(`${id} 已下架；历史版本和审计记录仍然保留。`, { exact: true })).toBeVisible()
    const restored = await publish(page, files, info)
    expect(restored.release.revision).toBe(published.release.revision)
  }
})
