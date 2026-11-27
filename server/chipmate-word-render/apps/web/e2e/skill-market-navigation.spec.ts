import AxeBuilder from "@axe-core/playwright"
import { expect, test, type Page } from "@playwright/test"

async function login(page: Page, name = "alice") {
  await page.goto("/")
  if (!(await page.getByRole("dialog").isVisible())) await page.getByRole("button", { name: "登录", exact: true }).click()
  await page.getByLabel("用户名", { exact: true }).fill(name)
  await page.getByLabel("密码", { exact: true }).fill("password")
  await page.getByRole("button", { name: "安全登录", exact: true }).click()
  await expect(page.getByRole("button", { name: name === "admin" ? "Admin" : "Alice", exact: true })).toBeVisible()
}

test("navigation-layout-and-theme", async ({ page }) => {
  await page.goto("/")
  for (const viewport of [{ width: 1484, height: 1060 }, { width: 1440, height: 1024 }, { width: 1050, height: 1024 }]) {
    await page.setViewportSize(viewport)
    const header = page.locator(".market-header")
    await expect(header.getByRole("button", { name: "技能市场", exact: true })).toHaveAttribute("aria-current", "page")
    await expect(header.getByRole("button", { name: "数据分析", exact: true })).toBeVisible()
    await expect(header.getByRole("button", { name: "更多", exact: true })).toBeVisible()
    await expect(header.getByRole("button", { name: "工作台", exact: true })).toHaveCount(0)
    await expect(header.getByRole("button", { name: "系统", exact: true })).toHaveCount(0)
    await expect(header.getByRole("button", { name: "服务状态", exact: true })).toHaveCount(0)
    await expect(header.locator(".market-links svg")).toHaveCount(1)
    const selected = header.getByRole("button", { name: "技能市场", exact: true })
    await expect(selected).toHaveCSS("background-color", "rgba(0, 0, 0, 0)")
    await expect(selected).toHaveCSS("border-bottom-width", "2px")
    const geometry = await header.evaluate((node) => {
      const controls = [...node.querySelectorAll("button")].map((item) => item.getBoundingClientRect())
      return {
        height: node.getBoundingClientRect().height,
        overflow: document.documentElement.scrollWidth > innerWidth,
        contained: controls.every((box) => box.width > 0 && box.left >= 0 && box.right <= innerWidth),
        overlap: controls.some((box, index) => controls.slice(index + 1).some((other) =>
          Math.min(box.right, other.right) > Math.max(box.left, other.left) + 1 &&
          Math.min(box.bottom, other.bottom) > Math.max(box.top, other.top) + 1)),
        icons: [...node.querySelectorAll("svg")].every((item) => item.getBoundingClientRect().width <= 28),
      }
    })
    expect(geometry).toEqual({ height: 88, overflow: false, contained: true, overlap: false, icons: true })
  }
  await page.getByRole("button", { name: "主题：跟随系统", exact: true }).click()
  await expect(page.locator("html")).toHaveAttribute("data-theme-choice", "dark")
  await expect(page.getByRole("button", { name: "主题：深色", exact: true })).toBeVisible()
  expect((await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21aa"]).analyze()).violations).toEqual([])
  await page.reload()
  await expect(page.getByRole("button", { name: "主题：深色", exact: true })).toBeVisible()
  await page.getByRole("button", { name: "更多", exact: true }).click()
  await page.locator(".market-header").getByRole("button", { name: "服务状态", exact: true }).click()
  await expect(page).toHaveURL(/\/status$/)
  await expect(page.getByRole("group", { name: "更多菜单" })).toHaveCount(0)
})

test("navigation-keyboard-and-dismissal", async ({ page }) => {
  await page.goto("/")
  const more = page.getByRole("button", { name: "更多", exact: true })
  await more.focus()
  await more.press("ArrowDown")
  await expect(page.locator(".market-header").getByRole("button", { name: "我的内容", exact: true })).toBeFocused()
  await page.keyboard.press("End")
  await expect(page.locator(".market-header").getByRole("button", { name: "诊断日志", exact: true })).toBeFocused()
  await page.keyboard.press("Home")
  await expect(page.locator(".market-header").getByRole("button", { name: "我的内容", exact: true })).toBeFocused()
  await page.keyboard.press("Escape")
  await expect(more).toBeFocused()
  await expect(more).toHaveAttribute("aria-expanded", "false")
  await more.click()
  await expect(page.getByRole("group", { name: "更多菜单" })).toBeVisible()
  await page.locator(".hero-copy h1").click()
  await expect(page.getByRole("group", { name: "更多菜单" })).toHaveCount(0)
  await more.click()
  await page.getByRole("button", { name: "诊断日志", exact: true }).click()
  await expect(page).toHaveURL(/\/diagnostics$/)
  await more.click()
  await page.goBack()
  await expect(page.getByRole("group", { name: "更多菜单" })).toHaveCount(0)
})

test("navigation-authenticated-destinations-and-permissions", async ({ page }) => {
  await login(page)
  const more = page.getByRole("button", { name: "更多", exact: true })
  await more.click()
  await expect(page.getByRole("button", { name: "认证设置", exact: true })).toHaveCount(0)
  await page.getByRole("button", { name: "我的内容", exact: true }).click()
  await expect(page).toHaveURL(/\/me$/)
  await expect(page.getByRole("heading", { name: "我的市场状态", exact: true })).toBeVisible()
  await page.getByRole("button", { name: "数据分析", exact: true }).click()
  await expect(page).toHaveURL(/\/analytics$/)
  await page.getByRole("button", { name: "发布技能", exact: true }).click()
  await expect(page.getByRole("heading", { name: "校验并发布 Skill", exact: true })).toBeVisible()
  const plugin = page.getByRole("button", { name: "VS Code 插件", exact: true })
  if (await plugin.count()) {
    await plugin.click()
    await expect(plugin).toHaveAttribute("aria-current", "page")
    await page.getByRole("button", { name: "数据分析", exact: true }).click()
    await expect(page).toHaveURL(/\/extensions\/analytics$/)
    await page.getByRole("button", { name: "发布插件", exact: true }).click()
    await expect(page.getByRole("heading", { name: "上传 VS Code 插件", exact: true })).toBeVisible()
    await page.getByRole("button", { name: "Alice", exact: true }).click()
    await expect(page).toHaveURL(/\/extensions\/me$/)
  }
  await page.goto("/me")
  await page.getByRole("button", { name: "退出登录", exact: true }).click()
  await login(page, "admin")
  await more.click()
  await expect(page.getByRole("button", { name: "认证设置", exact: true })).toHaveCount(0)
  // 用户名不授予管理权限；通过隔离环境的正式应急入口建立管理员会话。
  await page.goto("/admin/login")
  await page.getByLabel("Break-glass 密钥", { exact: true }).fill("break-glass-test-key")
  await page.getByRole("button", { name: "进入应急管理", exact: true }).click()
  await expect(page.getByRole("heading", { name: "LDAP 认证设置", exact: true })).toBeVisible()
  await more.click()
  await expect(page.getByRole("button", { name: "认证设置", exact: true })).toBeVisible()
  await page.getByRole("button", { name: "认证设置", exact: true }).click()
  await expect(page.getByRole("heading", { name: "LDAP 认证设置", exact: true })).toBeVisible()
})
