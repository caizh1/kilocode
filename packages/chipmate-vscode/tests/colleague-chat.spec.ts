import { expect, test, type Page } from "@playwright/test"
import type { ColleagueMessage, ColleagueRequest } from "../src/shared/colleague-messaging"
import type { SessionSurfaceWebviewMessage } from "../src/shared/session-surface"

async function load(page: Page, width: number, incoming = false, navigation = false) {
  await page.setViewportSize({ width, height: 700 })
  await page.addInitScript(({ incoming, navigation }) => {
    const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jV1kAAAAASUVORK5CYII="
    const recipient = { id: "peer", name: "王芳", username: "wangfang" }
    const created = Date.now()
    let version = 1
    let read = 0
    let marked = 0
    let focused = !incoming
    if (incoming) document.hasFocus = () => focused
    let prepared = ""
    const messages: ColleagueMessage[] = [
      { id: 1, mine: !incoming, request: "first", kind: "text", body: "我把排查记录发你了。", created, expires: null, revoked: null },
    ]
    const waiters = new Set<() => void>()
    const requests: ColleagueRequest[] = []
    const sessionID = "ses_original"
    let saved: unknown = navigation
      ? { sidebarSessionTabIDs: [sessionID], sidebarActiveSessionTabID: sessionID }
      : undefined
    Object.assign(window, {
      chatRequests: requests,
      colleagueSetFocus(value: boolean) {
        focused = value
        window.dispatchEvent(new Event(value ? "focus" : "blur"))
      },
      colleagueReadThrough(value: number) {
        read = value
        version++
        for (const wake of waiters) wake()
        waiters.clear()
      },
      acquireVsCodeApi: () => ({
        getState: () => saved,
        setState: (value: unknown) => { saved = value },
        postMessage: (event: ColleagueRequest | SessionSurfaceWebviewMessage |
          { type: "captureDesktop"; id: string } | { type: "enterpriseAuthStatus" } | { type: "loadMessages"; sessionID: string; requestId?: string }) => {
          if (event.type === "captureDesktop") return window.postMessage({type:"captureResult", id:event.id, image:png})
          if (event.type === "enterpriseAuthStatus") {
            window.postMessage({ type: "enterpriseAuthState", state: {
              authenticated: true, phase: "ready", name: "验收账号", accountScope: "验收账号",
            } })
            return
          }
          if (event.type === "sessionSurface.active") {
            const state = { key: event.key, phase: "sidebar", draftRevision: 0,
              token: { generation: "验收", surfaceId: "sidebar-1", epoch: 1 } }
            const draft = { key: event.key, schemaVersion: 1, revision: 0, updatedAt: created,
              content: { text: "", boxId: "sidebar:new-task", reviewComments: [], images: [], references: [], inputScrollTop: 0 } }
            if (event.operationId) {
              window.postMessage({ type: "sessionSurface.binding", operationId: event.operationId, generation: "验收", state, draft })
            } else {
              window.postMessage({ type: "sessionSurface.state", state })
              window.postMessage({ type: "sessionSurface.draft.snapshot", draft })
            }
            return
          }
          if (event.type === "loadMessages") {
            window.postMessage({
              type: "messagesLoaded", sessionID: event.sessionID, requestId: event.requestId, mode: "replace",
              messages: [{ id: "msg_original", role: "user", sessionID: event.sessionID, createdAt: new Date(created).toISOString(),
                parts: [{ id: "prt_original", type: "text", text: "会话中的上一轮问题" }] }],
            })
            return
          }
          if (event.type !== "colleagueRequest") return
          requests.push(event)
          const reply = (value: unknown) =>
            queueMicrotask(() => window.dispatchEvent(new MessageEvent("message", {
              data: { type: "colleagueResponse", id: event.id, ok: true, value },
            })))
          switch (event.action) {
            case "inbox":
              return reply({ unread: incoming && !marked ? 1 : 0, version: String(version), rows: [
                { ...recipient, unread: incoming && !marked ? 1 : 0, readByPeerThrough: read, kind: "text", body: messages[0].body, created },
              ] })
            case "read":
              marked = event.through
              return reply(undefined)
            case "updates":
              if (event.version !== String(version)) return reply({ version: String(version) })
              waiters.add(() => reply({ version: String(version) }))
              return
            case "prepare":
              prepared = event.sessionID
              return reply({ draft: prepared, archive: { id: prepared, title: "归档核对", bytes: 1024 } })
            case "page":
              return reply({ sections: [], entries: [], next: null })
            case "share": {
              const message: ColleagueMessage = {
                id: 2, mine: true, request: prepared, kind: "share", body: "归档核对", created,
                expires: created + 60_000, revoked: null,
              }
              messages.push(message)
              return reply(message)
            }
            case "messages":
              return reply(messages.filter((row) => !event.after || row.id > event.after))
            case "image": return reply({image:png})
            case "send":
              return reply({
                id: 3, mine: true, request: event.request, kind: "text", body: event.text, created,
                image: !!event.image, expires: event.image ? created + 30 * 86400000 : null, revoked: null,
              })
            default:
              return reply(undefined)
          }
        },
      }),
    })
  }, { incoming, navigation })
  const story = navigation ? "navigation" : "default"
  await page.goto(`/iframe.html?id=chat-colleague--${story}&viewMode=story&globals=vscodeTheme:dark-modern`)
  if (navigation) return page.locator("textarea.prompt-input")
  await page.getByRole("button", { name: /王芳.*wangfang/u }).click()
  return page.getByRole("textbox", { name: /发给 王芳/u })
}

