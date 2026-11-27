import { createEffect, createSignal, For, onCleanup, Show, type Component } from "solid-js"
import { Button } from "@chipmate/chipmate-ui/button"
import "./history-body.css"
import { useVSCode } from "../../context/vscode"
import type { Part } from "../../types/messages"
import { isHistoryMessage } from "../../context/history-budget"

/** 每次仅保留一页；关闭或切换页后丢弃迟到结果。 */
export const HistoryBody: Component<{ sessionID: string; messageID: string; parts: Part[]; searchPart?: string; searchOffset?: number }> = (props) => {
  const vscode = useVSCode()
  const [selected, setSelected] = createSignal<string>()
  const [text, setText] = createSignal("")
  const [offset, setOffset] = createSignal(0)
  const [next, setNext] = createSignal<number | null>(null)
  const [total, setTotal] = createSignal(0)
  const [busy, setBusy] = createSignal(false)
  const [error, setError] = createSignal("")
  const [format, setFormat] = createSignal<"json" | "text" | "parts">("json")
  const [entries, setEntries] = createSignal<Part[]>([])
  let list: { id: string; offset: number } | undefined
  let request: string | undefined
  const unsubscribe = vscode.onMessage((message) => {
    if (message.type !== "historyBody" || message.requestId !== request) return
    setBusy(false)
    setError(message.error ?? "")
    setText(message.text ?? "")
    setEntries(format() === "parts" && message.text && !message.error ? JSON.parse(message.text) : [])
    setOffset(message.offset ?? offset())
    setNext(message.next ?? null)
    setTotal(message.total ?? total())
  })
  const cancel = () => {
    if (request) vscode.postMessage({ type: "cancelHistoryBody", requestId: request })
    request = undefined
  }
  onCleanup(() => { cancel(); unsubscribe() })
  const load = (partID: string, start = 0, mode = format()) => {
    cancel()
    request = crypto.randomUUID()
    setSelected(partID)
    setBusy(true)
    setError("")
    setText("")
    setEntries([])
    setFormat(mode)
    if (mode === "parts") list = { id: partID, offset: start }
    setOffset(start)
    vscode.postMessage({ type: "readHistoryBody", requestId: request, sessionID: props.sessionID, messageID: props.messageID, partID, offset: start, format: mode })
  }
  const close = () => { cancel(); setSelected(undefined); setText(""); setEntries([]); setError(""); setBusy(false); list = undefined }
  createEffect(() => {
    if (props.searchPart && props.searchOffset !== undefined) {
      load(props.searchPart, props.searchOffset, "text")
    }
  })
  const folded = () => props.parts.filter((part) => part.type === "text" && part.metadata?.chipmateBody)
  return <Show when={folded().length > 0}>
    <div class="history-body">
      <For each={folded()}>{(part) => <Button variant="secondary" size="small" onClick={() => load(part.id, 0, isHistoryMessage(part) ? "parts" : "json")}>按页查看完整原始内容</Button>}</For>
      <Show when={selected()}>
        <div class="history-body-controls">
          <span>{busy() ? "正在读取…" : `第 ${Math.floor(offset() / (format() === "parts" ? 32 : 32768)) + 1} 页 · 共 ${total()} ${format() === "parts" ? "片段" : "字符"}`}</span>
          <Button variant="secondary" size="small" disabled={busy() || offset() === 0} onClick={() => load(selected()!, Math.max(0, offset() - (format() === "parts" ? 32 : 32768)))}>上一页</Button>
          <Button variant="secondary" size="small" disabled={busy() || next() === null} onClick={() => load(selected()!, next()!)}>下一页</Button>
          <Show when={error()}><Button variant="secondary" size="small" onClick={() => load(selected()!, offset())}>重试</Button></Show>
          <Button variant="secondary" size="small" onClick={close}>关闭内容</Button>
          <Show when={format() !== "parts" && list}><Button variant="secondary" size="small" onClick={() => load(list!.id, list!.offset, "parts")}>返回片段列表</Button></Show>
        </div>
        <Show when={error()}><div role="alert">{error()}</div></Show>
        <For each={entries()}>{(part, index) => <Button variant="secondary" size="small" onClick={() => load(part.id, 0, "json")}>查看片段 {offset() + index() + 1} 完整内容</Button>}</For>
        <pre>{text()}</pre>
      </Show>
    </div>
  </Show>
}
