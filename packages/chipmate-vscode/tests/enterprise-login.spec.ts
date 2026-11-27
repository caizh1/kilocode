import { expect, test } from "@playwright/test"

const story = "/iframe.html?id=chipmate-enterprise-login--default&viewMode=story"

// 验证窄屏、缩放、长链接、主题切换和键盘操作。
test("manual-authorization-layout", async ({ page }) => {
  await page.goto(story)
  await expect(page.getByRole("button", { name: "LDAP 登录", exact: true })).toBeVisible()
  await page.evaluate(() => window.postMessage({
    type: "enterpriseAuthState",
    state: {
      authenticated: false, authenticating: true, phase: "recovering", reauthenticate: true,
      device: { url: `https://login.example.com/device?user_code=${"A".repeat(120)}`, userCode: "TEST-CODE", browser: "failed" },
    },
  }, "*"))
  const copy = page.getByRole("button", { name: "复制授权链接", exact: true })
  await expect(copy).toBeVisible()
  await expect(page.getByRole("status")).toContainText("未能打开浏览器")
  for (const theme of ["vscode-dark", "vscode-light", "vscode-high-contrast"]) {
    for (const width of [240, 320]) {
      await page.setViewportSize({ width, height: 650 })
      await page.evaluate(({ theme, width }) => {
        document.body.classList.remove("vscode-dark", "vscode-light", "vscode-high-contrast")
        document.body.classList.add(theme)
        document.body.style.zoom = width === 320 ? "2" : "1"
      }, { theme, width })
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width)
      for (const name of ["复制授权链接", "重新打开浏览器", "取消登录"]) {
        const button = page.getByRole("button", { name, exact: true })
        await button.scrollIntoViewIfNeeded()
        const bounds = await button.boundingBox()
        expect(bounds!.x).toBeGreaterThanOrEqual(0)
        expect(bounds!.x + bounds!.width).toBeLessThanOrEqual(width)
      }
    }
  }
  await copy.focus()
  await page.keyboard.press("Tab")
  await expect(page.getByRole("button", { name: "重新打开浏览器", exact: true })).toBeFocused()
  await page.keyboard.press("Tab")
  await expect(page.getByRole("button", { name: "取消登录", exact: true })).toBeFocused()
})

test("preserves login messages, pending state and error recovery", async ({ page }) => {
  await page.addInitScript(() => {
    const win = window as typeof window & {
      capturedLoginMessages: Array<{ type: string }>
      acquireVsCodeApi: () => {
        postMessage: (message: { type: string }) => void
        getState: () => undefined
        setState: () => void
      }
    }
    win.capturedLoginMessages = []
    win.acquireVsCodeApi = () => ({
      postMessage: (message) => win.capturedLoginMessages.push(message),
      getState: () => undefined,
      setState: () => undefined,
    })
  })
  await page.goto(story)
  const messages = () =>
    page.evaluate(() =>
      (window as typeof window & { capturedLoginMessages: Array<{ type: string }> }).capturedLoginMessages.map(
        (item) => item.type,
      ),
    )
  await expect.poll(messages).toContain("enterpriseAuthStatus")

  const login = page.getByRole("button", { name: "LDAP 登录" })
  await login.focus()
  await page.keyboard.press("Enter")
  await expect(page.getByRole("button", { name: "正在检查 LDAP 登录…" })).toBeDisabled()
  await page.keyboard.press("Enter")
  expect((await messages()).filter((item) => item === "enterpriseAuthLogin")).toHaveLength(1)

  await page.evaluate(() =>
    window.postMessage({ type: "enterpriseAuthState", state: { authenticated: false, error: "登录未完成" } }, "*"),
  )
  await expect(page.getByRole("alert")).toHaveText("登录未完成")
  await expect(login).toBeEnabled()
  await page.getByRole("button", { name: "配置服务地址" }).click()
  await page.getByRole("button", { name: "导出诊断" }).click()
  expect(await messages()).toEqual(expect.arrayContaining(["enterpriseAuthConfigure", "enterpriseAuthDiagnostics"]))

  await page.evaluate(() =>
    window.postMessage({ type: "enterpriseAuthState", state: { authenticated: true, name: "测试用户" } }, "*"),
  )
  await expect(page.getByText("测试用户")).toBeVisible()
  await expect(page.getByText("登录成功")).toBeVisible()
  await expect(login).toHaveCount(0)
})

