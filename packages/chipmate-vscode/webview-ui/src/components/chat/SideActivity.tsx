/** @jsxImportSource solid-js */
import { type JSX, createEffect, createSignal, onCleanup, Show } from "solid-js"
import type { SessionSideActivityResponse } from "@chipmate/sdk/v2/client"
import { Icon } from "@chipmate/chipmate-ui/icon"
import { useLanguage } from "../../context/language"
import { useVSCode } from "../../context/vscode"
import { useServer } from "../../context/server"
import { activityTone, SideActivityList } from "./SideActivityList"

export function SideActivity(props: { sessionID: string; parentTitle: string; children: JSX.Element }) {
  const language = useLanguage()
  const vscode = useVSCode()
  const server = useServer()
  const [data, setData] = createSignal<SessionSideActivityResponse>()
  const [error, setError] = createSignal("")
  const [received, setReceived] = createSignal(Date.now())
  const [now, setNow] = createSignal(Date.now())
  const [expanded, setExpanded] = createSignal(false)
  const [toolsOpen, setToolsOpen] = createSignal(false)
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
  const status = () => error() || data()?.status || "正在读取"
  const confirmed = () => {
    const snapshot = data()
    return snapshot && `最后确认 ${new Date(snapshot.observed).toLocaleTimeString()}`
  }
  return (
    <div class="side-activity-shell">
      <details
        class="side-activity"
        onToggle={(event) => {
          if (event.target !== event.currentTarget) return
          setExpanded(event.currentTarget.open)
          if (!event.currentTarget.open) setToolsOpen(false)
        }}
      >
        <summary class="side-activity-header" aria-description={confirmed()} title={confirmed()}>
          <Show
            when={expanded()}
            fallback={
              <>
                <Icon name="branch" size="small" />
                <strong>{language.t("chat.side.title")}</strong>
                <span class="side-activity-context" title={props.parentTitle}>
                  {language.t("chat.side.parent")} / {props.parentTitle}
                </span>
                <span class="side-activity-closed-label">主会话进展</span>
                <Icon name="chevron-down" size="small" />
              </>
            }
          >
            <span class="codicon codicon-chevron-right side-activity-chevron" aria-hidden="true" />
            <strong>主会话进展</strong>
          </Show>
          <span class="side-activity-status" title={status()} data-tone={error() ? "waiting" : activityTone(status())}>
            <Show when={expanded()}><span class="codicon codicon-circle-filled" aria-hidden="true" /></Show>
            <span>{status()}</span>
          </span>
        </summary>
        <Show when={expanded()}>
          <div class="side-activity-body" role="region" aria-label="主会话进展明细" tabIndex={0}>
            <Show when={error() && confirmed()}>{(time) => <p class="side-activity-note">{time()}</p>}</Show>
            <Show
              when={data()}
              fallback={<p class="side-activity-note">{error() ? "暂无已确认的进展" : "正在读取进展…"}</p>}
            >
              {(snapshot) => (
                <SideActivityList
                  snapshot={snapshot()}
                  stale={!!error()}
                  now={snapshot().observed + Math.max(0, now() - received())}
                />
              )}
            </Show>
          </div>
        </Show>
      </details>
      <Show when={expanded()}>
        <details class="side-activity-tools" onToggle={(event) => setToolsOpen(event.currentTarget.open)}>
          <summary>
            <Icon name="branch" size="small" />
            <span class="side-activity-context" title={props.parentTitle}>
              {language.t("chat.side.parent")} / {props.parentTitle}
            </span>
            <span>会话操作</span>
            <span class="codicon codicon-chevron-right" aria-hidden="true" />
          </summary>
          <Show when={toolsOpen()}><div class="side-activity-tools-body">{props.children}</div></Show>
        </details>
      </Show>
    </div>
  )
}
