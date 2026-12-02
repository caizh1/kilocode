import { expect, test, type Page } from "@playwright/test"
import type {
  SessionOwnershipToken,
  SessionSurfaceDraftContent,
  SessionSurfaceKey,
} from "../src/shared/session-surface"

const titles = ["当前会话", "编译问题", "长期工作会话的完整标题，用于验证长文本截断", "开发验证", "文档整理"]
const ids = ["ses_active", "ses_build", "ses_long", "ses_dev", "ses_docs"]
const draft = "sidebar-pending:pin-test"

async function open(
  page: Page,
  view: "sidebar" | "agent-manager",
  tabs: string[],
  theme = "dark-modern",
  worktree: string[] = [],
) {
  await page.addInitScript(
    ({ view, tabs, titles, ids, worktree }) => {
      const key = "pin-test-webview-state"
      const orderKey = "pin-test-agent-manager-state"
      const createdAt = "2026-11-30T00:00:00.000Z"
      const sessions = ids.map((id, index) => ({
        id,
        title: titles[index],
        parentID: null,
        createdAt,
        updatedAt: createdAt,
      }))
      const reply = (data: unknown) => window.postMessage(data, "*")
      const requests: unknown[] = []
      const drafts = new Map<string, { revision: number; content: SessionSurfaceDraftContent }>()
      const saved = () => JSON.parse(sessionStorage.getItem(key) ?? "null")
      const state = () =>
        saved() ?? {
          enterpriseAccountScope: "测试账号",
          sidebarSessionTabIDs: tabs,
          sidebarActiveSessionTabID: tabs[0],
          sidebarSessionTitles: Object.fromEntries(sessions.map(({ id, title }) => [id, title])),
          localSessionIDs: tabs,
        }
      const worktreeId = "worktree-pin-test"
      let managed = [...tabs, ...worktree].map((id) => ({
        id,
        worktreeId: worktree.includes(id) ? worktreeId : null,
        createdAt,
      }))
      const pushAgentState = () =>
        reply({
          type: "agentManager.state",
          worktrees:
            worktree.length > 0
              ? [
                  {
                    id: worktreeId,
                    label: "验收工作树",
                    branch: "codex/pin-test",
                    parentBranch: "develop",
                    path: "/workspace/worktree",
                    createdAt,
                  },
                ]
              : [],
          sessions: managed,
          tabOrder: JSON.parse(sessionStorage.getItem(orderKey) ?? "{}"),
          isGitRepo: true,
        })
      Object.assign(window, {
        pinTestRequests: requests,
        acquireVsCodeApi: () => ({
          getState: state,
          setState: (value: unknown) => sessionStorage.setItem(key, JSON.stringify(value)),
          postMessage: (message: {
            type: string
            key?: SessionSurfaceKey | string
            operationId?: string
            clientSeq?: number
            token?: SessionOwnershipToken
            content?: SessionSurfaceDraftContent
            order?: string[]
            sessionId?: string
            sessionID?: string
            requestId?: string
          }) => {
            requests.push(message)
            switch (message.type) {
              case "enterpriseAuthStatus":
                return reply({
                  type: "enterpriseAuthState",
                  state: { authenticated: true, phase: "ready", accountScope: "测试账号" },
                })
              case "webviewReady":
                if (view === "sidebar")
                  reply({ type: "sessionSurface.bootstrap", kind: "sidebar", surfaceId: "sidebar-1" })
                reply({ type: "ready", workspaceDirectory: "/workspace", vscodeLanguage: "zh" })
                return reply({ type: "sessionsLoaded", sessions })
              case "loadSessions":
                return reply({ type: "sessionsLoaded", sessions })
              case "loadMessages":
                return reply({
                  type: "messagesLoaded",
                  sessionID: message.sessionID,
                  requestId: message.requestId,
                  messages: [],
                })
              case "sessionSurface.active": {
                const target = message.key
                if (!target || typeof target === "string") return
                const saved = drafts.get(target.id)
                const state = {
                  key: target,
                  phase: "sidebar",
                  ownerSurfaceId: "sidebar-1",
                  draftRevision: saved?.revision ?? 0,
                  token: { generation: "测试", surfaceId: "sidebar-1", epoch: 1 },
                }
                const draft = {
                  key: target,
                  schemaVersion: 1,
                  revision: state.draftRevision,
                  updatedAt: 0,
                  content: saved?.content ?? {
                    boxId: `prompt:${target.id}`,
                    text: "",
                    reviewComments: [],
                    images: [],
                    references: [],
                    inputScrollTop: 0,
                  },
                }
                if (message.operationId) {
                  return reply({
                    type: "sessionSurface.binding",
                    operationId: message.operationId,
                    generation: "测试",
                    state,
                    draft,
                  })
                }
                reply({ type: "sessionSurface.state", state })
                return reply({ type: "sessionSurface.draft.snapshot", draft })
              }
              case "sessionSurface.draft.update":
              case "sessionSurface.draft.flush": {
                const target = message.key
                if (!target || typeof target === "string") return
                const stored = drafts.get(target.id)?.revision ?? 0
                const content = message.content
                const revision = content ? stored + 1 : stored
                if (content) drafts.set(target.id, { revision, content })
                return reply({
                  type: "sessionSurface.draft.ack",
                  key: target,
                  clientSeq: message.clientSeq,
                  operationId: message.operationId,
                  token: message.token,
                  draftKind: content ? "write" : "barrier",
                  revision,
                })
              }
              case "agentManager.requestState":
                return pushAgentState()
              case "agentManager.setTabOrder": {
                const orders = JSON.parse(sessionStorage.getItem(orderKey) ?? "{}")
                orders[String(message.key)] = message.order
                return sessionStorage.setItem(orderKey, JSON.stringify(orders))
              }
              case "agentManager.closeSession":
                managed = managed.filter((item) => item.id !== message.sessionId)
                return pushAgentState()
            }
          },
        }),
      })
    },
    { view, tabs, titles, ids, worktree },
  )
  await page.goto(`/iframe.html?id=session-tabs--${view}-pin&viewMode=story&globals=vscodeTheme:${theme}`)
}