test("在私聊中用 @ 查找整个会话范围，确认才发送，保留前后文字", async ({ page }, info) => {
  const input = await load(page, 254)
  const options = page.getByRole("option")
  await input.fill("@")
  await expect(options).toHaveCount(5)
  await expect(options.first()).toContainText("fixture0001".slice(-8))
  await input.press("ArrowDown")
  await expect(options.nth(1)).toHaveAttribute("aria-selected", "true")
  await page.screenshot({ path: info.outputPath("colleague-session-mention.png") })
  await input.press("Escape")
  await expect(options).toHaveCount(0)
  const text = "请看看 @归档  后面还有文字"
  await input.fill(text)
  const caret = text.indexOf("  ")
  await input.press("Home")
  for (let count = 0; count < caret; count++) await input.press("ArrowRight")
  await expect(options).toHaveCount(1)
  await expect(options.first()).toContainText("归档核对")
  await input.press("Enter")
  const preview = page.getByRole("heading", { name: "分享给同事", exact: true })
  await expect(preview).toBeVisible()
  await expect(page.getByText("收件人 王芳 · wangfang", { exact: true })).toBeVisible()
  await expect(page.locator(".colleague-share-card")).toHaveCount(0)
  await page.getByRole("button", { name: "取消", exact: true }).click()
  await expect(preview).toHaveCount(0)
  await expect(input).toHaveValue(text)
  await expect(input).toBeFocused()
  expect(await input.evaluate((el: HTMLTextAreaElement) => el.selectionStart)).toBe(caret)
  await input.press("ArrowLeft")
  await input.press("ArrowRight")
  await options.first().click()
  await page.getByRole("button", { name: "确认分享", exact: true }).click()
  await expect(page.getByRole("status").filter({ hasText: "已发给 王芳" })).toBeVisible()
  await page.getByRole("button", { name: "完成", exact: true }).click()
  await expect(page.locator(".colleague-share-card")).toHaveCount(1)
  await expect(input).toHaveValue("请看看   后面还有文字")
  const card = page.locator(".colleague-message").filter({ hasText: "归档核对" })
  await expect(card).toContainText("已发送")
  await page.evaluate(() => (window as unknown as { colleagueReadThrough: (id: number) => void }).colleagueReadThrough(2))
  await expect(card).toContainText("已读")
  await page.screenshot({ path: info.outputPath("colleague-read-receipt.png") })
  const shares = await page.evaluate(() =>
    (window as unknown as { chatRequests: ColleagueRequest[] }).chatRequests.filter((event) => event.action === "share"),
  )
  expect(shares).toHaveLength(1)
  expect(shares[0]).toMatchObject({ draft: "ses_fixture0006", peer: "peer" })
})

test("私聊页可以一步返回原 AI 会话，保留原输入框草稿", async ({ page }, info) => {
  const prompt = await load(page, 170, false, true)
  await expect(page.locator(".enterprise-shell")).toBeVisible()
  const updates = (messages: unknown[]) => page.evaluate((items) => items.forEach((item) => window.postMessage(item)), messages)
  const session = { id: "ses_original", title: "验收中的 AI 会话", createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() }
  await updates([
    { type: "ready", workspaceDirectory: "/验收", vscodeLanguage: "zh-cn" },
    { type: "sessionsLoaded", sessions: [session] },
    { type: "sessionSurface.bootstrap", kind: "sidebar", surfaceId: "sidebar-1" },
  ])
  await expect(prompt).toBeVisible()
  await expect(page.getByText("会话中的上一轮问题", { exact: true })).toBeVisible()
  await prompt.fill("进入私聊前，AI 输入框里已有的草稿")
  await updates([{ type: "colleagueOpen" }])
  const contact = page.getByRole("button", { name: /王芳.*wangfang/u })
  await contact.click()
  await expect(prompt).toBeHidden()
  await page.getByRole("button", { name: "返回私聊列表", exact: true }).click()
  await expect(contact).toBeVisible()
  await contact.click()
  const back = page.getByRole("button", { name: "返回 AI 会话", exact: true })
  await expect(back).toBeInViewport()
  await page.locator(".colleague-heading").screenshot({ path: info.outputPath("return-to-ai.png") })
  await back.click()
  await expect(page.getByText("会话中的上一轮问题", { exact: true })).toBeVisible()
  await expect(prompt).toHaveValue("进入私聊前，AI 输入框里已有的草稿")
  await expect(back).toBeHidden()
})

