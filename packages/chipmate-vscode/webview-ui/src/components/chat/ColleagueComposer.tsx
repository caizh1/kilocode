import { createMemo, createSignal, createUniqueId, For, Show } from "solid-js"
import { Button } from "@chipmate/chipmate-ui/button"

export type ShareableSession = { id: string; title?: string; updatedAt: string }
type Mention = { start: number; end: number; query: string }

function mentionAt(input: HTMLTextAreaElement): Mention | undefined {
  const end = input.selectionStart
  if (end !== input.selectionEnd) return
  const start = input.value.lastIndexOf("@", end - 1)
  if (start < 0 || start >= end) return
  const prefix = input.value[start - 1]
  if (prefix && !/[\s([{，。；：、（【]/u.test(prefix)) return
  const query = input.value.slice(start + 1, end)
  if (/[\r\n]/u.test(query)) return
  return { start, end, query: query.trim().toLocaleLowerCase() }
}

const title = (item: ShareableSession) => item.title?.trim() || "AI 会话"

export function ColleagueComposer(props: {
  recipient: string
  value: string
  sessions: ShareableSession[]
  onInput: (value: string) => void
  screenshot?: import("solid-js").JSX.Element
  hasImage?: boolean
  onSend: () => void
  onShare: (id: string, draft: string, remainder: string, restore: () => void) => void
  formatTime: (time: number) => string
}) {
  const list = createUniqueId()
  let input: HTMLTextAreaElement | undefined
  const [mention, setMention] = createSignal<Mention>()
  const [index, setIndex] = createSignal(0)
  const matches = createMemo(() => {
    const range = mention()
    if (!range) return []
    if (!range.query) return props.sessions.slice(0, 5)
    return props.sessions.filter((item) => title(item).toLocaleLowerCase().includes(range.query))
  })
  const duplicate = createMemo(() => {
    const counts = new Map<string, number>()
    for (const item of props.sessions) counts.set(title(item), (counts.get(title(item)) ?? 0) + 1)
    return counts
  })
  const selected = () => matches()[Math.min(index(), matches().length - 1)]
  const option = (item: ShareableSession) => `${list}-${item.id}`
  const activeOption = () => {
    const item = selected()
    return item && option(item)
  }

  function refresh(input: HTMLTextAreaElement) {
    const next = mentionAt(input)
    const current = mention()
    if (current?.start === next?.start && current?.end === next?.end && current?.query === next?.query) return
    setIndex(0)
    setMention(next)
  }

  function choose(item: ShareableSession) {
    const range = mention()
    if (!range) return
    const draft = props.value
    const before = draft.slice(0, range.start)
    const after = draft.slice(range.end)
    const remainder = before + after
    setMention(undefined)
    props.onShare(item.id, draft, remainder, () => {
      if (!input?.isConnected) return
      input.focus({ preventScroll: true })
      const caret = input.value === draft ? range.end : range.start
      input.setSelectionRange(caret, caret)
    })
  }

  return (
    <form
      class="colleague-composer"
      onSubmit={(event) => {
        event.preventDefault()
        setMention(undefined)
        props.onSend()
      }}
    >
      <Show when={mention()}>
        <div class="colleague-mention">
          <Show when={!matches().length}>
            <p role="status">没有匹配的 AI 会话</p>
          </Show>
          <div id={list} role="listbox" aria-label="分享 AI 会话">
            <For each={matches()}>
              {(item) => (
                <div
                  id={option(item)}
                  role="option"
                  aria-selected={selected() === item}
                  title={title(item)}
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={() => choose(item)}
                >
                  <span class="codicon codicon-history" aria-hidden="true" />
                  <span class="colleague-mention-title">
                    <span>{title(item)}</span>
                    <Show when={(duplicate().get(title(item)) ?? 0) > 1}>
                      <small title={item.id}>{item.id.slice(-8)}</small>
                    </Show>
                  </span>
                  <small>{props.formatTime(Date.parse(item.updatedAt))}</small>
                </div>
              )}
            </For>
          </div>
        </div>
      </Show>
      <label class="colleague-field">
        发给 {props.recipient}
        <textarea
          ref={input}
          value={props.value}
          rows={2}
          maxlength={20_000}
          placeholder="输入消息，@ 分享 AI 会话"
          aria-autocomplete="list"
          aria-controls={mention() ? list : undefined}
          aria-activedescendant={activeOption()}
          onInput={(event) => {
            props.onInput(event.currentTarget.value)
            if (!event.isComposing) refresh(event.currentTarget)
          }}
          onClick={(event) => refresh(event.currentTarget)}
          onBlur={() => setMention(undefined)}
          onCompositionStart={() => setMention(undefined)}
          onCompositionEnd={(event) => refresh(event.currentTarget)}
          onKeyUp={(event) => {
            if (["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) refresh(event.currentTarget)
          }}
          onKeyDown={(event) => {
            if (event.isComposing || event.keyCode === 229) return
            if (mention() && event.key === "Escape") {
              event.preventDefault()
              event.stopPropagation()
              setMention(undefined)
              return
            }
            if (mention() && (event.key === "ArrowUp" || event.key === "ArrowDown") && matches().length) {
              event.preventDefault()
              const size = matches().length
              const current = Math.min(index(), size - 1)
              setIndex((current + (event.key === "ArrowDown" ? 1 : size - 1)) % size)
              const active = selected()
              if (active) document.getElementById(option(active))?.scrollIntoView({ block: "nearest" })
              return
            }
            if (event.key !== "Enter" || event.shiftKey) return
            event.preventDefault()
            if (mention()) {
              const active = selected()
              if (active) choose(active)
              return
            }
            props.onSend()
          }}
        />
      </label>
      <div class="colleague-actions">
        {props.screenshot}
        <Button type="submit" size="small" disabled={!props.value.trim() && !props.hasImage}>
          发送
        </Button>
      </div>
    </form>
  )
}
