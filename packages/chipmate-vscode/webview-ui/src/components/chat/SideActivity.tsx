/** @jsxImportSource solid-js */
import { createEffect, createSignal, For, onCleanup, Show } from "solid-js"
import type { SessionSideActivityResponse } from "@chipmate/sdk/v2/client"
import { useVSCode } from "../../context/vscode"
import { useServer } from "../../context/server"

export function SideActivity(props: { sessionID: string }) {
  const vscode = useVSCode()
  const server = useServer()
  const [data, setData] = createSignal<SessionSideActivityResponse>()
  const [error, setError] = createSignal("")
  const [received, setReceived] = createSignal(Date.now())
  const [now, setNow] = createSignal(Date.now())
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
  return <details open style={{ "max-height": "32%", overflow: "auto", "flex-shrink": 0, padding: "4px 10px", "overflow-wrap": "anywhere" }}>
    <summary>主会话进展 · {error() || data()?.status || "正在读取"}</summary>
    <Show when={data()}>{snapshot => <>
      <small>最后确认 {new Date(snapshot().observed).toLocaleTimeString()}</small>
      <For each={snapshot().items}>{item => <div>
        <strong>{item.tool} · {item.state}</strong>
        <Show when={!error() && item.state === "命令运行中"}> · 已运行 {Math.max(0, Math.floor((snapshot().observed - item.start + now() - received()) / 1000))} 秒</Show>
        <Show when={item.outputAt}>{time => <small> · 最后输出 {new Date(time()).toLocaleTimeString()}</small>}</Show>
        <Show when={item.command}><div><code>{item.command}</code></div></Show>
        <Show when={item.output}><div style={{ "white-space": "pre-wrap" }}>{item.output}</div></Show>
        <Show when={typeof item.exit === "number"}>退出码 {item.exit}</Show>
      </div>}</For>
    </>}</Show>
  </details>
}