test("前台实际显示消息后才上报已读", async ({ page }) => {
  await load(page, 420, true)
  await expect(page.getByText("我把排查记录发你了。", { exact: true })).toBeVisible()
  const receipts = () => page.evaluate(() =>
    (window as unknown as { chatRequests: ColleagueRequest[] }).chatRequests.filter((event) => event.action === "read"),
  )
  expect(await receipts()).toHaveLength(0)
  await page.evaluate(() =>
    (window as unknown as { colleagueSetFocus: (focused: boolean) => void }).colleagueSetFocus(true),
  )
  await expect.poll(receipts).toMatchObject([{ action: "read", peer: "peer", through: 1 }])
})

test("已读位置更新后，自己的消息显示回执，窄栏可正常发送普通文字", async ({ page }) => {
  const input = await load(page, 170)
  const row = page.locator(".colleague-message").filter({ hasText: "我把排查记录发你了。" })
  await expect(row).toContainText("已发送")
  await page.evaluate(() => (window as unknown as { colleagueReadThrough: (id: number) => void }).colleagueReadThrough(1))
  await expect(row).toContainText("已读")
  await input.fill("发到 qa@example.com")
  await expect(page.getByRole("listbox", { name: "分享 AI 会话" })).toHaveCount(0)
  await input.press("Enter")
  const sent = page.locator(".colleague-message").filter({ hasText: "发到 qa@example.com" })
  await expect(sent).toContainText("已发送")
  await expect(input).toBeEmpty()
})

test("截图先回到原私聊草稿，支持移除、纯图发送和查看", async ({page}) => {
  await page.addInitScript(() => Object.defineProperty(navigator,"userAgent",{value:"Windows"}))
  await load(page,320)
  const capture = page.getByRole("button",{name:"截图并标注",exact:true})
  await capture.click()
  await expect(page.getByAltText("待发送截图")).toBeVisible()
  await page.getByRole("button",{name:"移除",exact:true}).click()
  await expect(page.getByRole("button",{name:"发送",exact:true})).toBeDisabled()
  await capture.click()
  await page.getByRole("button",{name:"发送",exact:true}).click()
  await expect(page.getByAltText("聊天截图")).toBeVisible()
  await page.getByRole("button",{name:"查看截图"}).click()
  await expect(page.getByRole("dialog",{name:"截图原图"})).toBeVisible()
  await page.getByRole("button",{name:"关闭原图"}).click()
  const sent = await page.evaluate(() =>
    (window as unknown as {chatRequests: ColleagueRequest[]}).chatRequests.filter(row => row.action === "send"))
  expect(sent).toHaveLength(1)
  expect(sent[0]).toMatchObject({peer:"peer",text:"",image:expect.stringMatching(/^iVBOR/)})
})

test("AI 截图进入当前图片草稿，文字模型拦截发送并保留草稿", async ({ page }) => {
  await page.addInitScript(() => Object.defineProperty(navigator, "userAgent", {value:"Windows"}))
  const prompt = await load(page, 420, false, true)
  await expect(page.locator(".enterprise-shell")).toBeVisible()
  await page.evaluate(() => {
    const now = new Date().toISOString()
    for (const message of [
      {type:"ready",workspaceDirectory:"/验收",vscodeLanguage:"zh-cn"},
      {type:"sessionsLoaded",sessions:[{id:"ses_original",title:"截图验收",createdAt:now,updatedAt:now}]},
      {type:"sessionSurface.bootstrap",kind:"sidebar",surfaceId:"sidebar-1"},
      {type:"providersLoaded",providers:{qa:{id:"qa",name:"验收",models:{text:{id:"text",name:"文字模型",capabilities:{input:{image:false}}}}}},
        connected:["qa"],defaults:{qa:"text"},defaultSelection:{providerID:"qa",modelID:"text"},authStates:{},authMethods:{}},
    ]) window.postMessage(message)
  })
  await expect(prompt).toBeVisible()
  await prompt.fill("请看箭头")
  await page.getByRole("button",{name:"截图并标注",exact:true}).click()
  await expect(page.locator(".image-attachment")).toHaveCount(1)
  await prompt.press("Enter")
  await expect(page.getByText("当前模型不支持图片",{exact:true})).toBeVisible()
  await expect(prompt).toHaveValue("请看箭头")
  await expect(page.locator(".image-attachment")).toHaveCount(1)
})
