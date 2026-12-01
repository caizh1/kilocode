import { expect, test } from "@playwright/test"
import type { SessionSideActivityResponse } from "@chipmate/sdk/v2/client"

test.use({ deviceScaleFactor: 2 })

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
  { width: 366, height: 820, zoom: 1, theme: "dark-modern" },
  { width: 1508, height: 949, zoom: 1, theme: "dark-modern" },
  { width: 320, height: 540, zoom: 1.25, theme: "light-modern" },
]) {
  test(`侧聊进展按需展开并为消息保留空间（${screen.width} 像素）`, async ({ page }, info) => {
    const active = {
      ...tasks[0]!,
      id: "running",
      tool: "bash",
      command: "bun test",
      state: "命令运行中",
      output: "开始测试\n(pass) 会话恢复\n",
      outputAt: 18_500,
    }
    const failure = {
      ...tasks[0]!,
      id: "failed",
      tool: "bash",
      command: "bun run typecheck",
      state: "失败",
      output: "类型检查未通过",
      exit: 2,
    }
    const done = [1, 2, 3].map((i) => ({ ...tasks[1]!, id: `done-${i}` }))
    const snapshot: SessionSideActivityResponse = {
      instance: "instance",
      revision: 1,
      observed: 19_000,
      status: "处理中",
      items: [active, done[0]!, failure, ...done.slice(1)],
    }
    let error: string | undefined
    await page.setViewportSize({ width: screen.width, height: screen.height })
    await page.exposeFunction("readActivity", () => ({ data: error ? undefined : snapshot, error }))
    const changed = () =>
      page.evaluate((id) => window.postMessage({ type: "sideChat.activity.changed", sessionID: id }, "*"), sessionID)
    const errors: string[] = []
    page.on("pageerror", (failure) => errors.push(failure.message))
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
                    { id: parent, title: "PR 46 · LLT 质量对比", directory: "/project" },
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
                            {
                              id: "question",
                              messageID: "user",
                              sessionID,
                              type: "text",
                              text: "最新进展呢？运行这么久，还是 73% 吗？",
                            },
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
                              id: "update",
                              messageID: "answer",
                              sessionID,
                              type: "text",
                              text: "正在核对最新进展。已读取主会话记录，正在比对两组 LLT 的最新测试输出。",
                            },
                            {
                              id: "reason",
                              messageID: "answer",
                              sessionID,
                              type: "reasoning",
                              text: "正在核对最新测试输出。",
                              time: { start: 2000 },
                            },
                            {
                              id: "read",
                              messageID: "answer",
                              sessionID,
                              type: "tool",
                              callID: "read-parent",
                              tool: "read_thread",
                              state: {
                                status: "completed",
                                input: {},
                                output: "已读取主会话记录",
                                title: "读取主会话",
                                metadata: {},
                                time: { start: 2000, end: 2010 },
                              },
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
                const result = await (
                  window as Window & { readActivity(): Promise<{ data?: SessionSideActivityResponse; error?: string }> }
                ).readActivity()
                post({ type: "sideChat.activity.result", sessionID, request: message.request, ...result })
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
    await expect(summary).toContainText("PR 46 · LLT 质量对比")
    await expect(page.locator(".side-assistant-name")).toHaveText("ChipMate")
    await expect(page.locator(".side-chat-parent")).toHaveCount(0)
    const closed = await height()
    const header = await panel.evaluate((el) => el.getBoundingClientRect().height)
    expect(header).toBeLessThanOrEqual(36 * screen.zoom)
    await expect(panel).toHaveJSProperty("open", false)
    const reason = transcript.locator('[data-component="reasoning-part"]')
    await expect(reason).toBeInViewport()

    await page.locator(".chat-view--side").screenshot({ path: info.outputPath("side-chat.png") })
    const composer = page.locator('[data-ui="qa-composer-input"]')
    await expect(composer.getByPlaceholder("在侧边对话中追问…")).toBeVisible()
    const tools = composer.locator("button[aria-expanded]")
    const input = await composer.locator("textarea").boundingBox()
    const send = await composer.locator('[data-ui="qa-action-submit"]').boundingBox()
    expect(send!.x).toBeGreaterThanOrEqual(input!.x + input!.width)
    expect(send!.y).toBeLessThan(input!.y + input!.height)
    await tools.click()
    await expect(page.locator('[data-ui="qa-composer-footer"]')).toBeVisible()
    await tools.click()
    await expect(page.locator('[data-ui="qa-composer-footer"]')).toBeHidden()
    await expect(composer.locator('[data-ui="qa-action-submit"]')).toBeVisible()
    await summary.focus()
    await expect(summary).toBeFocused()
    await summary.press("Enter")
    await expect(panel).toHaveJSProperty("open", true)
    const body = panel.getByRole("region", { name: "主会话进展明细" })
    const rows = body.locator(".side-activity-row")
    await expect(rows).toHaveCount(3)
    await expect(rows.nth(0)).toContainText("bun test")
    await expect(rows.nth(1)).toContainText("失败 · 退出码 2")
    const failureBox = await rows.nth(1).boundingBox()
    const bodyBox = await body.boundingBox()
    expect(failureBox!.y + failureBox!.height).toBeLessThanOrEqual(bodyBox!.y + bodyBox!.height + 1)
    await expect(rows.nth(2)).toHaveText("3 个子任务已完成")
    const latest = panel.locator("summary").filter({ hasText: "最近输出" })
    await expect(latest).toContainText("(pass) 会话恢复")
    await expect(panel.getByText("开始测试", { exact: false })).toHaveCount(0)
    if (screen.width === 366) {
      expect(await body.evaluate((el) => el.scrollHeight <= el.clientHeight + 1)).toBe(true)
    }
    await summary.evaluate((element) => element.blur())
    await panel.screenshot({ path: info.outputPath("expanded.png") })
    const actions = page.locator(".side-activity-tools")
    await expect(actions.locator("summary")).toContainText("PR 46 · LLT 质量对比")
    await expect(actions).toHaveJSProperty("open", false)
    await actions.locator("summary").press("Enter")
    await expect(actions.locator('[data-component="task-header"]')).toBeVisible()
    await actions.locator("summary").press("Space")
    await expect(actions.locator('[data-component="task-header"]')).toBeHidden()
    if (screen.width === 366) {
      // 已绑定 VS Code 主题时，以编辑器的动效选择为准。
      await page.evaluate(() => document.body.setAttribute("data-vscode-theme-id", "Default Dark Modern"))
      const spinner = rows.first().locator(".codicon-loading")
      await expect(spinner).toHaveCSS("animation-iteration-count", "infinite")
      const first = await spinner.evaluate((el) => getComputedStyle(el).transform)
      await expect.poll(() => spinner.evaluate((el) => getComputedStyle(el).transform)).not.toBe(first)
      await page.evaluate(() => document.body.classList.add("vscode-reduce-motion"))
      await expect(spinner).toHaveCSS("animation-name", "none")
      await page.evaluate(() => document.body.classList.remove("vscode-reduce-motion"))
    }
    await latest.focus()
    await latest.press("Enter")
    await expect(rows.first().locator("pre")).toContainText("开始测试")
    await expect(rows.first().getByText(/最后输出/)).toBeVisible()

    // 每次响应都是新快照。同一命令在刷新、换序和退出后应保留明细与焦点。
    snapshot.items = [
      { ...active, id: "another", command: "bun build", output: "" },
      { ...active, output: active.output + "第二批完成\n" },
      failure,
      ...done,
    ]
    snapshot.revision++
    await changed()
    await expect(rows.nth(1).locator("pre")).toContainText("第二批完成")
    await expect(latest).toBeFocused()
    snapshot.items = [failure, ...done, { ...active, state: "已完成", exit: 0 }]
    snapshot.revision++
    await changed()
    const finished = rows.filter({ hasText: "bun test" })
    await expect(finished.locator("summary")).toBeFocused()
    await expect(finished.locator("pre")).toContainText("开始测试")
    await finished.locator("summary").press("Space")
    await expect(finished.locator("pre")).toHaveCount(0)
    const failed = rows.filter({ hasText: "bun run typecheck" })
    await failed.locator("summary").click()
    await expect(failed.locator("pre")).toHaveText("类型检查未通过")
    await failed.locator("summary").click()
    await expect(failed.locator("pre")).toHaveCount(0)

    snapshot.items = [...tasks]
    snapshot.revision++
    await changed()
    await expect(panel.getByText("6 个子任务失败", { exact: true })).toBeVisible()
    await expect(panel.getByText("子任务已取消", { exact: true })).toBeVisible()

    snapshot.revision++
    snapshot.status = "等待回答"
    const command = "bun test " + "modules/".repeat(34) + "case"
    snapshot.items = [
      { ...tasks[0]!, tool: "bash", state: "命令运行中", command, output: "正在核对结果\n".repeat(35) },
      ...tasks.slice(1),
    ]
    await changed()
    await expect(summary).toContainText("等待回答")
    await expect(panel.getByText(command, { exact: true })).toBeVisible()
    await latest.click()
    await expect(panel.locator(".side-activity-log code")).toHaveText(command)
    const output = panel.locator("pre")
    await output.scrollIntoViewIfNeeded()
    await expect(summary).toBeInViewport()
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

    error = "连接中断，当前状态待确认"
    await changed()
    await expect(summary).toContainText(error)
    await expect(body.getByText(/最后确认/)).toBeVisible()
    await expect(body.getByText(/已运行/)).toHaveCount(0)
    error = undefined
    snapshot.items = []
    snapshot.revision++
    await changed()
    await expect(body.getByText("暂无工具活动")).toBeVisible()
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
    expect(errors).toEqual([])
  })
}
