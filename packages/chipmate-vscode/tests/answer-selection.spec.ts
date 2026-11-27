import { expect, test, type Page } from "@playwright/test"
import { mkdir, writeFile } from "node:fs/promises"

type LiveFixture = { host: string; session: { id: string }; messages: unknown[] }

async function load(page: Page, width = 420, live?: LiveFixture, enabled = true, theme = "dark-modern") {
  await page.addInitScript((live: LiveFixture | undefined) => {
    const requests: Array<Record<string, unknown>> = []
    const now = 1000
    const sessionID = live?.session.id ?? "selection-session"
    const sessions = [sessionID, "selection-other"].map((id) => ({
      id,
      title: "引用测试",
      directory: "/project",
      time: { created: now, updated: now },
    }))
    const initial = [
      {
        id: "question-original",
        sessionID: sessions[0].id,
        role: "user",
        time: { created: now },
        parts: [{ id: "question-part", messageID: "question-original", type: "text", text: "请说明" }],
      },
      {
        id: "answer-original",
        sessionID: sessions[0].id,
        parentID: "question-original",
        role: "assistant",
        providerID: "selection-test",
        modelID: "selection-model",
        time: { created: now + 1, completed: now + 2 },
        parts: [
          {
            id: "answer-part",
            messageID: "answer-original",
            type: "text",
            text: "第一段回答，包含**重点文字**。\n\n第二段回答，保留中文和标点。\n\n```typescript\nconst 名称 = '示例'\n  console.log(名称)\n```\n\n| 项目 | 结果 |\n|---|---|\n| 引用 | 完整保留 |",
          },
        ],
      },
    ]
    const messages = live?.messages ?? initial
    const reply = (data: unknown) => window.dispatchEvent(new MessageEvent("message", { data }))
    let started = false
    Object.assign(window, {
      selectionSessionID: sessionID,
      selectionRequests: requests,
      selectionMessages: messages,
      selectionFail: false,
      acquireVsCodeApi: () => ({
        getState: () => undefined,
        setState: () => {},
        postMessage: (message: Record<string, unknown>) => {
          requests.push(message)
          if (!started && message.type === "webviewReady") {
            started = true
            setTimeout(() => {
              reply({ type: "ready", workspaceDirectory: "/project" })
              reply({ type: "sessionsLoaded", sessions })
            })
          }
          if (message.type === "loadMessages")
            queueMicrotask(() =>
              reply({
                type: "messagesLoaded",
                sessionID: message.sessionID,
                messages: message.sessionID === sessions[0].id ? messages : [],
                mode: "replace",
                hasMore: false,
              }),
            )
          if (message.type === "sendMessage" && live) {
            void fetch(`${live.host}/submit`, {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify(message),
            })
              .then((response) => response.json())
              .then((result) => {
                Object.assign(window, { selectionBackendResult: result })
                for (const replyMessage of result.replies) reply(replyMessage)
                reply({ type: "messagesLoaded", sessionID, messages: result.messages, mode: "replace", hasMore: false })
              })
            return
          }
          if (message.type === "sendMessage")
            setTimeout(() => {
              if ((window as unknown as { selectionFail: boolean }).selectionFail) {
                reply({ ...message, type: "sendMessageFailed", error: "测试连接中断" })
                return
              }
              const item = {
                id: message.messageID,
                sessionID: message.sessionID,
                role: "user",
                time: { created: now + 3 },
                parts: [
                  {
                    id: "submitted-part",
                    messageID: message.messageID,
                    type: "text",
                    text: message.text,
                    metadata: { chipmate: { selections: message.selections } },
                  },
                ],
              }
              messages.push(item)
              reply({ type: "messageCreated", message: item })
              reply({ type: "sendMessageAccepted", messageID: message.messageID, sessionID: message.sessionID })
              reply({ type: "sessionStatus", sessionID: message.sessionID, status: "idle" })
            })
        },
      }),
    })
  }, live)
  await page.setViewportSize({ width, height: 900 })
  await page.goto(
    `/iframe.html?id=chat-answer-selection--${enabled ? "default" : "disabled"}&viewMode=story&globals=vscodeTheme:${theme}`,
  )
  await expect(
    page.locator('[data-row="assistant"] [data-part-type="text"] [data-slot="text-part-body"]').first(),
  ).toBeVisible()
  await expect(page.locator("textarea.prompt-input")).toBeEnabled()
}

