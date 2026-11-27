import { expect, test, type Page } from "@playwright/test"
import type { WebviewMessage } from "../webview-ui/src/types/messages"

const session = "ses_qa_ordered_list"

async function selectSession(page: Page, id: string) {
  await page.evaluate((id) => window.dispatchEvent(new CustomEvent("验收选择会话", { detail: id })), id)
}

async function openQa(page: Page, width = 420, theme = "dark-modern") {
  const sent: WebviewMessage[] = []
  await page.exposeFunction("recordQaSend", (message: WebviewMessage) => sent.push(message))
  await page.addInitScript(() => {
    const receive = (data: unknown) => window.dispatchEvent(new MessageEvent("message", { data }))
    Object.assign(window, {
      acquireVsCodeApi: () => ({
        getState: () => undefined,
        setState: () => {},
        postMessage: (message: WebviewMessage) => {
          if (message.type === "loadMessages") {
            queueMicrotask(() =>
              receive({ type: "messagesLoaded", sessionID: message.sessionID, mode: "replace", messages: [] }),
            )
          }
          if (message.type === "requestFileSearch") {
            queueMicrotask(() =>
              receive({
                type: "fileSearchResult",
                requestId: message.requestId,
                dir: "/project",
                paths: ["src/item.ts"],
              }),
            )
          }
          if (message.type === "sendMessage") Reflect.get(window, "recordQaSend")(message)
        },
      }),
    })
  })
  await page.setViewportSize({ width, height: 720 })
  const scheme = theme === "light-modern" ? "light" : "dark"
  await page.goto(
    `/iframe.html?id=chat-spec-execution--terminal&viewMode=story&globals=colorScheme:${scheme};theme:chipmate-vscode;vscodeTheme:${theme}`,
  )
  const input = page.locator('[data-ui="qa-composer-input"] textarea')
  await expect(input).toBeVisible()
  await page.evaluate(() => {
    window.dispatchEvent(new MessageEvent("message", { data: { type: "connectionState", state: "connected" } }))
  })
  await selectSession(page, session)
  return { input, sent }
}

test("十项清单无需手输后九个编号，续号可撤销且草稿仍可直接发送", async ({ page }) => {
  const { input, sent } = await openQa(page)
  const first = "1. 验收第 1 项"
  await input.fill(first)
  await input.press("Shift+Enter")
  await expect(input).toHaveValue(`${first}\n2. `)
  await input.press("ControlOrMeta+z")
  await expect(input).toHaveValue(first)
  await input.press("ControlOrMeta+Shift+z")
  await expect(input).toHaveValue(`${first}\n2. `)

  for (let number = 2; number <= 10; number++) {
    if (number !== 2) await input.press("Shift+Enter")
    await page.keyboard.insertText(`验收第 ${number} 项`)
  }
  const list = Array.from({ length: 10 }, (_, i) => `${i + 1}. 验收第 ${i + 1} 项`).join("\n")
  await expect(input).toHaveValue(list)
  await input.press("Shift+Enter")
  await expect(input).toHaveValue(`${list}\n11. `)
  await input.press("Shift+Enter")
  await expect(input).toHaveValue(`${list}\n`)
  expect(sent).toHaveLength(0)

  await selectSession(page, "ses_qa_other")
  await expect(input).toHaveValue("")
  await selectSession(page, session)
  await expect(input).toHaveValue(`${list}\n`)
  await input.press("Enter")
  await expect
    .poll(() => sent)
    .toEqual([expect.objectContaining({ type: "sendMessage", sessionID: session, text: list })])
  await expect(input).toHaveValue("")
  await expect(page.locator(".message-list")).toContainText("验收第 10 项")
  expect(sent).toHaveLength(1)
})

test("窄侧栏续号保持光标和滚动同步，普通换行和输入法按键维持原行为", async ({ page }) => {
  const { input, sent } = await openQa(page, 260, "light-modern")
  await page.evaluate(() => {
    document.body.style.zoom = "1.5"
  })
  const long = `9、${"需要自动换行的较长正文。".repeat(55)}`
  await input.fill(long)
  await input.press("Shift+Enter")
  const continued = `${long}\n10、`
  await expect(input).toHaveValue(continued)
  await expect(input).toBeFocused()
  await expect
    .poll(() =>
      input.evaluate((element: HTMLTextAreaElement) => {
        const overlay = element.parentElement!.querySelector(".prompt-input-highlight-overlay")!
        const node = overlay.querySelector("span")!.firstChild as Text
        const marker = document.createRange()
        marker.setStart(node, node.length - 3)
        marker.setEnd(node, node.length)
        const { top, bottom } = marker.getBoundingClientRect()
        const box = element.getBoundingClientRect()
        return {
          caret: element.selectionStart,
          markerVisible: top >= box.top && bottom <= box.bottom,
          aligned: Math.abs(element.scrollTop - overlay.scrollTop) <= 1,
        }
      }),
    )
    .toEqual({ caret: continued.length, markerVisible: true, aligned: true })

  await input.fill("普通文本")
  await input.press("Shift+Enter")
  await expect(input).toHaveValue("普通文本\n")
  await input.fill("1. 左右")
  await input.evaluate((element: HTMLTextAreaElement) => element.setSelectionRange(4, 5))
  await input.press("Shift+Enter")
  await expect(input).toHaveValue("1. 左\n")
  await input.fill("8) 中文输入")
  for (const event of [{ isComposing: true }, { keyCode: 229 }]) {
    await input.dispatchEvent("keydown", { key: "Enter", shiftKey: true, ...event })
    await expect(input).toHaveValue("8) 中文输入")
  }
  await input.press("Shift+Enter")
  await expect(input).toHaveValue("8) 中文输入\n9) ")
  await input.fill("8) @src")
  await expect(page.locator(".file-mention-item").filter({ hasText: "item.ts" })).toBeVisible()
  await input.press("Shift+Enter")
  await expect(input).toHaveValue("8) @src/item.ts ")
  expect(sent).toHaveLength(0)
})
