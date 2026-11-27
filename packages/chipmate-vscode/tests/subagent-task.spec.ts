import { expect, test, type Page } from "@playwright/test"
import type { MessagesLoadedMessage, ToolPart, WebviewMessage } from "../webview-ui/src/types/messages"

const story = "labs-tool-call-lab--subagents"
const completed = "tool-call-lab-explore-child"
const running = "tool-call-lab-running-child"

function response(
  sessionID: string,
  hasMore: boolean,
  calls: Array<[string, ToolPart["state"]]>,
): MessagesLoadedMessage {
  const messageID = `${sessionID}-assistant`
  return {
    type: "messagesLoaded",
    sessionID,
    mode: "replace",
    hasMore,
    messages: [
      {
        id: messageID,
        sessionID,
        role: "assistant",
        createdAt: "2026-01-01T00:00:00.000Z",
        parts: calls.map(([tool, state], index) => ({
          type: "tool",
          id: `${messageID}-${index}`,
          sessionID,
          messageID,
          tool,
          state,
        })),
      },
    ],
  }
}

async function setup(page: Page, theme = "dark-modern") {
  await page.addInitScript(
    ({ snapshots }) => {
      const sent: WebviewMessage[] = []
      Object.assign(window, {
        __subagentMessages: sent,
        acquireVsCodeApi: () => ({
          getState: () => undefined,
          setState: () => undefined,
          postMessage: (message: WebviewMessage) => {
            sent.push(message)
            if (message.type !== "syncSession") return
            const snapshot = snapshots.find((item) => item.sessionID === message.sessionID)
            if (snapshot) window.postMessage(snapshot, "*")
          },
        }),
      })
    },
    {
      snapshots: [
        response(running, false, [
          [
            "chipmate_memory_recall",
            {
              status: "completed",
              input: { mode: "digest" },
              title: "ChipMate memory digest: 1 hit",
              output: "",
              metadata: { count: 1 },
            },
          ],
          [
            "bash",
            {
              status: "completed",
              input: { description: "读取变异测试参考文档" },
              title: "读取变异测试参考文档",
              output: "",
            },
          ],
          ...["重复逻辑", "Mull", "CMake", "LLT_ENABLE_COVERAGE", "mull llt ci", "track=duplication"].map(
            (query): [string, ToolPart["state"]] => [
              "chipmate_local_recall",
              {
                status: "completed",
                input: { mode: "search", query },
                title: `Search: "${query}" (${query === "track=duplication" ? "no results" : "5 results"})`,
                output: "",
              },
            ],
          ),
        ]),
        response(completed, true, [
          ["bash", { status: "completed", input: { description: "核对部署条件" }, title: "核对部署条件", output: "" }],
        ]),
      ],
    },
  )
  await page.goto(`/iframe.html?id=${story}&viewMode=story&globals=theme:chipmate-vscode;vscodeTheme:${theme}`)
  await expect(page.getByText("执行记录", { exact: true })).toBeVisible()
}

function messages(page: Page) {
  return page.evaluate(() => (window as typeof window & { __subagentMessages: WebviewMessage[] }).__subagentMessages)
}

