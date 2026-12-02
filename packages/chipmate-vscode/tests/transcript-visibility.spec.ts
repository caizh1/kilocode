import { expect, test, type Locator, type Page } from "@playwright/test"
import type { ExtensionMessage, Message, WebviewMessage } from "../webview-ui/src/types/messages"

const listSelector = ".message-list"
const recent = 80

async function open(page: Page, compact: boolean) {
  const width = compact ? 320 : 420
  const total = compact ? 120 : 30
  const theme = compact ? "light-modern" : "dark-modern"
  await page.addInitScript(
    ({ total, recent }) => {
      const id = "selection-session"
      const date = new Date(0).toISOString()
      const key = (index: number) => `history-${String(index).padStart(3, "0")}`
      const messages: Message[] = Array.from({ length: total }, (_, index) => {
        const user = index % 2 === 0
        const messageID = key(index)
        const text = user
          ? `历史提问 ${index}`
          : Array.from(
              { length: 12 },
              (_, paragraph) => `历史回答 ${index} 的第 ${paragraph + 1} 段，用来核对返回后的阅读位置。`,
            ).join("\n\n")
        return {
          id: messageID,
          sessionID: id,
          role: user ? "user" : "assistant",
          createdAt: new Date(index).toISOString(),
          time: user ? { created: index } : { created: index, completed: index + 1 },
          ...(user ? {} : { parentID: key(index - 1), agent: "code" }),
          parts: [{ type: "text", id: `part-${index}`, sessionID: id, messageID, text }],
        }
      })
      const session = { id, title: "空闲会话", createdAt: date, updatedAt: date }
      const reply = (data: ExtensionMessage) => window.postMessage(data, "*")
      let generation = 0
      let reads = 0
      window.addEventListener("message", ({ data }: MessageEvent<ExtensionMessage>) => {
        if (data?.type === "messagesLoaded") document.documentElement.dataset.historyReads = String(++reads)
        if (data?.type === "historyBudget") document.documentElement.dataset.historyVisible = String(data.visible)
      })
      Object.assign(window, {
        acquireVsCodeApi: () => ({
          getState: () => undefined,
          setState: () => {},
          postMessage(message: WebviewMessage) {
            if (message.type === "webviewReady")
              window.postMessage({ type: "ready", workspaceDirectory: "/project" }, "*")
            if (message.type === "loadSessions")
              reply({ type: "sessionsLoaded", sessions: [session], requestId: message.requestId })
            if (message.type === "releaseSessionCache") generation = message.generation
            if (message.type !== "loadMessages") return
            const boundary = message.before ? JSON.parse(atob(message.before)).id : undefined
            const end = boundary ? messages.findIndex((item) => item.id === boundary) : messages.length
            const start = Math.max(0, end - recent)
            reply({
              type: "messagesLoaded",
              sessionID: id,
              mode: message.mode === "focus" ? "reconcile" : message.mode,
              messages: messages.slice(start, end),
              cursor: start > 0 ? btoa(JSON.stringify({ id: key(start), time: start })) : undefined,
              hasMore: start > 0,
              requestId: message.requestId,
              generation,
            })
          },
        }),
      })
    },
    { total, recent },
  )

  // 侧栏失去布局锚点时复现 VS Code 的小视口。另一种主机保持 Webview 尺寸。
  await page.route("**/transcript-visibility", (route) =>
    route.fulfill({
      contentType: "text/html; charset=utf-8",
      body: `<!doctype html><meta charset="utf-8"><style>
      body { margin: 0 }
      nav { height: 32px }
      #anchor { anchor-name: --sidebar; width: ${width}px; height: calc(100vh - 32px) }
      #panel { position: fixed; overflow: hidden; ${
        compact
          ? "position-anchor: --sidebar; left: anchor(left); top: anchor(top); width: anchor-size(width); height: anchor-size(height)"
          : `left: 0; top: 32px; width: ${width}px; height: calc(100vh - 32px)`
      } }
      iframe { display: block; border: 0; width: 100%; height: 100% }
    </style>
    <nav><button onclick="show(false)">资源管理器</button> <input aria-label="文件编辑器"> <button onclick="show(true)">ChipMate</button></nav>
    <div id="anchor"></div><div id="panel"><iframe id="chat" src="/iframe.html?id=chat-answer-selection--default&amp;viewMode=story&amp;globals=vscodeTheme:${theme}"></iframe></div>
    <script>
      function show(visible) {
        document.querySelector('#anchor').hidden = !visible
        document.querySelector('#panel').style.visibility = visible ? 'visible' : 'hidden'
        document.querySelector('#chat').contentWindow.postMessage({ type: 'historyBudget', visible, bytes: 64 * 1024 * 1024 }, '*')
      }
    </script>`,
    }),
  )
  await page.goto("/transcript-visibility")
  const frame = await (await page.locator("#chat").elementHandle())!.contentFrame()
  const list = frame!.locator(listSelector)
  await list.waitFor()
  await frame!.addStyleTag({
    content: `#storybook-root { height: 100vh; display: flex; flex-direction: column }
    #storybook-root > .chat-view { flex: 1; min-height: 0 }`,
  })
  return { list, total, frame: frame! }
}

