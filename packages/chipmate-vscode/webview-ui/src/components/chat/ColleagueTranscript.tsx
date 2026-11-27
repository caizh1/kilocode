import { createMemo, createSignal, For, Show } from "solid-js"
import { Button } from "@chipmate/chipmate-ui/button"
import type { ColleagueSnapshot } from "../../../../src/shared/colleague-messaging"

const LABELS: Record<string, string> = {
  text: "正文",
  reasoning: "推理记录",
  tool: "工具调用",
  retry: "重试",
  compaction: "上下文压缩",
}

function display(value: unknown) {
  return typeof value === "string" ? value : (JSON.stringify(value, null, 2) ?? "")
}

function hasMetadata(value: unknown) {
  return value !== undefined && value !== null && (typeof value !== "object" || Object.keys(value).length > 0)
}

export function ColleagueRecordPart(props: { data: Record<string, unknown> }) {
  const type = () => String(props.data.type)
  const state = () => props.data.state as Record<string, unknown> | undefined
  return (
    <Show
      when={type() === "text"}
      fallback={
        <details class="colleague-disclosure">
          <summary>
            <span class="codicon codicon-chevron-right" aria-hidden="true" />
            {LABELS[type()] ?? type()}
            {type() === "tool" ? " · " + String(props.data.tool ?? "") : ""}
          </summary>
          <div class="colleague-tool-content">
            <Show when={type() === "tool"} fallback={<pre>{display(props.data.text ?? props.data)}</pre>}>
              <Show when={state()?.input !== undefined}>
                <span>参数</span>
                <pre>{display(state()?.input)}</pre>
              </Show>
              <span>{state()?.error ? "错误" : "结果"}</span>
              <pre>{display(state()?.error ?? state()?.output ?? state())}</pre>
              <Show when={hasMetadata(state()?.metadata)}>
                <span>附加记录</span>
                <pre>{display(state()?.metadata)}</pre>
              </Show>
            </Show>
          </div>
        </details>
      }
    >
      <Show when={props.data.text}>
        <p class="colleague-record-text">{display(props.data.text)}</p>
      </Show>
    </Show>
  )
}

export function ColleagueTranscript(props: { snapshot: ColleagueSnapshot }) {
  const [target, setTarget] = createSignal<string>()
  const [limit, setLimit] = createSignal(30)
  const group = () => target() ?? props.snapshot.root
  const sessions = () => props.snapshot.sessions
  const selected = () => sessions().find((item) => item.id === group())
  const messages = createMemo(() => props.snapshot.messages.filter((item) => item.session === group()))
  const parts = createMemo(() => {
    const result = new Map<string, ColleagueSnapshot["parts"]>()
    for (const part of props.snapshot.parts) {
      const list = result.get(part.message)
      if (list) list.push(part)
      else result.set(part.message, [part])
    }
    return result
  })

  return (
    <div class="colleague-transcript">
      <Show when={sessions().length > 1}>
        <label class="colleague-field">
          会话与子任务
          <select
            value={group()}
            onChange={(event) => {
              setTarget(event.currentTarget.value)
              setLimit(30)
            }}
          >
            <For each={sessions()}>{(item) => <option value={item.id}>{item.title}</option>}</For>
          </select>
        </label>
      </Show>
      <Show when={Array.isArray(selected()?.diffs) && (selected()?.diffs as unknown[]).length > 0}>
        <details class="colleague-disclosure colleague-record">
          <summary>
            <span class="codicon codicon-chevron-right" aria-hidden="true" />
            代码差异
          </summary>
          <pre>{display(selected()?.diffs)}</pre>
        </details>
      </Show>
      <For each={messages().slice(0, limit())}>
        {(message) => (
          <article class="colleague-record">
            <header>{message.data.role === "user" ? "用户提问" : "模型回答"}</header>
            <Show when={message.data.error}>
              <pre class="colleague-error">{display(message.data.error)}</pre>
            </Show>
            <For each={parts().get(message.id)}>{(part) => <ColleagueRecordPart data={part.data} />}</For>
          </article>
        )}
      </For>
      <Show when={limit() < messages().length}>
        <Button variant="secondary" onClick={() => setLimit((value) => value + 30)}>
          显示后续记录
        </Button>
      </Show>
    </div>
  )
}