async function quote(page: Page, selector = "p", index = 0, keyboard = false) {
  const target = page
    .locator('[data-row="assistant"] [data-part-type="text"] [data-slot="text-part-body"]')
    .first()
    .locator(selector)
    .nth(index)
  await target.scrollIntoViewIfNeeded()
  const text = await target.innerText()
  const point = await target.evaluate((element) => {
    const range = document.createRange()
    range.selectNodeContents(element)
    window.getSelection()!.removeAllRanges()
    window.getSelection()!.addRange(range)
    const rect = range.getClientRects()[0]
    return { x: rect.x + Math.min(rect.width / 2, 20), y: rect.y + rect.height / 2 }
  })
  await page.mouse.click(point.x, point.y, { button: "right" })
  await expect(page.getByRole("menuitem", { name: "添加到对话" })).toBeVisible()
  if (keyboard) {
    await page.keyboard.press("ArrowDown")
    await page.keyboard.press("Enter")
  } else await page.getByRole("menuitem", { name: "添加到对话" }).click()
  await expect(page.locator(".chat-input .text-selection-attachment").last()).toContainText(text)
  await expect(page.locator("textarea.prompt-input")).toBeFocused()
  return text
}

test("右键引用保留输入，发送完整引用并在历史中显示附件", async ({ page }) => {
  await load(page)
  const input = page.locator("textarea.prompt-input")
  await input.fill("请解释这段")
  const selected = await quote(page)
  const attachments = page.locator('.chat-input [data-component="text-selection-attachments"]')
  await expect(attachments).toContainText(selected)
  await expect(input).toHaveValue("请解释这段")
  await expect(input).toBeFocused()
  await page.getByRole("button", { name: "发送", exact: true }).click()
  await expect(input).toHaveValue("")
  await expect(attachments).toHaveCount(0)
  await expect(page.locator('.vscode-session-turn-user [data-component="text-selection-attachments"]')).toContainText(
    selected,
  )
  const sent = await page.evaluate(() =>
    (
      window as unknown as {
        selectionRequests: Array<{ type: string; text: string; selections: Array<{ text: string }> }>
      }
    ).selectionRequests.filter((message) => message.type === "sendMessage"),
  )
  expect(sent).toHaveLength(1)
  expect(sent[0].text).toContain(selected)
  expect(sent[0].text).toContain("请解释这段")
  expect(sent[0].selections[0].text).toBe(selected)
})

test("多条引用按顺序显示，移除和定位只作用于所选引用", async ({ page }) => {
  await load(page)
  const first = await quote(page)
  const second = await quote(page, "p", 1)
  const cards = page.locator(".chat-input .text-selection-attachment")
  await expect(cards).toHaveCount(2)
  await expect(cards.nth(0)).toContainText(first)
  await expect(cards.nth(1)).toContainText(second)
  await page.screenshot({ path: "qa/answer-selection/preview.png" })
  await cards.nth(1).getByRole("button", { name: "定位到原文" }).click()
  await expect.poll(() => page.evaluate(() => window.getSelection()?.toString())).toBe(second)
  await cards.nth(0).getByRole("button", { name: "移除第 1 个所选文本附件" }).click()
  await expect(cards).toHaveCount(1)
  await expect(cards).toContainText(second)
})

