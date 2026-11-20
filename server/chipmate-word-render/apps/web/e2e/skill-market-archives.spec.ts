import { expect, test } from "@playwright/test"
import { archiveSamples, encryptedSample } from "../../../test-support/archive-samples.ts"
import { SKILL_ARCHIVE_ACCEPT } from "../../../packages/skill-spec/src/archive-formats.ts"

test("常见压缩包经文件选择和真实发布接口生成一致版本", async ({ page }) => {
  await page.goto("/login?return=%2Fpublish")
  await page.getByLabel("用户名", { exact: true }).fill("archiveauthor")
  await page.getByLabel("密码", { exact: true }).fill("password")
  await page.getByRole("button", { name: "安全登录", exact: true }).click()
  const picker = page.getByLabel("Skill 归档", { exact: true })
  await expect(picker).toHaveAttribute("accept", SKILL_ARCHIVE_ACCEPT)
  let sha: string | undefined
  for (const sample of archiveSamples()) {
    await picker.setInputFiles({ name: sample.name, mimeType: sample.mime, buffer: sample.data })
    await expect(page.locator(".skill-upload-summary")).toContainText(sample.name)
    const response = page.waitForResponse((item) => item.url().endsWith("/api/v1/publications") && item.request().method() === "POST")
    await page.getByRole("button", { name: "校验并发布", exact: true }).click()
    const result = await response
    expect(result.status()).toBe(200)
    const run = await result.json()
    expect(run.status).toBe("PUBLISHED")
    expect(run.release.revision).toBe(1)
    sha ??= run.release.sha256
    expect(run.release.sha256).toBe(sha)
    await expect(page.locator(".publication-success, .publication-duplicate")).toBeVisible()
  }
  // 通过正式拖拽入口验证 7Z，而非只改文件选择器过滤项。
  const seven = archiveSamples().find((sample) => sample.name.endsWith(".7z"))!
  const transfer = await page.evaluateHandle(({ name, mime, data }) => {
    const transfer = new DataTransfer()
    transfer.items.add(new File([Uint8Array.from(atob(data), (value) => value.charCodeAt(0))], name, { type: mime }))
    return transfer
  }, { name: seven.name, mime: seven.mime, data: seven.data.toString("base64") })
  await page.locator(".publish-form").dispatchEvent("drop", { dataTransfer: transfer })
  await expect(page.locator(".skill-upload-summary")).toContainText(seven.name)
  await page.getByRole("button", { name: "校验并发布", exact: true }).click()
  await expect(page.locator(".publication-success, .publication-duplicate")).toBeVisible()
  await transfer.dispose()
  const releases = await page.request.get("/api/v1/skills/archive-demo/releases")
  expect(await releases.json()).toHaveLength(1)
  for (const [extension, original] of [[".TGZ", ".tar.gz"], [".TBZ2", ".tar.bz2"], [".TXZ", ".tar.xz"], [".TZST", ".tar.zst"]]) {
    const sample = archiveSamples().find((sample) => sample.name.endsWith(original!))!
    await picker.setInputFiles({ name: `alias${extension}`, mimeType: sample.mime, buffer: sample.data })
    await page.getByRole("button", { name: "校验并发布", exact: true }).click()
    await expect(page.locator(".publication-success, .publication-duplicate")).toBeVisible()
  }
  await picker.setInputFiles({ name: "encrypted.rar", mimeType: "application/vnd.rar", buffer: encryptedSample() })
  await page.getByRole("button", { name: "校验并发布", exact: true }).click()
  await expect(page.getByRole("alert")).toContainText("归档无法读取")
  expect(await (await page.request.get("/api/v1/skills/archive-demo/releases")).json()).toHaveLength(1)
})
