import { createEffect, createSignal, For, onCleanup, Show } from "solid-js"
import { Button } from "@chipmate/chipmate-ui/button"
import { Dialog } from "@chipmate/chipmate-ui/dialog"
import { useDialog } from "@chipmate/chipmate-ui/context/dialog"
import type {
  Colleague,
  ColleagueArchive,
  ColleagueMessage,
  ColleagueProgress,
} from "../../../../src/shared/colleague-messaging"
import type { ColleagueClient } from "./colleague-client"
import { ColleagueArchiveTranscript } from "./ColleagueArchiveTranscript"

export function ColleagueShareDialog(props: {
  client: ColleagueClient
  sessionID: string
  peer?: Colleague
  visible?: () => boolean
  restore?: () => void
  onSent?: (message: ColleagueMessage) => void
}) {
  const dialog = useDialog()
  const owner = props.client.account()
  createEffect(() => {
    if (props.client.account() !== owner || props.visible?.() === false) dialog.close()
  })
  const lifetime = new AbortController()
  const [peer, setPeer] = createSignal(props.peer)
  const [search, setSearch] = createSignal("")
  const [matches, setMatches] = createSignal<Colleague[]>([])
  const [prepared, setPrepared] = createSignal<{ draft: string; archive: ColleagueArchive }>()
  const [busy, setBusy] = createSignal<"prepare" | "send">()
  const [error, setError] = createSignal("")
  const [searchError, setSearchError] = createSignal("")
  const [searching, setSearching] = createSignal(false)
  const [sent, setSent] = createSignal(false)
  const [status, setStatus] = createSignal("")
  const [progress, setProgress] = createSignal<ColleagueProgress>()

  onCleanup(() => {
    lifetime.abort()
    const archive = prepared()?.archive.id
    if (archive && props.client.account() === owner)
      void props.client.request({ action: "drop", archive }).catch(() => false)
  })

  createEffect(() => {
    const query = search().trim()
    setMatches([])
    setSearchError("")
    setSearching(!!query)
    if (!query) return
    const request = new AbortController()
    const timer = setTimeout(
      () =>
        void props.client
          .request<Colleague[]>({ action: "contacts", query }, request.signal)
          .then(
            (result) => {
              if (!request.signal.aborted) setMatches(result)
            },
            () => {
              if (!request.signal.aborted) setSearchError("暂时无法搜索联系人")
            },
          )
          .finally(() => {
            if (!request.signal.aborted) setSearching(false)
          }),
      180,
    )
    onCleanup(() => {
      clearTimeout(timer)
      request.abort()
    })
  })

  async function prepare() {
    setBusy("prepare")
    setError("")
    try {
      while (!lifetime.signal.aborted) {
        try {
          setPrepared(await props.client.request({ action: "prepare", sessionID: props.sessionID }, lifetime.signal, (value) => {
            setStatus(`已处理 ${Math.ceil(value.done / 1024).toLocaleString()} KiB，正在准备会话预览…`)
          }))
          setStatus("")
          return
        } catch (error) {
          if (lifetime.signal.aborted) return
          if ((error as { status?: number }).status !== 409) throw error
          setStatus("会话仍在生成，正在等待当前轮次完成…")
          await new Promise<void>((resolve) => {
            const timer = setTimeout(done, 1_500)
            function done() {
              clearTimeout(timer)
              lifetime.signal.removeEventListener("abort", done)
              resolve()
            }
            lifetime.signal.addEventListener("abort", done, { once: true })
          })
        }
      }
    } catch (error) {
      if (!lifetime.signal.aborted) setError(String((error as Error).message))
    } finally {
      setBusy(undefined)
    }
  }
  void prepare()

  async function send() {
    const selected = peer()
    const preview = prepared()
    if (!selected || !preview || busy() || sent()) return
    setBusy("send")
    setError("")
    setProgress(undefined)
    try {
      const message = await props.client.request<ColleagueMessage>(
        { action: "share", peer: selected.id, draft: preview.draft },
        lifetime.signal,
        setProgress,
      )
      props.onSent?.(message)
      setSent(true)
      setStatus(`已发给 ${selected.name}`)
    } catch (error) {
      if (!lifetime.signal.aborted) setError(String((error as Error).message))
    } finally {
      setBusy(undefined)
    }
  }

  return (
    <Dialog
      title="分享给同事"
      class="colleague-share-dialog"
      fit
      onCloseAutoFocus={(event) => {
        if (!props.restore || !props.visible?.() || props.client.account() !== owner) return
        event.preventDefault()
        props.restore()
      }}
    >
      <div class="colleague-dialog">
        <Show when={!props.peer}>
          <label class="colleague-field">
            收件人
            <input
              value={search()}
              disabled={sent() || busy() === "send"}
              maxlength={128}
              onInput={(event) => {
                setSearch(event.currentTarget.value)
                setPeer(undefined)
              }}
              placeholder="搜索姓名或 LDAP 账号"
            />
          </label>
          <div class="colleague-contact-options">
            <For each={matches()}>
              {(contact) => (
                <Button
                  variant={peer()?.id === contact.id ? "primary" : "secondary"}
                  size="small"
                  aria-pressed={peer()?.id === contact.id}
                  disabled={sent() || busy() === "send"}
                  onClick={() => setPeer(contact)}
                >
                  {contact.name} · {contact.username}
                </Button>
              )}
            </For>
          </div>
          <Show when={search().trim() && !matches().length && !searchError()}>
            <p role="status">{searching() ? "正在搜索…" : "未找到同事"}</p>
          </Show>
          <Show when={searchError()}>
            <p role="status">{searchError()}</p>
          </Show>
        </Show>
        <Show when={peer()}>
          {(person) => (
            <p class="colleague-recipient">
              收件人 {person().name} · {person().username}
            </p>
          )}
        </Show>
        <Show when={prepared()} fallback={busy() && !status() ? <p role="status">正在准备会话预览…</p> : undefined}>
          {(item) => (
            <section class="colleague-preview" aria-label="AI 会话预览">
              <h2>{item().archive.title}</h2>
              <ColleagueArchiveTranscript client={props.client} archive={item().archive} />
            </section>
          )}
        </Show>
        <Show when={status()}>
          <p role="status">{status()}</p>
        </Show>
        <Show when={busy() === "send" && progress()}>
          {(value) => (
            <p role="status">
              正在发送 {value().done}/{value().total} 块
            </p>
          )}
        </Show>
        <Show when={error()}>
          <p role="alert">{error()}</p>
        </Show>
        <div class="colleague-actions">
          <Button variant="ghost" onClick={() => dialog.close()}>
            {sent() ? "完成" : "取消"}
          </Button>
          <Show when={!sent()}>
            <Show
              when={prepared()}
              fallback={error() ? <Button onClick={() => void prepare()}>重试</Button> : undefined}
            >
              <Button variant="primary" disabled={!!busy() || !peer()} onClick={() => void send()}>
                {busy() === "send" ? "正在分享…" : error() ? "重试发送" : "确认分享"}
              </Button>
            </Show>
          </Show>
        </div>
      </div>
    </Dialog>
  )
}
