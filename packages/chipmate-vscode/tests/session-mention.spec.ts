import { spawn } from "node:child_process"
import { createInterface } from "node:readline"
import { mkdir, writeFile } from "node:fs/promises"
import { fileURLToPath } from "node:url"
import { expect, test, type Page } from "@playwright/test"

type Fixture = {
  current: { id: string }
  directory: string
  expected: string
}

async function startHost(mode?: string) {
  const child = spawn("bun", ["run", "tests/fixtures/session-mention-host.ts"], {
    cwd: fileURLToPath(new URL("..", import.meta.url)),
    env: { ...process.env, CHIPMATE_RECALL_TEST_BREAK: mode ?? "" },
    stdio: ["ignore", "pipe", "pipe"],
  })
  let errors = ""
  child.stderr.on("data", (chunk) => { errors = (errors + chunk).slice(-8000) })
  try {
    const ready = await new Promise<string>((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error(`测试宿主启动超时：${errors}`)), 45_000)
      const lines = createInterface({ input: child.stdout })
      lines.on("line", (line) => {
        const address = line.match(/^历史会话测试宿主 (http:\/\/127\.0\.0\.1:\d+)$/)?.[1]
        if (!address) return
        clearTimeout(timeout)
        resolve(address)
      })
      child.once("error", (error) => { clearTimeout(timeout); reject(error) })
      child.once("exit", (code) => { clearTimeout(timeout); reject(new Error(`测试宿主异常退出 ${code}：${errors}`)) })
    })
    return { ready, errors: () => errors, close: () => { child.kill() } }
  } catch (error) {
    child.kill()
    throw error
  }
}

async function load(page: Page, host: string, fixture: Fixture, hidePicker: boolean, theme = "dark-modern") {
  await page.addInitScript(({ host, fixture, hidePicker }) => {
    const reply = (data: unknown) => window.dispatchEvent(new MessageEvent("message", { data }))
    const send = async (message: unknown) => {
      const response = await fetch(`${host}/message`, {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(message),
      })
      if (!response.ok) throw new Error(`扩展宿主消息失败 ${response.status}`)
    }
    if (hidePicker) {
      new MutationObserver(() => document.querySelector(".session-mention-picker")?.remove())
        .observe(document, { childList: true, subtree: true })
    }
    let started = false
    Object.assign(window, {
      selectionSessionID: fixture.current.id,
      acquireVsCodeApi: () => ({
        getState: () => undefined,
        setState: () => {},
        postMessage: (message: { type: string }) => {
          if (!started && message.type === "webviewReady") {
            started = true
            queueMicrotask(() => {
              reply({ type: "ready", workspaceDirectory: fixture.directory })
              reply({ type: "sessionsLoaded", sessions: [fixture.current] })
            })
            let after = 0
            const pump = async () => {
              const response = await fetch(`${host}/events?after=${after}`)
              const events = await response.json() as unknown[]
              after += events.length
              events.forEach(reply)
              setTimeout(() => { void pump() }, 35)
            }
            void pump()
            return
          }
          if (["requestSessionSearch", "sendMessage", "loadMessages"].includes(message.type)) void send(message)
        },
      }),
    })
  }, { host, fixture, hidePicker })
  await page.setViewportSize({ width: 360, height: 800 })
  await page.goto(`/iframe.html?id=chat-answer-selection--default&viewMode=story&globals=vscodeTheme:${theme}`)
  await expect(page.locator("textarea.prompt-input")).toBeEnabled()
}

async function selectAndSend(page: Page) {
  const input = page.locator("textarea.prompt-input")
  await input.fill("@")
  await page.getByText("历史会话", { exact: true }).click()
  const search = page.getByPlaceholder("搜索历史会话")
  await expect(search).toBeFocused({ timeout: 3_000 })
  await search.fill("迁移")
  await expect(page.getByText("早期迁移讨论", { exact: true })).toBeVisible()
  await search.press("Enter")
  await expect(input).toHaveValue("@早期迁移讨论 ")
  await input.press("End")
  await input.pressSequentially("请结合早期会话，找出正文定位处的验收证据。")
  await page.getByRole("button", { name: "发送", exact: true }).click()
}