test("keeps keyboard access and long errors usable when zoomed", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 650 })
  await page.goto(story)
  const login = page.getByRole("button", { name: "LDAP 登录" })
  const configure = page.getByRole("button", { name: "配置服务地址" })
  await login.focus()
  await page.keyboard.press("Tab")
  await expect(configure).toBeFocused()
  expect(await configure.evaluate((element) => getComputedStyle(element).outlineStyle)).not.toBe("none")

  const error = "错误详情".repeat(60)
  await page.evaluate((message) => {
    document.body.style.zoom = "2"
    window.postMessage({ type: "enterpriseAuthState", state: { authenticated: false, error: message } }, "*")
  }, error)
  await expect(page.getByRole("alert")).toHaveText(error)
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(320)
  for (const button of [login, configure, page.getByRole("button", { name: "导出诊断" })]) {
    await button.scrollIntoViewIfNeeded()
    const bounds = await button.boundingBox()
    expect(bounds).not.toBeNull()
    expect(bounds!.x).toBeGreaterThanOrEqual(0)
    expect(bounds!.x + bounds!.width).toBeLessThanOrEqual(320)
  }
})

test("LDAP 恢复时保持工作界面挂载，切换账号时丢弃旧界面状态", async ({ page }) => {
  await page.addInitScript(() => {
    let saved: unknown
    Object.assign(window, { acquireVsCodeApi: () => ({
      postMessage: () => {},
      getState: () => saved,
      setState: (next: unknown) => { saved = next },
    }) })
  })
  await page.goto(story)
  await expect(page.getByRole("button", { name: "LDAP 登录", exact: true })).toBeVisible()
  const show = (state: Record<string, unknown>) =>
    page.evaluate((value) => window.postMessage({ type: "enterpriseAuthState", state: value }, "*"), state)

  await show({ authenticated: true, phase: "ready", accountScope: "A", name: "账号甲" })
  const workspace = page.getByText("登录成功")
  await expect(workspace).toBeVisible()
  await workspace.evaluate(element => element.setAttribute("data-previous-view", "true"))
  await show({ authenticated: false, phase: "recovering", accountScope: "A", name: "账号甲", expired: true })
  await expect(page.getByText("正在恢复 LDAP 登录…")).toBeVisible()
  await expect(workspace).toHaveAttribute("data-previous-view", "true")
  await expect(page.getByRole("button", { name: "LDAP 登录", exact: true })).toHaveCount(0)
  await show({ authenticated: true, phase: "ready", accountScope: "A", name: "账号甲" })
  await expect(workspace).toHaveAttribute("data-previous-view", "true")
  await show({ authenticated: true, phase: "ready", accountScope: "B", name: "账号乙" })
  await expect(page.getByText("账号乙")).toBeVisible()
  await expect(workspace).not.toHaveAttribute("data-previous-view", "true")
})

for (const theme of ["dark-modern", "light-modern", "hc-black"]) {
  test(`responsive sidebar theme ${theme}`, async ({ page }, info) => {
    await page.setViewportSize({ width: 390, height: 844 })
    await page.goto(`${story}&globals=theme:chipmate-vscode;vscodeTheme:${theme}`)
    const crystal = page.locator(".enterprise-login__crystal")
    await expect.poll(() => crystal.evaluate((image: HTMLImageElement) => image.naturalWidth)).toBeGreaterThan(0)
    await expect(page.getByRole("button", { name: "LDAP 登录" })).toBeVisible()
    await page.screenshot({ path: info.outputPath(`${theme}.png`), animations: "disabled", scale: "css" })

    for (const width of [240, 320, 390, 600]) {
      await page.setViewportSize({ width, height: 650 })
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width)
      for (const name of ["LDAP 登录", "配置服务地址", "导出诊断"]) {
        const button = page.getByRole("button", { name })
        await button.scrollIntoViewIfNeeded()
        const bounds = await button.boundingBox()
        expect(bounds).not.toBeNull()
        expect(bounds!.x).toBeGreaterThanOrEqual(0)
        expect(bounds!.x + bounds!.width).toBeLessThanOrEqual(width)
      }
    }
  })
}