function position(list: Locator) {
  return list.evaluate((element) => {
    const top = element.getBoundingClientRect().top
    const row = [...element.querySelectorAll<HTMLElement>("[data-row-key]")].find(
      (item) => {
        const box = item.getBoundingClientRect()
        return box.top <= top + 1 && box.bottom > top + 1
      },
    )
    return { key: row?.dataset.rowKey, offset: (row?.getBoundingClientRect().top ?? top) - top }
  })
}

test.use({ viewport: { width: 880, height: 750 } })

for (const compact of [false, true]) {
  test(compact ? "窄侧栏缩小后回到已加载的旧页" : "侧栏保持尺寸时回到原来的阅读位置", async ({ page }) => {
    const { list, total, frame } = await open(page, compact)
    const turns = list.locator(".message-list-turns")
    const down = frame.locator(".scroll-to-bottom-button")
    await expect(turns).toHaveAttribute("data-loaded-messages", String(Math.min(total, recent)))
    await expect.poll(() => list.evaluate((element) => element.scrollTop)).toBeGreaterThan(1800)
    await list.hover()
    await page.mouse.wheel(0, -1700)
    await expect(down).toBeVisible()
    if (compact) {
      await list.evaluate((element) => {
        element.scrollTop = 0
      })
      await expect(turns).toHaveAttribute("data-loaded-messages", String(total))
      await list.evaluate((element) => {
        element.scrollTop = 1700
      })
      await expect.poll(async () => (await position(list)).key).toMatch(/^history-0[0-3]\d:/)
    }
    const before = await position(list)
    expect(before.key).toBeDefined()

    await page.getByRole("button", { name: "资源管理器" }).click()
    await expect(frame.locator("html")).toHaveAttribute("data-history-visible", "false")
    await page.keyboard.press("Tab")
    await expect(page.getByRole("textbox", { name: "文件编辑器" })).toBeFocused()
    await page.getByRole("button", { name: "ChipMate" }).click()
    await expect(frame.locator("html")).toHaveAttribute("data-history-reads", compact ? "3" : "2")
    await expect.poll(async () => (await position(list)).key).toBe(before.key)
    await expect.poll(async () => Math.abs((await position(list)).offset - before.offset)).toBeLessThanOrEqual(2)
    await expect(turns).toHaveAttribute("data-loaded-messages", String(total))
    await expect(down).toBeVisible()

    await down.click()
    await expect
      .poll(() => list.evaluate((element) => element.scrollHeight - element.clientHeight - element.scrollTop))
      .toBeLessThan(2)
  })
}