test("代码选区保留缩进，发送失败后可携带同一引用重试", async ({ page }) => {
  await load(page)
  const input = page.locator("textarea.prompt-input")
  await input.fill("检查代码")
  const selected = await quote(page, "pre")
  await page.evaluate(() => Object.assign(window, { selectionFail: true }))
  await page.getByRole("button", { name: "发送", exact: true }).click()
  await expect(input).toHaveValue("检查代码")
  await expect(page.locator(".chat-input .text-selection-attachment")).toContainText(selected)
  await page.evaluate(() => Object.assign(window, { selectionFail: false }))
  await page.getByRole("button", { name: "发送", exact: true }).click()
  await expect(page.locator('.vscode-session-turn-user [data-component="text-selection-attachments"]')).toContainText(
    selected,
  )
})

test("窄宽度和长引用保持四行预览及可用移除按钮", async ({ page }) => {
  await load(page, 240)
  await quote(page, "pre")
  const preview = page.locator(".chat-input .text-selection-attachment-preview")
  const style = await preview.evaluate((element) => ({
    clamp: getComputedStyle(element).webkitLineClamp,
    overflow: document.documentElement.scrollWidth - innerWidth,
  }))
  expect(style.clamp).toBe("4")
  expect(style.overflow).toBeLessThanOrEqual(0)
  await expect(page.getByRole("button", { name: "移除第 1 个所选文本附件" })).toBeVisible()
})

test("源码后端完整链路保存引用并传到模型请求", async ({ page }) => {
  const host = process.env.CHIPMATE_SELECTION_HOST_URL
  test.skip(!host, "设置引用验证宿主地址后运行源码后端验收")
  const bootstrap = await page.request.post(`${host}/bootstrap`)
  expect(bootstrap.ok()).toBe(true)
  const fixture = await bootstrap.json()
  await load(page, 420, { ...fixture, host })
  const selected = await quote(page)
  await page.locator("textarea.prompt-input").fill("仅解释选中部分")
  await expect(page.locator("textarea.prompt-input")).toHaveValue("仅解释选中部分")
  await page.getByRole("button", { name: "发送", exact: true }).click()
  await expect(page.locator('.vscode-session-turn-user [data-component="text-selection-attachments"]')).toContainText(
    selected,
  )
  const sent = await page.evaluate(() =>
    (window as unknown as { selectionRequests: Array<{ type: string; text: string }> }).selectionRequests.findLast(
      (message) => message.type === "sendMessage",
    ),
  )
  expect(sent?.text).toContain("仅解释选中部分")
  await expect
    .poll(() =>
      page.evaluate(
        () =>
          (window as unknown as { selectionBackendResult?: { messages: unknown[] } }).selectionBackendResult?.messages
            ?.length,
      ),
    )
    .toBeGreaterThan(2)
  const stored = await page.evaluate(() =>
    (
      window as unknown as {
        selectionBackendResult: {
          messages: Array<{
            role: string
            parts: Array<{ text?: string; metadata?: { chipmate?: { selections?: unknown[] } } }>
          }>
        }
      }
    ).selectionBackendResult.messages
      .filter((message) => message.role === "user")
      .at(-1),
  )
  expect(
    stored?.parts.some(
      (part) => part.text?.includes("仅解释选中部分") && part.metadata?.chipmate?.selections?.length === 1,
    ),
  ).toBe(true)
  await expect
    .poll(async () => {
      const response = await page.request.get(`${host}/received`)
      const calls = (await response.json()) as Array<{
        messages: Array<{ role: string; content: string | Array<{ text?: string }> }>
      }>
      const content = calls
        .at(-1)
        ?.messages.filter((message) => message.role === "user")
        .at(-1)?.content
      return typeof content === "string" ? content : content?.map((part) => part.text ?? "").join("\n")
    })
    .toContain(`> ${selected}`)
})

