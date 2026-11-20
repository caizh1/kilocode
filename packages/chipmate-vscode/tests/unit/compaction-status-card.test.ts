import { describe, expect, it } from "bun:test"
import path from "node:path"

const WEBVIEW = path.resolve(import.meta.dir, "../../webview-ui")

describe("compaction status card", () => {
  it("renders truthful stage progress, elapsed time, and the none fallback state", () => {
    const result = Bun.spawnSync(
      [
        "bun",
        "--conditions=browser",
        "--jsx-import-source=solid-js",
        "-e",
        `
          import { Window } from "happy-dom"

          const window = new Window()
          globalThis.window = window
          globalThis.document = window.document
          globalThis.Node = window.Node
          globalThis.Element = window.Element
          globalThis.HTMLElement = window.HTMLElement
          globalThis.SVGElement = window.SVGElement
          globalThis.acquireVsCodeApi = () => ({
            postMessage: () => {},
            getState: () => undefined,
            setState: () => {},
          })

          const { default: h } = await import("solid-js/h")
          globalThis.React = { createElement: h }
          const { createComponent, createSignal } = await import("solid-js")
          const { render } = await import("solid-js/web")
          const { CompactionStatusCard } = await import("./src/components/chat/CompactionStatusCard.tsx")
          const { LanguageContext } = await import("./src/context/language.tsx")
          const { SessionContext } = await import("./src/context/session.tsx")
          const { resolveTemplate } = await import("./src/context/language-utils.ts")
          const { dict } = await import("./src/i18n/zh.ts")
          const { createCompactionDisplay } = await import("./src/context/compaction-activity.ts")

          const t = (key, params) => resolveTemplate(dict[key] ?? key, params)
          const language = {
            locale: () => "zh",
            setLocale: () => {},
            userOverride: () => "",
            t,
            text: (_locale, key, params) => t(key, params),
          }
          const [status, setStatus] = createSignal({ type: "busy" })
          const compactions = createCompactionDisplay()
          const session = { statusInfo: status, compactionDisplay: (id, value, now) => compactions.resolve(id, value, status(), now) }
          let sequence = 0

          const mount = (status) => {
            const messageID = String(++sequence)
            const root = document.createElement("div")
            const dispose = render(
              () =>
                createComponent(LanguageContext.Provider, {
                  value: language,
                  get children() {
                    return createComponent(SessionContext.Provider, {
                      value: session,
                      get children() {
                        return createComponent(CompactionStatusCard, { messageID, status })
                      },
                    })
                  },
                }),
              root,
            )
            return { root, dispose }
          }

          const stage = mount({
            state: "running",
            source: "manual",
            startedAt: Date.now() - 65_000,
            attempt: 1,
            attemptMode: "selected",
            phase: "chunk",
            completedUnits: 2,
            totalUnits: 5,
          })
          if (!stage.root.textContent.includes("当前阶段 2/5 · 40%")) throw new Error("missing determinate progress")
          if (!stage.root.textContent.includes("已等待 1分05秒")) throw new Error("missing elapsed time")
          const determinate = stage.root.querySelector('[role="progressbar"]')
          if (determinate?.getAttribute("aria-valuenow") !== "2") throw new Error("missing aria-valuenow")
          if (determinate?.getAttribute("aria-valuemax") !== "5") throw new Error("missing aria-valuemax")
          if (determinate?.hasAttribute("data-indeterminate")) throw new Error("determinate progress marked indeterminate")
          stage.dispose()

          const none = mount({
            state: "running",
            source: "manual",
            startedAt: Date.now() - 2_000,
            attempt: 2,
            attemptMode: "none",
            phase: "generating",
          })
          if (!none.root.textContent.includes("本次压缩未生成有效摘要，正在关闭思考后重试…")) {
            throw new Error("missing none fallback copy")
          }
          const indeterminate = none.root.querySelector('[role="progressbar"]')
          if (!indeterminate?.hasAttribute("data-indeterminate")) throw new Error("missing indeterminate progress")
          if (indeterminate?.hasAttribute("aria-valuenow")) throw new Error("indeterminate progress exposed a fake value")
          none.dispose()

          const finished = mount({
            state: "succeeded",
            source: "auto",
            startedAt: 1_000,
            completedAt: 66_000,
            attempt: 1,
            attemptMode: "selected",
            phase: "committing",
          })
          if (!finished.root.textContent.includes("总耗时 1分05秒")) throw new Error("missing terminal duration")
          if (finished.root.querySelector('[role="progressbar"]')) throw new Error("terminal card kept progress bar")
          finished.dispose()

          // 模拟旧后端没有写入终态：卡片推断失败后必须停止计时，下一轮忙碌也不能复活旧精简。
          let clock = 100_000
          Date.now = () => clock
          const timers = new Map()
          let timerID = 0
          globalThis.setInterval = (callback) => {
            timers.set(++timerID, callback)
            return timerID
          }
          globalThis.clearInterval = (id) => timers.delete(id)
          setStatus({ type: "idle" })
          const stale = mount({ state: "running", source: "manual", startedAt: 1_000 })
          await Promise.resolve()
          if (!stale.root.textContent.includes("本次精简未完成")) throw new Error("未显示精简失败")
          const terminalText = stale.root.textContent
          if (timers.size !== 0) throw new Error("失败后的计时器仍在运行")
          clock = 141_000
          for (const callback of [...timers.values()]) callback()
          setStatus({ type: "busy" })
          if (stale.root.textContent !== terminalText) throw new Error("旧精简的失败状态或总耗时发生变化")
          if (stale.root.querySelector('[role="progressbar"]')) throw new Error("下一轮任务复活了旧精简进度")
          stale.dispose()
        `,
      ],
      { cwd: WEBVIEW, stdout: "pipe", stderr: "pipe" },
    )

    const output = result.stdout.toString() + result.stderr.toString()
    expect(result.exitCode, output).toBe(0)
  })
})
