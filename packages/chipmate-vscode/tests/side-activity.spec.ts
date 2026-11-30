import { expect, test } from "@playwright/test"
import type { SessionSideActivityResponse } from "@chipmate/sdk/v2/client"

const sessionID = "selection-session"
const parent = "selection-other"
const states = ["工具调用中", "已完成", "失败", "失败", "已取消", "失败", "失败", "失败", "失败"]
const tasks = states.map((state, i) => ({
  id: `part-${i}`,
  message: "message",
  call: `call-${i}`,
  tool: "task",
  state,
  command: "",
  output: "",
  start: 1000,
  updated: 2000 - i,
}))

for (const screen of [
  { width: 1508, height: 949, zoom: 1, theme: "dark-modern" },
  { width: 320, height: 540, zoom: 1.25, theme: "light-modern" },
]) {
  test(`侧聊进展按需展开并为消息保留空间（${screen.width} 像素）`, async ({ page }, info) => {
    const snapshot: SessionSideActivityResponse = {
      instance: "instance",
      revision: 1,
      observed: 2000,
      status: "处理中",
      items: [...tasks],
    }
    await page.setViewportSize({ width: screen.width, height: screen.height })
    await page.exposeFunction("readActivity", () => snapshot)
    await page.addInitScript(
      ({ sessionID, parent }) => {
        const post = (data: unknown) => window.postMessage(data, "*")
        Object.assign(window, {
          acquireVsCodeApi: () => ({
            getState: () => undefined,
            setState: () => {},
            async postMessage(message: { type: string; sessionID?: string; request?: string; requestId?: string }) {
              if (message.type === "webviewReady") {
                post({ type: "ready", workspaceDirectory: "/project" })
                post({
                  type: "sessionsLoaded",
                  sessions: [
                    { id: sessionID, title: "侧聊", directory: "/project", sideChatParent: parent },
                    { id: parent, title: "对比测试质量", directory: "/project" },
                  ],
                })
              }
              if (message.type === "loadMessages") {
                const messages =
                  message.sessionID === sessionID
                    ? [
                        {
                          id: "user",
                          sessionID,
                          role: "user",
                          time: { created: 1000 },
                          parts: [
                            { id: "question", messageID: "user", sessionID, type: "text", text: "最新进展如何？" },
                          ],
                        },
                        {
                          id: "answer",
                          parentID: "user",
                          sessionID,
                          role: "assistant",
                          agent: "code",
                          providerID: "selection-test",
                          modelID: "selection-model",
                          time: { created: 2000 },
                          parts: [
                            {
                              id: "reason",
                              messageID: "answer",
                              sessionID,
                              type: "reasoning",
                              text: "正在核对最新测试输出。",
                              time: { start: 2000 },
                            },
                          ],
                        },
                      ]
                    : []
                post({
                  type: "messagesLoaded",
                  sessionID: message.sessionID,
                  requestId: message.requestId,
                  mode: "replace",
                  hasMore: false,
                  messages,
                })
              }
              if (message.type === "sideChat.activity.read" && message.sessionID === sessionID) {
                const data = await (
                  window as Window & { readActivity(): Promise<SessionSideActivityResponse> }
                ).readActivity()
                post({ type: "sideChat.activity.result", sessionID, request: message.request, data })
              }
            },
          }),
        })
      },
      { sessionID, parent },
    )
    await page.goto(`/iframe.html?id=chat-answer-selection--default&viewMode=story&globals=vscodeTheme:${screen.theme}`)
    // 给故事的外层容器提供与编辑器相同的有界高度，使用真实聊天布局分配剩余空间。
    await page.addStyleTag({
      content: `#storybook-root { display:flex; flex-direction:column; height:${screen.height / screen.zoom}px; } html { zoom:${screen.zoom}; }`,
    })
    const summary = page.locator("summary").filter({ hasText: "主会话进展" })
    const panel = page.locator("details").filter({ has: summary })
    const transcript = page.locator(".chat-messages")
    const height = () => transcript.evaluate((el) => el.getBoundingClientRect().height)
    await expect(summary).toContainText("处理中")
    const closed = await height()
    const header = await panel.evaluate((el) => el.getBoundingClientRect().height)
    expect(header).toBeLessThanOrEqual(36 * screen.zoom)
    await expect(panel).toHaveJSProperty("open", false)
    const reason = transcript.locator('[data-component="reasoning-part"]')
    await expect(reason).toBeInViewport()

    await summary.focus()
    await expect(summary).toBeFocused()
    await summary.press("Enter")
    await expect(panel).toHaveJSProperty("open", true)
    await expect(panel.getByText("子任务 · 失败 × 6", { exact: true })).toBeVisible()
    await expect(panel.getByText("子任务 · 已取消", { exact: true })).toBeVisible()

    snapshot.revision++
    snapshot.status = "等待回答"
    const command = "bun test " + "modules/".repeat(34) + "case"
    snapshot.items = [
      { ...tasks[0]!, tool: "bash", state: "命令运行中", command, output: "正在核对结果\n".repeat(35) },
      ...tasks.slice(1),
    ]
    await page.evaluate(
      (id) => window.postMessage({ type: "sideChat.activity.changed", sessionID: id }, "*"),
      sessionID,
    )
    await expect(summary).toContainText("等待回答")
    await expect(panel.getByText(command, { exact: true })).toBeVisible()
    const output = panel.getByText("正在核对结果", { exact: false }).last()
    await output.scrollIntoViewIfNeeded()
    await expect(summary).toBeInViewport()
    const body = panel.getByRole("region", { name: "主会话进展明细" })
    expect(await body.evaluate((el) => el.scrollHeight > el.clientHeight)).toBe(true)
    expect(await body.evaluate((el) => el.scrollWidth <= el.clientWidth + 1)).toBe(true)
    const open = await height()
    expect(closed - open).toBeLessThanOrEqual(screen.height * 0.24)
    expect(closed).toBeGreaterThan(open)
    expect(open).toBeGreaterThan(closed * 0.65)
    expect(await panel.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true)
    await info.attach("layout", {
      contentType: "application/json",
      body: JSON.stringify({
        视口宽度: screen.width,
        缩放: screen.zoom,
        默认面板高度: header,
        收起时正文高度: closed,
        展开时正文高度: open,
      }),
    })

    await summary.click()
    await expect(panel).toHaveJSProperty("open", false)
    expect(await height()).toBeCloseTo(closed, 0)
    snapshot.revision++
    snapshot.status = "空闲"
    await page.evaluate(
      (id) => window.postMessage({ type: "sideChat.activity.changed", sessionID: id }, "*"),
      sessionID,
    )
    await expect(summary).toContainText("空闲")
    await expect(panel).toHaveJSProperty("open", false)
    await page.getByRole("button", { name: "切换到另一个会话" }).click()
    await expect(summary).toHaveCount(0)
  })
}
