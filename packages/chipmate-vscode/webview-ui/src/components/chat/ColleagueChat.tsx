import { createEffect, createSignal, For, onCleanup, Show, untrack } from "solid-js"
import { Button } from "@chipmate/chipmate-ui/button"
import { IconButton } from "@chipmate/chipmate-ui/icon-button"
import { useDialog } from "@chipmate/chipmate-ui/context/dialog"
import type {
  Colleague,
  ColleagueArchive,
  ColleagueMessage,
  ColleagueProgress,
  ColleagueShareState,
  ColleagueSnapshot,
} from "../../../../src/shared/colleague-messaging"
import { RequestError, type ColleagueClient } from "./colleague-client"
import { ColleagueComposer, type ShareableSession } from "./ColleagueComposer"
import { ColleagueShareDialog } from "./ColleagueShareDialog"
import { ColleagueTranscript } from "./ColleagueTranscript"
import { ColleagueArchiveTranscript } from "./ColleagueArchiveTranscript"
import { CaptureButton } from "./CaptureButton"
import { ChatImage } from "./ChatImage"
import "./colleague-chat.css"

type OutboxMessage = { image?: string; text: string; request: string; status: "sending" | "failed" }
type ShareAction = "view" | "import" | "revoke"
type ShareReader = { archive: ColleagueArchive; snapshot?: undefined; saved?: string } | { snapshot: ColleagueSnapshot; archive?: undefined; saved?: string }

function stamp(time: number) {
  const value = new Date(time)
  return value.toDateString() === new Date().toDateString()
    ? value.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit", hourCycle: "h23" })
    : value.toLocaleDateString(undefined, { month: "numeric", day: "numeric" })
}
function merge(current: ColleagueMessage[], incoming: ColleagueMessage[]) {
  const rows = new Map(current.map((entry) => [entry.id, entry]))
  for (const row of incoming) {
    const previous = rows.get(row.id)
    if (!previous || (previous.revoked === null && row.revoked !== null)) rows.set(row.id, row)
  }
  return [...rows.values()].sort((a, b) => a.id - b.id)
}

