import { expect, test, type Locator, type Page } from "@playwright/test"

const sessionID = "story-session"
const quote = "引用第一行。\n\n引用第二行。"

async function select(start: Locator, endText: string) {
  return start.evaluate((first, end) => {
    const last = [...first.parentElement!.children].find((node) => node.textContent === end)!
    const range = document.createRange()
    range.setStart(first.firstChild!, 0)
    range.setEnd(last.firstChild!, last.textContent!.length)
    const selection = window.getSelection()!
    selection.removeAllRanges()
    selection.addRange(range)
    first.dispatchEvent(new MouseEvent("mouseup", { bubbles: true }))
    const rect = range.getClientRects()[0]!
    return { x: (rect.left + rect.right) / 2, y: (rect.top + rect.bottom) / 2 }
  }, endText)
}

async function post(page: Page, data: unknown) {
  await page.evaluate((message) => window.dispatchEvent(new MessageEvent("message", { data: message })), data)
}

for (const width of [240, 850]) {
  test("主会话保留引用按钮，原生右键请求只消费一次并绑定原会话（" + width + "px）", async ({ page }) => {
    await page.addInitScript(() => {
      const requests: unknown[] = []
      window.addEventListener("contextmenu", (event) => {
        const element = event.target instanceof Element ? event.target.closest("[data-vscode-context]") : null
        Object.assign(window, { 原生菜单上下文: event.defaultPrevented ? null : element?.getAttribute("data-vscode-context") })
      })
      Object.assign(window, {
        侧聊验收请求: requests,
        acquireVsCodeApi: () => ({ postMessage: (m: unknown) => requests.push(m), getState: () => undefined, setState: () => {} }),
      })
    })
    await page.setViewportSize({ width, height: 800 })
    await page.goto("/iframe.html?id=chat-session-surface--side-chat-host&viewMode=story")
    const transcript = page.locator(".message-list-container")
    const input = page.locator("textarea.prompt-input")
    const first = transcript.getByText("引用第一行。", { exact: true })
    const outside = transcript.getByText("选区外的文字。", { exact: true })
    const user = transcript.getByText("主会话问题。", { exact: true })
    const button = page.getByRole("button", { name: "在侧聊中提问", exact: true })
    const openings = () => page.evaluate(() =>
      (window as unknown as { 侧聊验收请求: Array<{ type: string }> }).侧聊验收请求.filter((m) => m.type === "sideChat.open"))
    const activate = (requestID: string) => post(page, { type: "sideChat.openSelection", requestID })
    const rightClick = async () => {
      const point = await select(first, "引用第二行。")
      await page.mouse.click(point.x, point.y, { button: "right" })
      const context = JSON.parse((await transcript.getAttribute("data-vscode-context"))!)
      expect(context).toEqual({ chipmateSideChatSurfaceID: "sidebar", chipmateSideChatRequestID: expect.any(String), chipmateCanAddSelection: true })
      expect(await page.evaluate(() => (window as unknown as { 原生菜单上下文?: string }).原生菜单上下文)).toBe(JSON.stringify(context))
      return context.chipmateSideChatRequestID as string
    }
    await expect(input).toBeVisible()
    await post(page, { type: "connectionState", state: "connected" })
    const message = (id: string, role: "user" | "assistant", text: string) => ({
      id, sessionID, role, ...(role === "assistant" ? { parentID: "user-menu" } : {}),
      createdAt: new Date(role === "user" ? 1 : 3).toISOString(), time: { created: role === "user" ? 1 : 2, completed: 3 },
      parts: [{ id: id + "-text", type: "text", text }],
    })
    await post(page, { type: "messagesLoaded", sessionID, mode: "replace", messages: [
      message("user-menu", "user", "主会话问题。"), message("assistant-menu", "assistant", quote + "\n\n选区外的文字。"),
    ] })
    await expect(first).toBeVisible()
    await input.fill("主会话里还没发送的草稿")
    await first.click({ button: "right" })
    expect(await transcript.getAttribute("data-vscode-context")).toBeNull()
    await select(first, "引用第二行。")
    await expect(button).toBeVisible()
    await outside.click({ button: "right" })
    expect(await transcript.getAttribute("data-vscode-context")).toBeNull()
    await user.evaluate((element) => window.getSelection()!.selectAllChildren(element))
    await user.click({ button: "right" })
    expect(await transcript.getAttribute("data-vscode-context")).toBeNull()

    const dismissed = await rightClick()
    await page.keyboard.press("Escape")
    expect(await openings()).toEqual([])
    const accepted = await rightClick()
    await activate(dismissed)
    expect(await openings()).toEqual([])
    await activate(accepted)
    await activate(accepted)
    await expect.poll(openings).toEqual([{ type: "sideChat.open", sessionID, selection: quote }])
    expect(await transcript.getAttribute("data-vscode-context")).toBeNull()
    await expect(input).toHaveValue("主会话里还没发送的草稿")

    await post(page, { type: "sideChat.opened", sessionID })
    await select(first, "引用第二行。")
    await button.click()
    await expect.poll(openings).toHaveLength(2)
    expect((await openings())[1]).toMatchObject({ sessionID, selection: quote })
    await post(page, { type: "sideChat.opened", sessionID })
    const annotation = await rightClick()
    await post(page, { type: "sideChat.addSelection", requestID: annotation })
    await expect(page.locator(".chat-input .text-selection-attachment")).toContainText("引用第一行。")
    expect(await openings()).toHaveLength(2)
    const stale = await rightClick()
    await post(page, { type: "sessionSurface.select", key: { kind: "session", id: "other-session" } })
    await expect(input).toHaveCount(0)
    expect(await transcript.getAttribute("data-vscode-context")).toBeNull()
    await activate(stale)
    await first.click({ button: "right" })
    expect(await transcript.getAttribute("data-vscode-context")).toBeNull()
    expect(await openings()).toHaveLength(2)
  })
}
