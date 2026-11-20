import assert from "node:assert/strict"
import { readFile } from "node:fs/promises"
import { resolve } from "node:path"
import { createServer } from "node:http"
import test from "node:test"
import { chromium } from "@playwright/test"

declare global {
  interface Window {
    auditMessages: Array<{ type: string }>
    acquireVsCodeApi: () => unknown
  }
}

// 实际扩展构建产物和消息消费者；宿主 API 使用边界替身，不冒充已安装 VS Code 验收。
test("后台 Chrome：侧栏和 Agent Manager 实际构建产物的登录交互与门禁", { timeout: 60000 }, async () => {
  const root = resolve("../../packages/chipmate-vscode/dist")
  const server = createServer((req, res) => {
    const path = req.url?.split("?")[0] ?? "/"
    if (path === "/") {
      const entry =
        new URL(req.url!, "http://localhost").searchParams.get("entry") === "agent-manager"
          ? "agent-manager"
          : "webview"
      res.setHeader("content-type", "text/html")
      res.end(
        `<html><head><link rel="stylesheet" href="/${entry}.css"><style>html,body,#root{height:100%;margin:0}body{--vscode-font-family:system-ui;--vscode-font-size:13px}</style></head><body class="vscode-dark" data-vscode-theme-id="Default Dark Modern"><div id="root"></div><script src="/${entry}.js"></script></body></html>`,
      )
      return
    }
    if (!/^\/[\w.-]+$/u.test(path)) {
      res.writeHead(404).end()
      return
    }
    void readFile(resolve(root, path.slice(1)))
      .then((data) => {
        res.setHeader(
          "content-type",
          path.endsWith(".js") ? "text/javascript" : path.endsWith(".css") ? "text/css" : "application/octet-stream",
        )
        res.end(data)
      })
      .catch(() => res.writeHead(404).end())
  })
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  const address = server.address()
  assert.ok(address && typeof address !== "string")
  const browser = await chromium.launch({ channel: "chrome", headless: true })
  try {
    for (const entry of ["webview", "agent-manager"]) {
      const page = await browser.newPage({ viewport: { width: 420, height: 720 } })
      const errors: string[] = []
      page.on("pageerror", (error) => errors.push(error.message))
      await page.addInitScript(
        `window.auditMessages = []; window.acquireVsCodeApi = () => ({ postMessage: message => window.auditMessages.push(message), getState: () => undefined, setState: () => undefined });`,
      )
      await page.goto(`http://127.0.0.1:${address.port}/?entry=${entry}`)
      await page
        .getByRole("button", { name: "LDAP 登录", exact: true })
        .waitFor({ timeout: 8000 })
        .catch(() => {
          throw new Error(`${entry} 登录入口未显示：${errors.join("；")}`)
        })
      assert.ok(
        (await page.evaluate(() => window.auditMessages)).some((message) => message.type === "enterpriseAuthStatus"),
      )
      assert.equal(
        (await page.evaluate(() => window.auditMessages)).some((message) =>
          /sendMessage|newTask|requestProviders|requestIndexing/u.test(message.type),
        ),
        false,
      )
      await page.getByRole("button", { name: "LDAP 登录", exact: true }).click()
      assert.equal(
        (await page.evaluate(() => window.auditMessages)).filter((message) => message.type === "enterpriseAuthLogin")
          .length,
        1,
      )
      await page.evaluate(() =>
        window.postMessage(
          { type: "enterpriseAuthState", state: { authenticated: true, name: "用于窄窗口检查的较长用户显示名称" } },
          "*",
        ),
      )
      await page.getByRole("button", { name: "退出登录", exact: true }).waitFor()
      await page.setViewportSize({ width: 280, height: 720 })
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
      await page.getByRole("button", { name: "退出登录", exact: true }).click()
      assert.equal(
        (await page.evaluate(() => window.auditMessages)).filter((message) => message.type === "enterpriseAuthLogout")
          .length,
        1,
      )
      await page.evaluate(() =>
        window.postMessage({ type: "enterpriseAuthState", state: { authenticated: false } }, "*"),
      )
      await page
        .getByRole("button", { name: "LDAP 登录", exact: true })
        .waitFor({ timeout: 8000 })
        .catch(() => {
          throw new Error(`${entry} 登录入口未显示：${errors.join("；")}`)
        })
      await page.getByRole("button", { name: "配置服务地址", exact: true }).click()
      await page.getByRole("button", { name: "导出诊断", exact: true }).click()
      assert.ok(
        (await page.evaluate(() => window.auditMessages)).some((message) => message.type === "enterpriseAuthConfigure"),
      )
      assert.ok(
        (await page.evaluate(() => window.auditMessages)).some(
          (message) => message.type === "enterpriseAuthDiagnostics",
        ),
      )
      await page.close()
    }
  } finally {
    await browser.close()
    server.closeAllConnections()
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
})
