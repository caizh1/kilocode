import { expect, test } from "@playwright/test"

const sessionID = "selection-session"
const messageID = "answer-width"
const partID = "part-width"
const history = Array.from({ length: 240 }, (_, index) => `历史段落 ${index + 1}，包含**完整结果**。\n\n`).join("")

for (const busy of [false, true]) {
  test(`连续改变宽度时，${busy ? "输出中的" : "空闲的"}长对话保持响应`, async ({ page }) => {
    await page.addInitScript(
      ({ busy, sessionID, messageID, partID, history }) => {
        const post = (data: unknown) => window.postMessage(data, "*")
        const user = "question-width"
        const part = { type: "text", id: partID, messageID, sessionID, text: history + "正在核对" }
        Object.assign(window, {
          acquireVsCodeApi: () => ({
            getState: () => undefined,
            setState: () => {},
            postMessage(message: { type: string }) {
              if (message.type === "webviewReady") {
                post({ type: "ready", workspaceDirectory: "/project" })
                post({ type: "sessionsLoaded", sessions: [{ id: sessionID, title: "长回答", directory: "/project" }] })
              }
              if (message.type !== "loadMessages") return
              post({
                type: "messagesLoaded",
                sessionID,
                mode: "replace",
                hasMore: false,
                messages: [
                  {
                    id: user,
                    sessionID,
                    role: "user",
                    time: { created: 1000 },
                    parts: [{ type: "text", id: "question-part", sessionID, messageID: user, text: "核对测试结果" }],
                  },
                  {
                    id: messageID,
                    sessionID,
                    role: "assistant",
                    parentID: user,
                    agent: "code",
                    providerID: "selection-test",
                    modelID: "selection-model",
                    time: busy ? { created: 2000 } : { created: 2000, completed: 3000 },
                    parts: [part],
                  },
                ],
              })
              post({ type: "sessionStatus", sessionID, status: busy ? "busy" : "idle" })
              if (busy) post({ type: "sessionQueue", sessionID, active: user, queued: [], revision: 1 })
            },
          }),
        })
      },
      { busy, sessionID, messageID, partID, history },
    )

    // 此聊天夹具使用真实的 SessionProvider，从扩展消息入口接收历史和增量。
    await page.goto("/iframe.html?id=chat-answer-selection--default&viewMode=story")
    const answer = page.locator(`[data-part-id="${partID}"] [data-component="markdown"]`)
    await expect(answer.locator("strong")).toHaveCount(240)
    const probe = await page.evaluateHandle(() => {
      const work = { history: 0, layout: 0 }
      const parse = DOMParser.prototype.parseFromString
      DOMParser.prototype.parseFromString = function (html, mime) {
        if (String(html).includes("历史段落")) work.history++
        return parse.call(this, html, mime)
      }
      const list = document.querySelector(".message-list")!
      const width = Object.getOwnPropertyDescriptor(Element.prototype, "clientWidth")!.get!
      Object.defineProperty(list, "clientWidth", {
        configurable: true,
        get() {
          work.layout++
          return width.call(list)
        },
      })
      return work
    })

    const input = page.locator("textarea.prompt-input")
    await input.fill("保留草稿")
    for (const width of [320, 460, 740, 960, 1280, 700, 380]) {
      if (busy) {
        await page.evaluate(
          ({ sessionID, messageID, partID, width }) => {
            const text = `，收到 ${width}`
            window.postMessage(
              {
                type: "partUpdated",
                sessionID,
                messageID,
                part: { id: partID, type: "text", messageID, text },
                delta: { type: "text-delta", textDelta: text },
              },
              "*",
            )
          },
          { sessionID, messageID, partID, width },
        )
      }
      await page.setViewportSize({ width, height: 720 })
      const widths = await page.locator(".chat-view").evaluate(async (el) => {
        await new Promise(requestAnimationFrame)
        return [el, el.querySelector(".message-list")!, el.querySelector(".chat-input")!].map(
          (node) => node.getBoundingClientRect().width,
        )
      })
      expect(widths.every((size) => Math.abs(size - width) <= 2)).toBe(true)
      if (busy) await expect(answer.locator("p").last()).toContainText(`收到 ${width}`)
    }

    expect(await probe.jsonValue()).toEqual({ history: 0, layout: 0 })
    await expect(input).toHaveValue("保留草稿")
    await expect(input).toBeFocused()
    await expect(answer.locator("strong")).toHaveCount(240)
    if (busy) {
      // 同位置被改写时必须重新解析，否则复用会显示旧内容。
      const text = history.replace("历史段落 17，", "改写后的第十七段，") + "验证结束"
      await page.evaluate(
        ({ sessionID, messageID, partID, text }) =>
          window.postMessage(
            {
              type: "partUpdated",
              sessionID,
              messageID,
              part: { id: partID, type: "text", sessionID, messageID, text },
            },
            "*",
          ),
        { sessionID, messageID, partID, text },
      )
      await expect(answer.locator("p").nth(16)).toHaveText("改写后的第十七段，包含完整结果。")
    }
  })
}