test("子智能体折叠、检索分组与打开完整会话", async ({ page }, testInfo) => {
  const errors: string[] = []
  page.on("pageerror", (error) => errors.push(error.message))
  await page.setViewportSize({ width: 520, height: 700 })
  await setup(page)

  const done = page.getByRole("button", { name: "审查 Mull 部署安全", exact: true })
  const active = page.getByRole("button", { name: "审查 Mull 重复逻辑", exact: true })
  await expect(done).toHaveAttribute("aria-expanded", "false")
  await expect(active).toHaveAttribute("aria-expanded", "true")
  await expect(page.getByText("子智能体", { exact: true })).toHaveCount(2)
  await expect(page.locator(".subagent-task__heading:visible")).toHaveCount(1)
  await expect(page.getByText("已完成", { exact: true })).toBeVisible()
  await expect(page.getByText("运行中", { exact: true })).toBeVisible()
  await expect(page.getByText("code 已自动批准", { exact: true })).toBeVisible()
  await expect(page.getByText("1 条命中", { exact: true })).toBeVisible()
  await expect(page.getByText("8 次调用", { exact: true })).toBeVisible()
  expect((await messages(page)).filter((message) => message.type === "syncSession")).toEqual([
    expect.objectContaining({ type: "syncSession", sessionID: running }),
  ])

  const search = page.getByRole("button", { name: "本地检索 6 次" })
  await expect(search).toHaveAttribute("aria-expanded", "true")
  await expect(page.getByText("5 条结果", { exact: true })).toBeVisible()
  await expect(page.getByText("无结果", { exact: true })).toBeVisible()
  await expect(page.getByText("track=duplication", { exact: true })).toBeVisible()
  await testInfo.attach("子智能体默认展开态", {
    body: await page.locator(".vscode-session-turn-assistant").screenshot(),
    contentType: "image/png",
  })
  await search.click()
  await expect(page.getByText("track=duplication", { exact: true })).toBeHidden()
  await search.press("Enter")
  await expect(page.getByText("track=duplication", { exact: true })).toBeVisible()

  await page.getByRole("button", { name: "查看全部 8 次调用" }).click()
  await expect(active).toHaveAttribute("aria-expanded", "true")
  await active.click()
  await expect(active).toHaveAttribute("aria-expanded", "false")
  await done.press("Enter")
  await expect(page.getByText("核对部署条件")).toBeVisible()
  await expect(page.getByText("已加载 1 次调用")).toBeVisible()
  await expect(page.getByRole("button", { name: "查看完整执行记录" })).toBeVisible()
  await done.locator("..").getByRole("button", { name: "打开子智能体会话" }).click()
  await expect(done).toHaveAttribute("aria-expanded", "true")
  const sent = await messages(page)
  expect(sent.filter((message) => message.type === "openSubAgentViewer")).toEqual([
    { type: "openSubAgentViewer", sessionID: running, title: "审查 Mull 重复逻辑" },
    { type: "openSubAgentViewer", sessionID: completed, title: "审查 Mull 部署安全" },
  ])
  expect(sent.filter((message) => message.type === "streamSessionVisible")).toEqual([
    { type: "streamSessionVisible", sessionID: running, visible: true },
    { type: "streamSessionVisible", sessionID: running, visible: false },
    { type: "streamSessionVisible", sessionID: completed, visible: true },
  ])
  expect(errors).toEqual([])
})

test("子智能体在窄栏、放大、长标题和不同主题下可操作", async ({ page }) => {
  await page.setViewportSize({ width: 240, height: 700 })
  for (const theme of ["dark-modern", "light-modern", "hc-black"]) {
    await setup(page, theme)
    await expect(page.getByText("1 条命中", { exact: true })).toBeVisible()
    await page
      .locator(".subagent-task__title")
      .last()
      .evaluate((node) => {
        node.textContent = "审查 Mull 重复逻辑及其与固件持续集成流程中的覆盖率汇总和结果复核之间的关联"
        document.body.style.zoom = "1.25"
      })
    const bounds = await page
      .locator(".subagent-task__header")
      .last()
      .evaluate((node) => {
        const title = node.querySelector(".subagent-task__title")!
        const status = node.querySelector(".subagent-task__status")!
        const open = node.querySelector("button:last-child")!
        return {
          truncated: title.scrollWidth > title.clientWidth,
          titleEnd: title.getBoundingClientRect().right,
          statusStart: status.getBoundingClientRect().left,
          statusEnd: status.getBoundingClientRect().right,
          openStart: open.getBoundingClientRect().left,
          openEnd: open.getBoundingClientRect().right,
          viewport: document.documentElement.clientWidth,
        }
      })
    expect(bounds.truncated).toBe(true)
    expect(bounds.titleEnd).toBeLessThanOrEqual(bounds.statusStart)
    expect(bounds.statusEnd).toBeLessThanOrEqual(bounds.openStart)
    expect(bounds.openEnd).toBeLessThanOrEqual(bounds.viewport)
    const active = page.locator(".subagent-task__trigger").last()
    await active.focus()
    expect(await active.evaluate((node) => node.matches(":focus-visible"))).toBe(true)
    await active.press("Enter")
    await expect(active).toHaveAttribute("aria-expanded", "false")
  }
})