export function ColleagueChat(props: {
  client: ColleagueClient
  sessions: () => ShareableSession[]
  active?: boolean
  onExit: () => void
  onImport: (id: string) => void
}) {
  const dialog = useDialog()
  const lifetime = new AbortController()
  onCleanup(() => lifetime.abort())
  const [peer, setPeer] = createSignal<Colleague>()
  const [query, setQuery] = createSignal("")
  const [contacts, setContacts] = createSignal<Colleague[]>([])
  const [searching, setSearching] = createSignal(false)
  const [messages, setMessages] = createSignal<ColleagueMessage[]>([])
  const [outbox, setOutbox] = createSignal<Record<string, OutboxMessage[]>>({})
  const [pictures, setPictures] = createSignal<Record<string,string>>({})
  const [drafts, setDrafts] = createSignal<Record<string, string>>({})
  const [error, setError] = createSignal("")
  const [loading, setLoading] = createSignal(false)
  const [more, setMore] = createSignal(false)
  const [reading, setReading] = createSignal<ShareReader & { id: number }>()
  const [progress, setProgress] = createSignal<ColleagueProgress>()
  const [busy, setBusy] = createSignal<ShareAction>()
  const [unavailable, setUnavailable] = createSignal<Record<number, ColleagueShareState>>({})
  const [now, setNow] = createSignal(Date.now())
  const [atBottom, setAtBottom] = createSignal(true)
  const [viewport, setViewport] = createSignal(0)
  const [unseen, setUnseen] = createSignal(false)
  const [focused, setFocused] = createSignal(document.hasFocus() && !document.hidden)
  const currentThread = () => props.client.inbox()?.rows.find((row) => row.id === peer()?.id)
  const wasRead = (message: ColleagueMessage) => message.mine && message.id <= (currentThread()?.readByPeerThrough ?? 0)
  let area: HTMLDivElement | undefined
  let acknowledged = 0
  let cursor: number | undefined
  let generation = 0
  let firstRead = true
  let frame: number | undefined
  let operation: AbortController | undefined

  const focus = () => setFocused(document.hasFocus() && !document.hidden)
  const timer = setInterval(() => setNow(Date.now()), 30_000)
  window.addEventListener("focus", focus)
  window.addEventListener("blur", focus)
  document.addEventListener("visibilitychange", focus)
  onCleanup(() => {
    clearInterval(timer)
    operation?.abort()
    closeReading()
    if (frame !== undefined) cancelAnimationFrame(frame)
    window.removeEventListener("focus", focus)
    window.removeEventListener("blur", focus)
    document.removeEventListener("visibilitychange", focus)
  })

  const mergeMessages = (incoming: ColleagueMessage[]) => {
    for (const row of incoming) {
      if (!row.mine) continue
      const key = peer()?.id
      if (key)
        setOutbox((entries) => ({
          ...entries,
          [key]: (entries[key] ?? []).filter((item) => item.request !== row.request),
        }))
    }
    setMessages((rows) => merge(rows, incoming))
  }
  const latest = () => {
    if (!area) return
    area.scrollTop = area.scrollHeight
    setAtBottom(true)
    setUnseen(false)
    setViewport((value) => value + 1)
  }

  function acceptIncoming(incoming: ColleagueMessage[]) {
    const added = incoming.some((row) => !row.mine)
    mergeMessages(incoming)
    if (reading() || (!atBottom() && !firstRead)) {
      if (added) setUnseen(true)
      return
    }
    firstRead = false
    if (frame !== undefined) cancelAnimationFrame(frame)
    frame = requestAnimationFrame(latest)
  }

  function select(person?: Colleague) {
    generation++
    operation?.abort()
    if (frame !== undefined) cancelAnimationFrame(frame)
    setPeer(person)
    closeReading()
    setError("")
    setMessages([])
    setMore(false)
    setLoading(!!person)
    setUnavailable({})
    acknowledged = 0
    cursor = undefined
    firstRead = true
    setAtBottom(true)
    setUnseen(false)
  }

  function closeReading() {
    const archive = reading()?.archive?.id
    setReading(undefined)
    if (archive) void props.client.request({ action: "drop", archive }).catch(() => false)
  }

  createEffect(() => {
    if (props.active === false)
      untrack(() => {
        select()
        setQuery("")
      })
  })

  createEffect(() => {
    const value = query().trim()
    setContacts([])
    setSearching(!!value)
    if (!value) return
    const signal = new AbortController()
    const timer = setTimeout(
      () =>
        void props.client
          .request<Colleague[]>({ action: "contacts", query: value }, signal.signal)
          .then(
            (result) => {
              if (!signal.signal.aborted) setContacts(result)
            },
            () => {
              if (!signal.signal.aborted) setError("联系人搜索失败，请重试")
            },
          )
          .finally(() => {
            if (!signal.signal.aborted) setSearching(false)
          }),
      180,
    )
    onCleanup(() => {
      clearTimeout(timer)
      signal.abort()
    })
  })

  createEffect(() => {
    const person = peer()
    const revision = props.client.revision()
    if (!person || !revision) return
    const ticket = generation
    const run = new AbortController()
    onCleanup(() => run.abort())
    void (async () => {
      try {
        const before = cursor
        let next = before
        do {
          const incoming = await props.client.request<ColleagueMessage[]>(
            {
              action: "messages",
              peer: person.id,
              ...(next ? { after: next } : {}),
            },
            run.signal,
          )
          if (run.signal.aborted || ticket !== generation) return
          if (!next) {
            setMore(incoming.length === 100)
            setLoading(false)
          }
          if (incoming.length) {
            cursor = incoming.at(-1)?.id
            acceptIncoming(incoming)
          }
          if (!next || incoming.length < 100) break
          next = incoming.at(-1)?.id
        } while (next && !run.signal.aborted)
        if (before && !run.signal.aborted && ticket === generation) {
          const recent = await props.client.request<ColleagueMessage[]>(
            { action: "messages", peer: person.id },
            run.signal,
          )
          if (ticket === generation && !run.signal.aborted) mergeMessages(recent)
        }
      } catch {
        if (!run.signal.aborted && ticket === generation) {
          setLoading(false)
          setError("暂时无法读取消息")
        }
      }
    })()
  })

  createEffect(() => {
    const person = peer()
    if (props.active === false || !person || !currentThread()?.unread || !focused() || reading() || loading() || dialog.active) return
    viewport()
    const pending = messages().filter((row) => !row.mine && row.id > acknowledged)
    if (!pending.length) return
    const ticket = generation
    const frame = requestAnimationFrame(() => {
      const list = area
      if (ticket !== generation || props.active === false || !document.hasFocus() || document.hidden || reading() || dialog.active || !list)
        return
      const bounds = list.getBoundingClientRect()
      const through = pending.findLast((row) => {
        const location = list.querySelector(`[data-message="${row.id}"]`)?.getBoundingClientRect()
        return location && location.bottom > bounds.top && location.top < bounds.bottom
      })?.id
      if (!through || through <= acknowledged) return
      acknowledged = through
      void props.client.request({ action: "read", peer: person.id, through }, lifetime.signal).catch(() => {
        if (ticket === generation && acknowledged === through) acknowledged = 0
      })
    })
    onCleanup(() => cancelAnimationFrame(frame))
  })

  async function older() {
    const person = peer()
    const before = messages()[0]?.id
    const list = area
    if (!person || !before || loading()) return
    const ticket = generation
    setLoading(true)
    try {
      const earlier = await props.client.request<ColleagueMessage[]>(
        { action: "messages", peer: person.id, before },
        lifetime.signal,
      )
      if (ticket !== generation) return
      const height = list?.scrollHeight ?? 0
      const top = list?.scrollTop ?? 0
      setMore(earlier.length === 100)
      mergeMessages(earlier)
      if (list)
        requestAnimationFrame(() => {
          if (ticket === generation) list.scrollTop = top + list.scrollHeight - height
        })
    } catch {
      if (ticket === generation) setError("暂时无法读取更早消息")
    } finally {
      if (ticket === generation) setLoading(false)
    }
  }

  function outboxUpdate(person: Colleague, item: OutboxMessage, remove = false) {
    setOutbox((entries) => {
      const current = entries[person.id] ?? []
      const exists = current.some((row) => row.request === item.request)
      return {
        ...entries,
        [person.id]: remove
          ? current.filter((row) => row.request !== item.request)
          : exists
            ? current.map((row) => (row.request === item.request ? item : row))
            : [...current, item],
      }
    })
  }

  async function send(person: Colleague, entry: OutboxMessage) {
    if (outbox()[person.id]?.some((row) => row.request === entry.request && row.status === "sending")) return
    outboxUpdate(person, { ...entry, status: "sending" })
    try {
      const result = await props.client.request<ColleagueMessage>(
        {
          action: "send",
          peer: person.id,
          request: entry.request,
          text: entry.text,
          image: entry.image,
        },
        lifetime.signal,
      )
      outboxUpdate(person, entry, true)
      if (peer()?.id === person.id) {
        mergeMessages([result])
        if (!reading() && atBottom()) requestAnimationFrame(latest)
      }
    } catch {
      if (peer()?.id === person.id && messages().some((row) => row.request === entry.request)) return
      outboxUpdate(person, { ...entry, status: "failed" })
    }
  }

  function submit() {
    const person = peer()
    if (!person) return
    const text = drafts()[person.id]?.trim() ?? ""
    const image = pictures()[person.id]
    if (!text && !image) return
    setPictures(prev => ({ ...prev, [person.id]: "" }))
    setDrafts((items) => ({ ...items, [person.id]: "" }))
    void send(person, { text, image, request: crypto.randomUUID(), status: "sending" })
    requestAnimationFrame(latest)
  }

  function share(id: string, draft: string, remainder: string, restore: () => void) {
    const person = peer()
    if (!person) return
    dialog.show(() => (
      <ColleagueShareDialog
        client={props.client}
        peer={person}
        sessionID={id}
        visible={() => props.active !== false && peer()?.id === person.id}
        restore={restore}
        onSent={(message) => {
          if (drafts()[person.id] === draft)
            setDrafts((items) => ({ ...items, [person.id]: remainder }))
          if (peer()?.id === person.id) {
            mergeMessages([message])
            if (!reading() && atBottom()) requestAnimationFrame(latest)
          }
        }}
      />
    ))
  }

  function unavailableShare(id: number, error: unknown) {
    if (!(error instanceof RequestError) || error.status !== 410) return
    const message = messages().find((row) => row.id === id)
    const state = error.shareState ?? (message?.expires && message.expires <= Date.now() ? "expired" : "revoked")
    setUnavailable((items) => ({ ...items, [id]: state }))
  }

  createEffect(() => {
    const id = reading()?.id
    if (!id || !props.client.revision() || props.active === false || cardState(messages().find((row) => row.id === id)))
      return
    const check = new AbortController()
    onCleanup(() => check.abort())
    void props.client.request({ action: "shareStatus", messageID: id }, check.signal).catch((error) => {
      if (!check.signal.aborted) unavailableShare(id, error)
    })
  })

  async function shareAction(action: ShareAction, id: number) {
    if (busy()) return
    const ticket = generation
    const controller = new AbortController()
    operation = controller
    setBusy(action)
    setProgress(undefined)
    setError("")
    try {
      const result = await props.client.request<ShareReader | { id: string }>(
        { action, messageID: id },
        controller.signal,
        setProgress,
      )
      if (ticket !== generation || controller.signal.aborted) return
      if (action === "view" && ("snapshot" in result || "archive" in result)) setReading({ id, ...result })
      else if (action === "import") props.onImport((result as { id: string }).id)
      else setMessages((rows) => rows.map((row) => (row.id === id ? { ...row, revoked: Date.now() } : row)))
    } catch (error) {
      if (ticket === generation && !controller.signal.aborted) {
        unavailableShare(id, error)
        setError(String((error as Error).message))
      }
    } finally {
      if (operation === controller) {
        operation = undefined
        setBusy(undefined)
      }
    }
  }

  function cardState(message?: ColleagueMessage) {
    if (!message) return undefined
    if (message.revoked !== null || unavailable()[message.id] === "revoked") return "分享已撤回"
    if ((message.expires !== null && message.expires <= now()) || unavailable()[message.id] === "expired")
      return "分享已到期"
  }

  const backLabel = () => reading() ? "返回私聊" : peer() ? "返回私聊列表" : "返回 AI 会话"

  return (
    <section class="colleague-chat" aria-label="同事私聊">
      <header class="colleague-heading">
        <IconButton
          icon="arrow-left"
          aria-label={backLabel()}
          title={backLabel()}
          variant="ghost"
          onClick={() => {
            if (reading()) {
              operation?.abort()
              closeReading()
              setError("")
            } else if (peer()) select()
            else props.onExit()
          }}
        />
        <div class="colleague-heading-text">
          <h1>{reading() ? "AI 会话分享" : (peer()?.name ?? "私聊")}</h1>
          <Show when={!reading() && peer()}>{(person) => <small>{person().username}</small>}</Show>
        </div>
        <Show when={peer()}>
          <Button
            variant="secondary"
            size="small"
            data-slot="colleague-return-ai"
            aria-label="返回 AI 会话"
            onClick={props.onExit}
          >
            返回 AI
          </Button>
        </Show>
      </header>
      <Show when={!props.client.connected()}>
        <p class="colleague-notice" role="status">
          正在连接内网聊天服务…
        </p>
      </Show>
      <Show when={error()}>
        <p class="colleague-notice colleague-error" role="alert">
          {error()}
        </p>
      </Show>
      <Show when={busy() && progress()}>{(value) => (
        <p class="colleague-notice" role="status">
          {value().phase === "save"
            ? `正在准备保存 ${Math.min(100, Math.floor(value().done * 100 / Math.max(1, value().total)))}%`
            : `正在读取 ${value().done}/${value().total} 块`}
        </p>
      )}</Show>
      <Show
        when={peer()}
        fallback={
          <div class="colleague-inbox">
            <label class="colleague-field">
              <span class="sr-only">搜索联系人</span>
              <input
                value={query()}
                onInput={(event) => {
                  setQuery(event.currentTarget.value)
                  setError("")
                }}
                placeholder="搜索姓名或 LDAP 账号"
                maxlength={128}
              />
            </label>
            <Show
              when={query().trim()}
              fallback={
                <For
                  each={props.client.inbox()?.rows}
                  fallback={<p class="colleague-empty">搜索一位同事，开始私聊。</p>}
                >
                  {(row) => (
                    <button
                      type="button"
                      class="colleague-thread"
                      data-unread={row.unread > 0}
                      onClick={() => {
                        select(row)
                        setLoading(true)
                      }}
                    >
                      <span class="colleague-thread-copy">
                        <span class="colleague-thread-identity">
                          <span class="colleague-thread-name">{row.name}</span>
                          <small>{row.username}</small>
                        </span>
                        <small>{row.kind === "share" ? "分享了一个 AI 会话" : row.body}</small>
                      </span>
                      <span class="colleague-thread-meta">
                        <time>{stamp(row.created)}</time>
                        <Show when={row.unread}>
                          <span class="colleague-badge" aria-label={`${row.unread} 条未读`}>
                            {row.unread > 99 ? "99+" : row.unread}
                          </span>
                        </Show>
                      </span>
                    </button>
                  )}
                </For>
              }
            >
              <For
                each={contacts()}
                fallback={<p class="colleague-empty">{searching() ? "正在搜索…" : "未找到同事"}</p>}
              >
                {(person) => (
                  <button
                    type="button"
                    class="colleague-thread"
                    onClick={() => {
                      select(person)
                      setLoading(true)
                    }}
                  >
                    <span>
                      {person.name} <small>{person.username}</small>
                    </span>
                  </button>
                )}
              </For>
            </Show>
          </div>
        }
      >
        {(person) => (
          <>
            <div class="colleague-thread-pane" hidden={!!reading()}>
              <div
                class="colleague-messages"
                ref={area}
                onScroll={(event) => {
                  const list = event.currentTarget
                  const bottom = list.scrollHeight - list.scrollTop - list.clientHeight < 12
                  setAtBottom(bottom)
                  if (bottom) setUnseen(false)
                  setViewport((value) => value + 1)
                }}
              >
                <Show when={more()}>
                  <Button variant="ghost" size="small" disabled={loading()} onClick={() => void older()}>
                    更早消息
                  </Button>
                </Show>
                <Show when={loading() && !messages().length}>
                  <p role="status">正在读取私聊…</p>
                </Show>
                <For each={messages()}>
                  {(message) => (
                    <article class="colleague-message" data-mine={message.mine} data-message={message.id}>
                      <div class="colleague-bubble" classList={{ "colleague-share-card": message.kind === "share" }}>
                        <Show
                          when={message.kind === "share"}
                          fallback={<span class="colleague-message-text">{message.body}</span>}
                        >
                          <span class="colleague-share-kind">AI 会话分享</span>
                          <strong class="colleague-share-title">{message.body}</strong>
                          <Show when={!cardState(message)} fallback={<small>{cardState(message)}</small>}>
                            <div class="colleague-actions colleague-card-actions">
                              <Button
                                size="small"
                                variant="secondary"
                                disabled={!!busy()}
                                onClick={() => void shareAction("view", message.id)}
                              >
                                查看会话
                              </Button>
                              <Show when={message.mine}>
                                <Button
                                  size="small"
                                  variant="ghost"
                                  disabled={!!busy()}
                                  onClick={() => void shareAction("revoke", message.id)}
                                >
                                  撤回
                                </Button>
                              </Show>
                            </div>
                          </Show>
                        </Show>
                      </div>
                      <Show when={message.image}>
                        <Show when={Number(message.expires) > now()} fallback={<small>图片已过期</small>}>
                          <ChatImage client={props.client} id={message.id} />
                        </Show>
                      </Show>
                      <small class="colleague-message-state">
                        {stamp(message.created)}
                        <Show when={message.mine}>
                          <span data-read={wasRead(message)}> · {wasRead(message) ? "已读" : "已发送"}</span>
                        </Show>
                      </small>
                    </article>
                  )}
                </For>
                <For each={outbox()[person().id]}>
                  {(entry) => (
                    <article class="colleague-message" data-mine="true">
                      <div class="colleague-bubble colleague-message-text">{entry.text}</div>
                      <Show when={entry.image}><small>截图附件</small></Show>
                      <Show when={entry.status === "failed"} fallback={<small role="status">发送中…</small>}>
                        <Button variant="ghost" size="small" onClick={() => void send(person(), entry)}>
                          发送失败 · 重试
                        </Button>
                      </Show>
                    </article>
                  )}
                </For>
              </div>
              <Show when={unseen()}>
                <Button size="small" variant="ghost" onClick={latest}>
                  查看新消息
                </Button>
              </Show>
              <Show when={pictures()[person().id]}>{image => <div>
                <img width="100" alt="待发送截图" src={`data:image/png;base64,${image()}`} />
                <button onClick={() => setPictures(prev => ({ ...prev, [person().id]: "" }))}>移除</button>
              </div>}</Show>
              <ColleagueComposer
                hasImage={!!pictures()[person().id]}
                screenshot={<CaptureButton scope={JSON.stringify([props.client.account(),person().id])} disabled={!!pictures()[person().id]} onImage={image => setPictures(prev => ({ ...prev, [person().id]: image }))} />}
                recipient={person().name}
                value={drafts()[person().id] ?? ""}
                sessions={props.sessions()}
                onInput={(value) => setDrafts((items) => ({ ...items, [person().id]: value }))}
                onSend={submit}
                onShare={share}
                formatTime={stamp}
              />
            </div>
            <Show when={reading()}>
              {(entry) => (
                <>
                  <div class="colleague-messages">
                    <div class="colleague-reader-info">
                      <h2>
                        {entry().archive?.title || entry().snapshot?.sessions.find((item) => item.id === entry().snapshot?.root)?.title ||
                          "AI 会话"}
                      </h2>
                      <small>
                        {messages().find((row) => row.id === entry().id)?.mine
                          ? "我分享的会话"
                          : `${person().name}分享`}
                      </small>
                    </div>
                    <Show
                      when={!cardState(messages().find((row) => row.id === entry().id))}
                      fallback={<p role="status">{cardState(messages().find((row) => row.id === entry().id))}</p>}
                    >
                      <Show when={entry().snapshot}>{(value) => <ColleagueTranscript snapshot={value()} />}</Show>
                      <Show when={entry().archive}>{(value) => (
                        <ColleagueArchiveTranscript client={props.client} archive={value()} onError={(error) => unavailableShare(entry().id, error)} />
                      )}</Show>
                    </Show>
                  </div>
                  <div class="colleague-actions colleague-reader-actions">
                    <Button
                      variant="primary"
                      disabled={
                        !!busy() || (!entry().saved && !!cardState(messages().find((row) => row.id === entry().id)))
                      }
                      onClick={() => {
                        const saved = entry().saved
                        if (saved) props.onImport(saved)
                        else void shareAction("import", entry().id)
                      }}
                    >
                      {entry().saved ? "打开我的会话" : busy() === "import" ? "正在保存…" : "保存为我的会话并续问"}
                    </Button>
                  </div>
                </>
              )}
            </Show>
          </>
        )}
      </Show>
    </section>
  )
}