test("切换会话保留各自输入和引用", async ({ page }) => {
  await load(page)
  const first = await quote(page)
  await page.locator("textarea.prompt-input").fill("第一个会话的问题")
  await page.getByRole("button", { name: "切换到另一个会话" }).click()
  await expect(page.locator(".chat-input .text-selection-attachment")).toHaveCount(0)
  await page.locator("textarea.prompt-input").fill("第二个会话的问题")
  await page.getByRole("button", { name: "返回引用会话" }).click()
  await expect(page.locator("textarea.prompt-input")).toHaveValue("第一个会话的问题")
  await expect(page.locator(".chat-input .text-selection-attachment")).toContainText(first)
})

test("入口关闭时右键保留原行为，表格文字可添加", async ({ page }) => {
  await load(page, 420, undefined, false)
  const body = page.locator('[data-row="assistant"] [data-slot="text-part-body"] p').first()
  await body.evaluate((element) => {
    const range = document.createRange()
    range.selectNodeContents(element)
    window.getSelection()!.removeAllRanges()
    window.getSelection()!.addRange(range)
  })
  await body.click({ button: "right" })
  await expect(page.getByRole("menuitem", { name: "添加到对话" })).toHaveCount(0)
  await load(page)
  const selected = await quote(page, "tbody tr")
  await expect(page.locator(".chat-input .text-selection-attachment")).toContainText(selected)
})

for (const theme of ["light-modern", "hc-black"]) {
  test(`主题 ${theme} 支持键盘添加与缩放窄布局`, async ({ page }) => {
    await load(page, 300, undefined, true, theme)
    await page.evaluate(() => {
      document.documentElement.style.zoom = "1.25"
    })
    const selected = await quote(page, "p", 0, true)
    await expect(page.locator(".chat-input .text-selection-attachment")).toContainText(selected)
    await expect(page.getByRole("button", { name: "移除第 1 个所选文本附件" })).toBeVisible()
    expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(0)
  })
}

test("记录同样本复制粘贴与引用入口的自动化交互耗时", async ({ page }) => {
  await page.context().grantPermissions(["clipboard-read", "clipboard-write"])
  await load(page)
  const samples: Array<{ 样本: string; 复制粘贴毫秒: number; 引用毫秒: number }> = []
  const input = page.locator("textarea.prompt-input")
  for (const [selector, index] of [
    ["p", 0],
    ["p", 1],
    ["pre", 0],
  ] as const) {
    await input.fill("请解释以下内容\n\n")
    const target = page
      .locator('[data-row="assistant"] [data-slot="text-part-body"]')
      .first()
      .locator(selector)
      .nth(index)
    const start = performance.now()
    await target.click()
    await target.evaluate((element) => {
      const range = document.createRange()
      range.selectNodeContents(element)
      window.getSelection()!.removeAllRanges()
      window.getSelection()!.addRange(range)
    })
    await page.keyboard.press("ControlOrMeta+C")
    await input.click()
    await input.press("ControlOrMeta+End")
    await input.press("ControlOrMeta+V")
    await expect.poll(async () => (await input.inputValue()).length).toBeGreaterThan("请解释以下内容\n\n".length)
    const manual = performance.now() - start
    expect((await input.inputValue()).length).toBeGreaterThan("请解释以下内容\n\n".length)

    await input.fill("请解释以下内容\n\n")
    const next = performance.now()
    await quote(page, selector, index)
    samples.push({
      样本: `${selector}-${index}`,
      复制粘贴毫秒: Math.round(manual),
      引用毫秒: Math.round(performance.now() - next),
    })
    await page.getByRole("button", { name: "移除第 1 个所选文本附件" }).click()
  }
  await mkdir("qa/answer-selection", { recursive: true })
  await writeFile(
    "qa/answer-selection/interaction-benchmark.json",
    JSON.stringify(
      {
        说明: "后台浏览器自动化耗时，仅作为交互路径基准。人工操作节省比例需要真人同样本测试确认。",
        样本: samples,
      },
      null,
      2,
    ),
  )
})