const tab = (page: Page, index: number) => page.getByRole("tab", { name: titles[index], exact: true })
const tabIds = (page: Page) =>
  page
    .locator('[role="tablist"] [data-tab-id]')
    .evaluateAll((nodes) => nodes.map((node) => (node as HTMLElement).dataset.tabId))
const pinned = (page: Page) => page.locator('.am-tab-pinned-list [role="tab"]')
const action = (page: Page, name: string) => page.getByRole("menuitem", { name, exact: true })

async function drag(page: Page, from: number, to: number) {
  const source = (await tab(page, from).boundingBox())!
  const target = (await tab(page, to).boundingBox())!
  const y = source.y + source.height / 2
  await page.mouse.move(source.x + source.width / 2, y)
  await page.mouse.down()
  await page.mouse.move(target.x + target.width / 2, y, { steps: 10 })
  await expect(page.locator(".am-tab-dragging")).toHaveCount(1)
  await page.mouse.up()
}

test("侧栏固定后台会话，跨刷新保留并跳过批量关闭", async ({ page }) => {
  await open(page, "sidebar", [...ids.slice(0, 3), draft])
  await expect.poll(() => tabIds(page)).toEqual([...ids.slice(0, 3), draft])
  await tab(page, 2).click({ button: "right" })
  await action(page, "固定标签页").click()
  await expect(pinned(page)).toHaveText(titles[2])
  await expect(tab(page, 0)).toHaveAttribute("aria-selected", "true")
  await expect.poll(() => tabIds(page)).toEqual([ids[2], ...ids.slice(0, 2), draft])
  await page.reload()
  await expect(pinned(page)).toHaveText(titles[2])
  await expect(tab(page, 0)).toHaveAttribute("aria-selected", "true")

  await tab(page, 2).click({ button: "middle" })
  await page.getByRole("button", { name: "显示打开的标签页" }).click()
  const row = page.locator(`[data-slot="list-item"][data-key="${ids[2]}"]`)
  await expect(row.getByRole("img", { name: "已固定标签页" })).toBeVisible()
  await row.press("Delete")
  await expect(row).toBeVisible()
  await page.keyboard.press("Escape")

  await page.locator(`[data-tab-id="${draft}"] [role="tab"]`).click({ button: "right" })
  await expect(action(page, "固定标签页")).toHaveCount(0)
  await page.keyboard.press("Escape")
  await tab(page, 0).click({ button: "right" })
  await action(page, "关闭其他标签页").click()
  await expect.poll(() => tabIds(page)).toEqual([ids[2], ids[0]])
  await tab(page, 2).press("Control+Shift+ArrowRight")
  await expect.poll(() => tabIds(page)).toEqual([ids[2], ids[0]])

  await tab(page, 2).press("Shift+F10")
  await action(page, "取消固定标签页").press("Enter")
  await expect(pinned(page)).toHaveCount(0)
  await expect(tab(page, 2)).toBeFocused()
  await tab(page, 2).click({ button: "middle" })
  await expect.poll(() => tabIds(page)).toEqual([ids[0]])
  await tab(page, 0).press("Shift+F10")
  await action(page, "固定标签页").click()
  await expect(pinned(page)).toHaveText(titles[0])
  await tab(page, 0).click({ button: "right" })
  await action(page, "关闭").click()
  await expect(page.getByRole("tablist")).toHaveCount(0)
  await page.reload()
  await expect(page.getByRole("tablist")).toHaveCount(0)
})

