import { createEffect, createMemo, createSignal, on, onCleanup, type Accessor } from "solid-js"
import type { ExtensionMessage, WebviewMessage } from "../types/messages"
import { useEnterprise } from "./enterprise"

const READ_TIMEOUT_MS = 15_000
type Read = { id: string; timeout: ReturnType<typeof setTimeout>; slow?: boolean }

export interface SessionReadsUI {
  canReadSessions?: Accessor<boolean>
  sessionListLoading?: Accessor<boolean>
  sessionListFailed?: Accessor<boolean>
  messageLoadFailed?: Accessor<boolean>
  retryMessages?: () => void
}

export function createSessionReads(options: {
  connected: Accessor<boolean>
  focused: Accessor<string | undefined>
  cached: (id: string) => boolean
  loading: (loading: boolean) => void
  failed: (id: string) => void
  post: (message: WebviewMessage) => void
  limit: number
}) {
  const enterprise = useEnterprise()
  const ready = createMemo(() => options.connected() && enterprise().authenticated && enterprise().phase !== "recovering")
  const [listLoading, setListLoading] = createSignal(false)
  const [listFailed, setListFailed] = createSignal(false)
  const [messageFailed, setMessageFailed] = createSignal(false)
  let list: Read | undefined
  let message: (Read & { sessionID: string }) | undefined
  let listRevision = 0
  let listWanted = false
  let deferred: string | undefined

  function finishList(failed: boolean) {
    clearTimeout(list?.timeout)
    list = undefined
    setListLoading(false)
    setListFailed(failed)
  }

  function finishMessage(failed: boolean) {
    const current = message
    if (!current) return
    clearTimeout(current.timeout)
    message = undefined
    if (current.sessionID !== options.focused()) return
    options.loading(false)
    setMessageFailed(failed)
    if (failed) options.failed(current.sessionID)
  }

  function loadSessions(recoveryId?: string) {
    if (list && !list.slow) return
    if (!ready()) {
      listWanted = true
      setListFailed(true)
      return
    }
    listWanted = false
    const id = crypto.randomUUID()
    list = { id, timeout: setTimeout(() => {
      if (list?.id !== id) return
      list.slow = true
      setListLoading(false)
      setListFailed(true)
    }, READ_TIMEOUT_MS) }
    setListLoading(true)
    setListFailed(false)
    options.post({ type: "loadSessions", requestId: id, recoveryId })
  }

  function clearFocus() {
    deferred = undefined
    finishMessage(false)
    setMessageFailed(false)
  }

  function focus(sessionID: string, cached: boolean, recoveryId?: string) {
    if (message?.sessionID === sessionID && !message.slow) return
    clearFocus()
    if (!ready()) {
      deferred = sessionID
      if (!cached) {
        options.loading(false)
        options.failed(sessionID)
        setMessageFailed(true)
      }
      return
    }
    if (cached) {
      options.post({ type: "loadMessages", sessionID, mode: "focus", recoveryId })
      return
    }
    const requestId = crypto.randomUUID()
    options.loading(true)
    message = { id: requestId, sessionID, timeout: setTimeout(() => {
      if (message?.id !== requestId || options.focused() !== sessionID) return
      message.slow = true
      options.loading(false)
      setMessageFailed(true)
      options.failed(sessionID)
    }, READ_TIMEOUT_MS) }
    options.post({ type: "loadMessages", sessionID, mode: "replace", limit: options.limit, requestId, recoveryId })
  }

  let wasReady = false
  createEffect(on(ready, (available) => {
    if (!available) {
      if (list) {
        listWanted = true
        finishList(true)
      }
      if (message) {
        deferred = message.sessionID
        finishMessage(true)
      }
      return
    }
    const recoveryId = wasReady ? enterprise().requestId : undefined
    if (listWanted || wasReady) loadSessions(recoveryId)
    const current = options.focused()
    const id = deferred ?? (wasReady && current && !current.startsWith("cloud:") ? current : undefined)
    wasReady = true
    deferred = undefined
    if (id && id === current) focus(id, options.cached(id), recoveryId)
  }))

  function acceptsList(event: Extract<ExtensionMessage, { type: "sessionsLoaded" }>) {
    if (event.requestId && event.requestId !== list?.id) return false
    if (event.requestId || (!list && listFailed())) finishList(false)
    if (event.revision === undefined) return true
    if (event.revision <= listRevision) return false
    listRevision = event.revision
    return true
  }

  function accepts(event: ExtensionMessage) {
    if (event.type === "sessionReadFailed") {
      if (event.requestId === list?.id) finishList(true)
      if (event.requestId === message?.id) finishMessage(true)
      return false
    }
    if (event.type === "sessionsLoaded") return ready() && acceptsList(event)
    if (event.type === "messagesLoaded") {
      if (!ready()) return false
      if (event.requestId && (event.requestId !== message?.id || event.sessionID !== options.focused())) return false
      if (event.requestId) finishMessage(false)
    }
    return true
  }

  onCleanup(() => {
    clearTimeout(list?.timeout)
    clearTimeout(message?.timeout)
  })
  return {
    accepts, clearFocus, focus, loadSessions,
    pending: (id: string) => message?.sessionID === id && !message.slow,
    ui: {
      canReadSessions: ready, sessionListLoading: listLoading, sessionListFailed: listFailed, messageLoadFailed: messageFailed,
      retryMessages: () => {
        const id = options.focused()
        if (id && ready()) focus(id, false)
      },
    } satisfies SessionReadsUI,
  }
}
