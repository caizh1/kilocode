import { createSignal, For, onCleanup, Show } from "solid-js"
import { Button } from "@chipmate/chipmate-ui/button"
import type { ColleagueArchive, ColleagueCursor, ColleaguePage } from "../../../../src/shared/colleague-messaging"
import type { ColleagueClient } from "./colleague-client"
import { ColleagueRecordPart } from "./ColleagueTranscript"

const start = { offset: 0, skip: 0 }
type Section = { id: string; title: string; offset: number }

function Diffs(props: { rows: unknown }) {
  return (
    <Show when={Array.isArray(props.rows) && props.rows.length}>
      <details class="colleague-disclosure">
        <summary>代码差异</summary>
        <pre>{JSON.stringify(props.rows, null, 2)}</pre>
      </details>
    </Show>
  )
}

export function ColleagueArchiveTranscript(props: {
  archive: ColleagueArchive
  client: ColleagueClient
  onError?: (error: unknown) => void
}) {
  const lifetime = new AbortController()
  onCleanup(() => lifetime.abort())
  const [page, setPage] = createSignal<ColleaguePage>()
  const [cursor, setCursor] = createSignal(start)
  const [previous, setPrevious] = createSignal<ColleagueCursor[]>([])
  const [sections, setSections] = createSignal<Section[]>([])
  const [nextSection, setNextSection] = createSignal<ColleagueCursor | null>(start)
  const [loadingSections, setLoadingSections] = createSignal(false)
  const [loading, setLoading] = createSignal(false)
  const [error, setError] = createSignal("")

  function failed(cause: unknown) {
    if (lifetime.signal.aborted) return
    setError(cause instanceof Error ? cause.message : "暂时无法读取分享记录")
    props.onError?.(cause)
  }

  async function load(target: ColleagueCursor, mode?: "last", direction: "next" | "back" | "initial" = "next") {
    if (loading()) return
    setLoading(true)
    setError("")
    try {
      const result = await props.client.request<ColleaguePage & { cursor?: ColleagueCursor }>(
        { action: "page", archive: props.archive.id, cursor: target, mode },
        lifetime.signal,
      )
      const current = cursor()
      if (direction === "next") setPrevious((items) => [...items, current])
      if (direction === "back") setPrevious((items) => items.slice(0, -1))
      setCursor(result.cursor ?? target)
      setPage(result)
    } catch (cause) {
      failed(cause)
    } finally {
      setLoading(false)
    }
  }

  async function loadSections() {
    const cursor = nextSection()
    if (!cursor || loadingSections() || lifetime.signal.aborted) return
    setLoadingSections(true)
    try {
      const result = await props.client.request<{ sections: Section[]; next: ColleagueCursor | null }>(
        { action: "page", archive: props.archive.id, cursor, mode: "sections" },
        lifetime.signal,
      )
      setSections((items) => [...items, ...result.sections])
      setNextSection(result.next)
    } catch (cause) {
      failed(cause)
    } finally {
      setLoadingSections(false)
    }
  }

  void load(start, undefined, "initial").then(() => loadSections())

  return (
    <div class="colleague-transcript" aria-label="会话记录">
      <Show when={sections().length > 1}>
        <label class="colleague-field">
          会话与子任务
          <select
            disabled={loading()}
            onChange={(event) => void load({ offset: Number(event.currentTarget.value), skip: 0 })}
          >
            <option value="0">选择会话</option>
            <For each={sections()}>{(section) => <option value={section.offset}>{section.title}</option>}</For>
          </select>
        </label>
      </Show>
      <Show when={nextSection() && sections().length > 0}>
        <Button variant="secondary" disabled={loadingSections()} onClick={() => void loadSections()}>
          加载更多子任务
        </Button>
      </Show>
      <For each={page()?.entries}>
        {(entry) => {
          if (entry.kind === "fragment")
            return (
              <article class="colleague-record">
                <header>长记录</header>
                <pre>{entry.text}</pre>
              </article>
            )
          const row = entry.row
          switch (entry.kind) {
            case "sessions":
              return (
                <article class="colleague-record">
                  <header>{String(row.title || "AI 会话")}</header>
                  <Diffs rows={row.diffs} />
                </article>
              )
            case "messages": {
              const data = row.data as Record<string, unknown>
              return (
                <article class="colleague-record">
                  <header>{data.role === "user" ? "用户提问" : "模型回答"}</header>
                  <Show when={data.error}>
                    <pre class="colleague-error">{JSON.stringify(data.error, null, 2)}</pre>
                  </Show>
                  <Diffs rows={(data.summary as { diffs?: unknown } | undefined)?.diffs} />
                </article>
              )
            }
            case "parts":
              return (
                <article class="colleague-record">
                  <ColleagueRecordPart data={row.data as Record<string, unknown>} />
                </article>
              )
            case "todos":
              return (
                <p class="colleague-record-text">
                  待办 · {String(row.content)}（{String(row.status)}）
                </p>
              )
          }
        }}
      </For>
      <Show when={loading()}>
        <p role="status">正在读取会话记录…</p>
      </Show>
      <Show when={error()}>
        <p role="alert">{error()}</p>
        <Button variant="secondary" onClick={() => void load(cursor(), undefined, "initial")}>
          重试读取
        </Button>
      </Show>
      <div class="colleague-actions">
        <Button
          variant="secondary"
          disabled={loading() || !previous().length}
          onClick={() => {
            const target = previous().at(-1)
            if (target) void load(target, undefined, "back")
          }}
        >
          上一页
        </Button>
        <Button
          variant="secondary"
          disabled={loading() || !page()?.next}
          onClick={() => {
            const target = page()?.next
            if (target) void load(target)
          }}
        >
          下一页
        </Button>
        <Show when={page()?.next}>
          <Button variant="ghost" disabled={loading()} onClick={() => void load(cursor(), "last")}>
            查看最后一条
          </Button>
        </Show>
      </div>
    </div>
  )
}