test("标签可在各自区域内拖动，跨区域拖动保留固定状态", async ({ page }) => {
  await open(page, "sidebar", ids.slice(0, 4))
  for (const index of [1, 2]) {
    await tab(page, index).click({ button: "right" })
    await action(page, "固定标签页").click()
  }
  await expect(pinned(page)).toHaveText([titles[1], titles[2]])
  await drag(page, 1, 2)
  await expect(pinned(page)).toHaveText([titles[2], titles[1]])
  await drag(page, 0, 1)
  await expect.poll(() => tabIds(page)).toEqual([ids[2], ids[1], ids[0], ids[3]])
  await page.reload()
  await expect(pinned(page)).toHaveText([titles[2], titles[1]])
})

for (const theme of ["dark-modern", "light-modern"]) {
  test(`窄侧栏缩放后滚动普通标签时固定标签仍可操作 ${theme}`, async ({ page }) => {
    await page.setViewportSize({ width: 220, height: 720 })
    await open(page, "sidebar", ids, theme)
    await tab(page, 2).click({ button: "right" })
    await action(page, "固定标签页").click()
    await expect(pinned(page)).toHaveText(titles[2])
    await page.evaluate(() => {
      document.documentElement.style.zoom = "1.25"
    })
    const scroller = page.locator(".am-tab-regular-wrap .am-tab-list")
    const icon = pinned(page).locator(".codicon-pinned")
    const before = await icon.boundingBox()
    expect(before).not.toBeNull()
    expect(
      await scroller.evaluate((node) => {
        node.scrollLeft = node.scrollWidth
        return node.scrollLeft
      }),
    ).toBeGreaterThan(0)
    expect(await icon.boundingBox()).toEqual(before)
    await icon.click()
    await expect(tab(page, 2)).toHaveAttribute("aria-selected", "true")
    await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(220)
    await tab(page, 2).click({ button: "right" })
    await action(page, "取消固定标签页").click()
    await expect(pinned(page)).toHaveCount(0)
  })
}

test("Agent Manager 固定会话并通过真实标签菜单关闭其他会话", async ({ page }) => {
  await page.setViewportSize({ width: 1000, height: 720 })
  await open(page, "agent-manager", ids.slice(0, 3))
  await expect.poll(() => tabIds(page)).toEqual(ids.slice(0, 3))
  await tab(page, 2).click({ button: "right" })
  await action(page, "固定标签页").click()
  await tab(page, 1).click({ button: "right" })
  await action(page, "固定标签页").click()
  await expect.poll(() => tabIds(page)).toEqual([ids[2], ids[1], ids[0]])
  await page.reload()
  await expect(pinned(page)).toHaveText([titles[2], titles[1]])
  await tab(page, 1).click({ button: "right" })
  await action(page, "关闭其他标签页").click()
  await expect.poll(() => tabIds(page)).toEqual([ids[2], ids[1]])
  const closed = await page.evaluate(() =>
    (window as unknown as { pinTestRequests: Array<{ type: string; sessionId?: string }> }).pinTestRequests
      .filter((message) => message.type === "agentManager.closeSession")
      .map((message) => message.sessionId),
  )
  expect(closed).toEqual([ids[0]])
})

test("Agent Manager 工作树固定状态按会话恢复", async ({ page }) => {
  await page.setViewportSize({ width: 1000, height: 720 })
  await open(page, "agent-manager", ids.slice(0, 2), "dark-modern", ids.slice(2))
  await expect.poll(() => tabIds(page)).toEqual(ids.slice(0, 2))
  const worktree = page.getByText("验收工作树", { exact: true })
  await worktree.click()
  await expect.poll(() => tabIds(page)).toEqual(ids.slice(2))
  await tab(page, 4).click({ button: "right" })
  await action(page, "固定标签页").click()
  await expect(pinned(page)).toHaveText(titles[4])
  await page.reload()
  await expect.poll(() => tabIds(page)).toEqual(ids.slice(0, 2))
  await expect(pinned(page)).toHaveCount(0)
  await worktree.click()
  await expect(pinned(page)).toHaveText(titles[4])
})
