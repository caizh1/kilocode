import { expect, test } from "@playwright/test"
import { readFile } from "node:fs/promises"
import { assertContents, canonicalExpected, contentCases, fixtureId, hash, markdown, png, skill, source, unpack, zip } from "../../../test-support/fixtures.ts"

for (const [index, sample] of contentCases().filter((item) => item.valid && item.files.some((file) => /[^\x20-\x7e]/.test(file.path))).entries()) {
  test(`${sample.ids.join(",")},B01,J10,J11,J13 web-memory-folder-${index}`, async ({ page, browser }, info) => {
    info.annotations.push({ type: "browser-version", description: browser.version() }, { type: "fixture-source", description: "特殊路径使用浏览器内存File和FileList，经过正式文件夹change入口；未声称原生选择器路径验收" })
    page.on("pageerror", (error) => { throw error })
    const id = `web-memory-folder-${index}`
    const files = sample.files.map((file) => ["skill.md", "skill.json"].includes(file.path.toLowerCase()) ? source(file.path, file.data.toString().replaceAll(fixtureId, id)) : file)
    const expected = canonicalExpected(files).map((file) => file.path === "skill.json" ? source(file.path, file.data.toString().replaceAll(fixtureId, id)) : file)
    await page.goto("/login?return=%2Fpublish")
    await page.getByLabel("用户名", { exact: true }).fill("memoryauthor")
    await page.getByLabel("密码", { exact: true }).fill("password")
    await page.getByRole("button", { name: "安全登录", exact: true }).click()
    await expect(page.getByRole("button", { name: "Memoryauthor", exact: true })).toBeVisible()
    await page.getByLabel("Skill 文件夹", { exact: true }).evaluate((node: HTMLInputElement, files) => {
      const transfer = new DataTransfer()
      for (const file of files) transfer.items.add(new File([Uint8Array.from(atob(file.base64), (char) => char.charCodeAt(0))], file.path.split("/").at(-1)!))
      const selected = transfer.files
      for (const [index, file] of [...selected].entries()) Object.defineProperty(file, "webkitRelativePath", { value: `memory-skill/${files[index]!.path}` })
      Object.defineProperty(node, "files", { configurable: true, value: selected })
      node.dispatchEvent(new Event("change", { bubbles: true }))
    }, files.map((file) => ({ path: file.path, base64: file.data.toString("base64") })))
    const response = page.waitForResponse((item) => item.url().endsWith("/api/v1/publications") && item.request().method() === "POST")
    await page.getByRole("button", { name: "校验并发布", exact: true }).click()
    const run = await (await response).json()
    await expect(page.locator(".publication-success")).toBeVisible()
    await page.goto(`/skills/${id}`)
    const event = page.waitForEvent("download")
    const wire = page.waitForResponse((item) => item.url().endsWith(run.release.archiveUrl))
    await page.getByRole("button", { name: "下载归档", exact: true }).click()
    const result = await event
    expect(await result.failure()).toBeNull()
    const data = await readFile((await result.path())!)
    const headers = (await wire).headers()
    expect(data.length).toBe(Number(headers["content-length"]))
    expect(headers["x-content-sha256"]).toBe(run.release.sha256)
    expect(hash(data)).toBe(run.release.sha256)
    assertContents(data, expected, id)
    await page.goto("/publish")
    await page.getByLabel("Skill 归档", { exact: true }).setInputFiles({ name: "roundtrip.tar.gz", mimeType: "application/gzip", buffer: data })
    await page.getByRole("button", { name: "校验并发布", exact: true }).click()
    await expect(page.locator(".publication-success, .publication-duplicate")).toBeVisible()
    expect((await (await page.request.get(`/api/v1/skills/${id}/releases`)).json()).length).toBe(1)
  })
}

test("J12 web-relative-resource-journey", async ({ page, browser }, info) => {
  info.annotations.push({ type: "browser-version", description: browser.version() })
  const id = "web-relative-resources"
  const files = skill(id, [source("example/guide.custom"), source("resources/guide #%&+.custom"), source("resources/preview.png", png)])
  files[0] = source("SKILL.md", `${markdown.replaceAll(fixtureId, id)}\n[特殊路径](resources/guide%20%23%25%26%2B.custom)\n![配图](resources/preview.png)\n`)
  await page.goto("/login?return=%2Fpublish")
  await page.getByLabel("用户名", { exact: true }).fill("referenceauthor")
  await page.getByLabel("密码", { exact: true }).fill("password")
  await page.getByRole("button", { name: "安全登录", exact: true }).click()
  await expect(page.getByRole("button", { name: "Referenceauthor", exact: true })).toBeVisible()
  await page.getByLabel("Skill 归档", { exact: true }).setInputFiles({ name: "resources.zip", mimeType: "application/zip", buffer: await zip(files) })
  await page.getByRole("button", { name: "校验并发布", exact: true }).click()
  await expect(page.locator(".publication-success")).toBeVisible()
  await page.goto(`/skills/${id}`)
  const event = page.waitForEvent("download")
  await page.getByRole("button", { name: "下载归档", exact: true }).click()
  const downloaded = await event
  expect(await downloaded.failure()).toBeNull()
  const data = await readFile((await downloaded.path())!)
  assertContents(data, files, id)
  const entries = unpack(data)
  const names = new Set(entries.map((file) => file.path))
  const document = entries.find((file) => file.path === `${id}/SKILL.md`)!.data.toString()
  const references = [...document.matchAll(/\]\(([^)]+)\)/g)].map((match) => decodeURIComponent(match[1]!))
  expect(references).toHaveLength(3)
  for (const target of references) expect(names.has(`${id}/${target}`), `相对引用必须命中完整资源：${target}`).toBe(true)
})
