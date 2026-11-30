/** @jsxImportSource solid-js */
import { type JSX, createEffect, createSignal, For, onCleanup, Show } from "solid-js"
import type { SessionSideActivityResponse } from "@chipmate/sdk/v2/client"
import { useVSCode } from "../../context/vscode"
import { useServer } from "../../context/server"

import { Icon } from "@chipmate/chipmate-ui/icon"
import { useLanguage } from "../../context/language"

type ActivityRow = { item: SessionSideActivityResponse["items"][number]; count: number }

function activityRows(items: SessionSideActivityResponse["items"]) {
  const rows: ActivityRow[] = []
  const tasks = new Map<string, ActivityRow>()
  for (const item of items) {
    const row = { item, count: 1 }
    if (item.tool === "task" && !item.command && !item.output &&
      typeof item.outputAt !== "number" && typeof item.exit !== "number") {
      const previous = tasks.get(item.state)
      if (previous) {
        previous.count++
        continue
      }
      tasks.set(item.state, row)
    }
    rows.push(row)
  }
  return rows
}

export function SideActivity(props: { sessionID: string; parentTitle: string; children: JSX.Element }) {
  const language = useLanguage()
  const vscode = useVSCode()
  const server = useServer()
  const [data, setData] = createSignal<SessionSideActivityResponse>()
  const [error, setError] = createSignal("")
  const [received, setReceived] = createSignal(Date.now())
  const [now, setNow] = createSignal(Date.now())
  const [expanded, setExpanded] = createSignal(false)
  createEffect(() => {
    const sessionID = props.sessionID
    const state = server.connectionState()
    let request = ""
    let deadline = 0
    let pending = false
    function refresh() {
      if (document.hidden || state !== "connected") return
      if (request && Date.now() < deadline) { pending = true; return }
      if (request) setError("主会话进展暂未更新")
      request = crypto.randomUUID()
      deadline = Date.now() + 5000
      pending = false
      vscode.postMessage({ type: "sideChat.activity.read", sessionID, request })
    }
    let timer: ReturnType<typeof setTimeout> | undefined
    function schedule() {
      if (timer !== undefined) return
      timer = setTimeout(() => { timer = undefined; refresh() }, 120)
    }
    const off = vscode.onMessage(message => {
      if (message.type === "sideChat.activity.changed" && message.sessionID === sessionID) schedule()
      if (message.type !== "sideChat.activity.result" || message.sessionID !== sessionID || message.request !== request) return
      request = ""
      setError(message.error ?? "")
      if (message.data) { setData(message.data); setReceived(Date.now()) }
      if (pending) schedule()
    })
    if (state !== "connected") setError("连接中断，当前状态待确认")
    refresh()
    const tick = setInterval(() => { setNow(Date.now()); if (!document.hidden && Date.now() >= deadline) refresh() }, 1000)
    document.addEventListener("visibilitychange", schedule)
    onCleanup(() => { off(); clearTimeout(timer); clearInterval(tick); document.removeEventListener("visibilitychange", schedule) })
  })
  return (
    <details class="side-activity" onToggle={event => setExpanded(event.currentTarget.open)}>
      <summary>
        <Icon name="branch" size="small" />
        <strong>{language.t("chat.side.title")}</strong>
        <span class="side-context" title={props.parentTitle}>{language.t("chat.side.parent")} / {props.parentTitle}</span>
        <span class="side-progress-label">主会话进展</span>
        <Icon name={expanded() ? "chevron-up" : "chevron-down"} size="small" />
        <span class="side-progress-state">{error() || data()?.status || "正在读取"}</span>
      </summary>
      <Show when={expanded()}>
        <div class="side-activity-body" role="region" aria-label="主会话进展明细" tabIndex={0}>
          {props.children}
          <Show when={data()}>{snapshot => (
            <>
              <small>最后确认 {new Date(snapshot().observed).toLocaleTimeString()}</small>
              <For each={activityRows(snapshot().items)}>{({ item, count }) => (
                <div>
                  <strong>{item.tool === "task" ? "子任务" : item.tool} · {item.state}{count > 1 && ` × ${count}`}</strong>
                  <Show when={!error() && item.state === "命令运行中"}>
                    {" · 已运行 "}{Math.max(0, Math.floor((snapshot().observed - item.start + now() - received()) / 1000))} 秒
                  </Show>
                  <Show when={item.outputAt}>{time => <small> · 最后输出 {new Date(time()).toLocaleTimeString()}</small>}</Show>
                  <Show when={item.command}><div><code>{item.command}</code></div></Show>
                  <Show when={item.output}><div class="side-activity-output">{item.output}</div></Show>
                  <Show when={typeof item.exit === "number"}>退出码 {item.exit}</Show>
                </div>
              )}</For>
            </>
          )}</Show>
        </div>
      </Show>
    </details>
  )
}