test.describe("session mention protocol", () => {
  test.describe.configure({ mode: "default" })
  for (const mode of ["normal", "picker", "attachment", "cursor", "body"]) {
    test(`session mention ${mode}`, async ({ page }) => {
      test.setTimeout(85_000)
      const host = await startHost(mode)
      try {
        const fixture: Fixture = await (await page.request.get(`${host.ready}/bootstrap`)).json()
        page.on("pageerror", (error) => console.error("浏览器运行错误", error.message))
        page.on("requestfailed", (request) => {
          if (request.url().startsWith(host.ready)) console.error("桥接请求失败", request.failure()?.errorText)
        })
        await load(page, host.ready, fixture, mode === "picker")
        if (mode === "picker") {
          await expect(selectAndSend(page)).rejects.toThrow()
          return
        }
        await selectAndSend(page)
        const answer = page.locator('[data-row="assistant"] [data-part-type="text"]').last()
        if (mode === "normal") {
          await expect(answer).toContainText(fixture.expected, { timeout: 30_000 })
        } else {
          await expect(answer).toContainText("历史会话验证未完成", { timeout: 30_000 })
          await expect(answer).not.toContainText(fixture.expected)
        }
        const result = await (await page.request.get(`${host.ready}/checks`)).json()
        expect(result.sourceUnchanged).toBe(true)
        expect(result.reference).toBe(mode !== "attachment")
        if (mode === "normal") {
          expect(result.paged).toBe(true)
          expect(result.body).toBe(true)
          expect(result.requests.some((request: { cursor?: string }) => request.cursor)).toBe(true)
        }
      } catch (error) {
        const checks = await page.request.get(`${host.ready}/checks`).then((response) => response.json()).catch(() => undefined)
        console.error("验收诊断", checks, host.errors().slice(-1800))
        throw error
      } finally {
        await page.close()
        host.close()
      }
    })
  }
})

test("session mention archive and layout", async ({ page }) => {
  test.setTimeout(60_000)
  const host = await startHost("layout")
  try {
    const fixture: Fixture = await (await page.request.get(`${host.ready}/bootstrap`)).json()
    await load(page, host.ready, fixture, false, "light-modern")
    await page.setViewportSize({ width: 320, height: 800 })
    await page.evaluate(() => { document.body.style.zoom = "1.25" })
    const input = page.locator("textarea.prompt-input")
    await input.fill("@")
    await page.getByText("历史会话", { exact: true }).click()
    const search = page.getByPlaceholder("搜索历史会话")
    await expect(search).toBeFocused()
    await expect(page.getByText("没有匹配的历史会话")).toBeVisible()
    await page.getByLabel("包含已归档").check()
    const title = page.locator(".session-mention-title")
    await expect(title).toContainText("早期迁移讨论")
    await expect(page.locator(".session-mention-source")).toContainText("已归档")
    const fit = await title.evaluate((element) => {
      const row = element.closest(".session-mention-item")!
      const icon = row.querySelector(".file-mention-icon")!
      const time = row.querySelector(".session-mention-time")!
      return {
        iconInFlow: getComputedStyle(icon).position !== "absolute",
        titleTruncated: element.scrollWidth > element.clientWidth,
        timeVisible: time.getBoundingClientRect().right <= innerWidth + 1,
      }
    })
    expect(fit).toEqual({ iconInFlow: true, titleTruncated: true, timeVisible: true })
    await search.focus()
    await search.press("Escape")
    await expect(search).toBeHidden()
    await expect(input).toBeFocused()
  } finally {
    await page.close()
    host.close()
  }
})

test("session mention official", async ({ page }) => {
  test.skip(!process.env.DEEPSEEK_API_KEY, "实际模型由验收进程提供认证")
  test.setTimeout(300_000)
  const host = await startHost("official")
  try {
    const fixture: Fixture = await (await page.request.get(`${host.ready}/bootstrap`)).json()
    const benchmark = page.request.post(`${host.ready}/benchmark`, { timeout: 250_000 })
    await load(page, host.ready, fixture, false)
    await selectAndSend(page)
    const answer = page.locator('[data-row="assistant"] [data-part-type="text"]').last()
    const visible = await expect(answer).toContainText(fixture.expected.split("=")[1]!, { timeout: 60_000 }).then(() => true, () => false)
    const response = await benchmark
    expect(response.ok()).toBe(true)
    const results = await response.json() as Array<{
      事实正确?: boolean; 证据覆盖?: boolean; 来源正确?: boolean; 伪造来源?: boolean; 漏标来源?: boolean; 错配来源?: boolean; 耗时毫秒: number
    }>
    expect(results).toHaveLength(60)
    const stats = {
      实际模型: "DeepSeek V4.1 Flash",
      界面闭环: visible,
      样本次数: results.length,
      事实正确: results.filter((item) => item.事实正确).length,
      证据覆盖: results.filter((item) => item.证据覆盖).length,
      来源正确: results.filter((item) => item.来源正确).length,
      伪造来源: results.filter((item) => item.伪造来源).length,
      漏标来源: results.filter((item) => item.漏标来源).length,
      错配来源: results.filter((item) => item.错配来源).length,
      结果: results,
    }
    const folder = new URL("../../../.runtime/past-chat/", import.meta.url)
    await mkdir(folder, { recursive: true })
    await writeFile(new URL("official-model-results.json", folder), JSON.stringify(stats, null, 2))
    console.log("实际模型验收", { ...stats, 结果: undefined })
    expect(visible).toBe(true)
    expect(stats.事实正确).toBeGreaterThanOrEqual(57)
    expect(stats.证据覆盖).toBeGreaterThanOrEqual(57)
    expect(stats.伪造来源).toBe(0)
  } finally {
    await page.close()
    host.close()
  }
})
