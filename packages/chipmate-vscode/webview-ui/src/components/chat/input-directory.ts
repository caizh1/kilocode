import { batch, createEffect, createSignal, on, onCleanup, untrack } from "solid-js"
import { useVSCode } from "../../context/vscode"
import type { ConversationNavigationMode } from "./conversation-navigation"

export type InputEntry = { messageID: string; timestamp: number; preview: string }
type Page = { entries: InputEntry[]; before?: string; next?: string; ready: boolean; back: (string | undefined)[] }
const empty = (): Page => ({ entries: [], ready: false, back: [] })
const windowSize = 2048

/** 目录有自己的游标与内存上限。翻目录不会向正文列表派发历史页。 */
export function createInputDirectory(session: () => string | undefined, mode: () => ConversationNavigationMode, revert: () => string) {
  const vscode = useVSCode()
  const [query, setQuery] = createSignal("")
  const [normal, setNormal] = createSignal<Page>(empty())
  const [search, setSearch] = createSignal<Page>(empty())
  const [loading, setLoading] = createSignal(false)
  const [error, setError] = createSignal("")
  const term = () => query().trim()
  const page = () => term() ? search() : normal()
  const local = () => !session() || !!session()?.startsWith("cloud:")
  type Read = { before?: string; append?: boolean; back?: Page["back"] }
  let pending: (Read & { id: string; term: string }) | undefined
  let failed: Read | undefined
  let timer: ReturnType<typeof setTimeout> | undefined

  function cancel() {
    clearTimeout(timer)
    if (pending) vscode.postMessage({ type: "cancelInputDirectory", requestId: pending.id })
    pending = undefined
    setLoading(false)
  }
  function read(options: Read = {}) {
    const sessionID = session()
    if (!sessionID || local() || mode() !== "inputs") return
    cancel()
    const id = crypto.randomUUID()
    failed = undefined
    pending = { ...options, id, term: term() }
    setLoading(true)
    setError("")
    vscode.postMessage({ type: "inputDirectory", sessionID, requestId: id, before: options.before, search: term() || undefined })
  }
  function older() {
    const current = page()
    if (pending || !current.next) return
    if (current.entries.length + 80 > windowSize) {
      read({ before: current.next, back: [...current.back, current.before] })
    } else read({ before: current.next, append: true })
  }
  function newer() {
    const stack = page().back
    if (!stack.length) return
    read({ before: stack.at(-1), back: stack.slice(0, -1) })
  }

  createEffect(on([session, revert, mode, term], ([id, boundary, active, value], previous) => {
    cancel()
    failed = undefined
    setError("")
    if (id !== previous?.[0] || boundary !== previous?.[1]) {
      setNormal(empty())
      setSearch(empty())
      if (value) { setQuery(""); return }
    }
    if (value !== previous?.[3]) setSearch(empty())
    if (active !== "inputs") {
      if (value) setQuery("")
      return
    }
    if (local()) return
    if (value) timer = setTimeout(() => read(), 120)
    else if (!normal().ready) read()
    onCleanup(cancel)
  }))
  onCleanup(vscode.onMessage(message => {
    if (message.type === "messageRemoved" && message.sessionID === session()) {
      for (const update of [setNormal, setSearch]) update(p => ({ ...p, entries:p.entries.filter(e => e.messageID !== message.messageID) }))
      return
    }
    if (message.type === "messageCreated" && message.message.role === "user" && message.message.sessionID === session()) {
      // 新提问仅刷新最近目录，不在每个推理增量上重算列表。
      setNormal(empty())
      if (mode() === "inputs" && !term()) read()
      return
    }
    if (message.type !== "inputDirectory" || message.sessionID !== session() || message.requestId !== pending?.id) return
    const request = pending
    pending = undefined
    setLoading(false)
    if (message.error) { failed = request; setError(message.error); return }
    const update = request.term ? setSearch : setNormal
    const previous = untrack(page)
    const entries = request.append ? previous.entries.concat(message.items ?? []) : message.items ?? []
    batch(() => {
      update({ entries, before: request.append ? previous.before : request.before, next: message.cursor, ready: true, back: request.back ?? previous.back })
      // 空页也有有效游标，不能把仅含助手或摘要的一页当作会话开头。
      if (!entries.length && message.cursor) read({ before: message.cursor, append: true })
    })
  }))
  return { query, setQuery, page, local, loading, error, older, newer, back: () => page().back, retry: () => { if (failed) read(failed) } }
}
