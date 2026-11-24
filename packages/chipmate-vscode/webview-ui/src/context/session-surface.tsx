import {
  batch,
  createContext,
  createEffect,
  createMemo,
  createSignal,
  onCleanup,
  useContext,
  type Accessor,
  type ParentComponent,
} from "solid-js"
import type {
  ChatSurfaceKind,
  MainEditorPanelStateV1,
  SessionSurfaceDraft,
  SessionSurfaceDraftContent,
  SessionSurfaceKey,
  SessionSurfaceState,
} from "../../../src/shared/session-surface"
import { sameSessionSurfaceKey, sameSubmissionDraft, sessionSurfaceKey } from "../../../src/shared/session-surface"
import { useVSCode } from "./vscode"
import { measureWebviewStall } from "./conversation-trace"
import type { DraftTraceKind } from "../../../src/shared/conversation-trace"

type SessionSurfaceContextValue = {
  id: Accessor<string | undefined>
  kind: Accessor<ChatSurfaceKind>
  pinnedKey: Accessor<SessionSurfaceKey | undefined>
  activeKey: Accessor<SessionSurfaceKey | undefined>
  state: Accessor<SessionSurfaceState | undefined>
  draft: Accessor<SessionSurfaceDraft | undefined>
  canMutate: Accessor<boolean>
  setActive: (key: SessionSurfaceKey) => void
  switchActive: (key: SessionSurfaceKey, operationId?: string, current?: () => boolean, started?: number) => Promise<void>
  restoring: Accessor<boolean>
  retryBinding: () => void
  bindingFailed: Accessor<boolean>
  traceInput: (stage: "input-ready" | "first-input") => void
  stageDraft: (content: SessionSurfaceDraftContent) => void
  updateDraft: (content: SessionSurfaceDraftContent) => number
  commitDraft: (content: SessionSurfaceDraftContent, operationId?: string, latest?: SessionSurfaceDraftContent) => Promise<{ key: SessionSurfaceKey; revision: number }>
  flushDraft: () => Promise<{ key: SessionSurfaceKey; clientSeq: number; revision: number }>
  openMain: () => void
  returnToSidebar: () => void
  focusOwner: () => void
}

const SessionSurfaceContext = createContext<SessionSurfaceContextValue>()

export const SessionSurfaceProvider: ParentComponent<{ unmanaged?: boolean; ackTimeoutMs?: number }> = (props) => {
  const vscode = useVSCode()
  const [id, setId] = createSignal<string>()
  const [kind, setKind] = createSignal<ChatSurfaceKind>("sidebar")
  const [pinnedKey, setPinnedKey] = createSignal<SessionSurfaceKey>()
  const [activeKey, setActiveKey] = createSignal<SessionSurfaceKey>()
  const [state, setState] = createSignal<SessionSurfaceState>()
  const [draft, setDraft] = createSignal<SessionSurfaceDraft>()
  const [restoring, setRestoring] = createSignal(false)
  const [bindingFailed, setBindingFailed] = createSignal(false)
  const snapshots = new Map<string, { generation: string; draft: SessionSurfaceDraft }>()
  let generation: string | undefined
  let binding: { id: string; key: SessionSurfaceKey; started: number; timeout: ReturnType<typeof setTimeout>; stop?: () => void } | undefined
  let inputOperation: { id: string; key: SessionSurfaceKey; started: number; ready?: boolean; typed?: boolean } | undefined
  let notice: ReturnType<typeof setTimeout> | undefined
  const clearBindingWait = (keepPending = false) => {
    clearTimeout(notice)
    if (binding) {
      clearTimeout(binding.timeout)
      binding.stop?.()
      binding.stop = undefined
    }
    if (!keepPending) binding = undefined
    setRestoring(false)
  }
  const traceInput = (stage: "input-ready" | "first-input") => {
    const op = inputOperation
    if (!op || !sameSessionSurfaceKey(op.key, activeKey()) || (stage === "input-ready" ? op.ready : op.typed)) return
    if (stage === "input-ready") op.ready = true
    else op.typed = true
    vscode.trace({ stage, operationId: op.id, sessionID: op.key.id, elapsed: performance.now() - op.started })
  }
  let clientSeq = vscode.getState<{ sessionSurfaceClientSeq?: number }>()?.sessionSurfaceClientSeq ?? 0
  type PendingAck = {
    key: SessionSurfaceKey
    kind: DraftTraceKind
    timeout: ReturnType<typeof setTimeout>
    operationId?: string
    started: number
    resolve: (value: { key: SessionSurfaceKey; clientSeq: number; revision: number }) => void
    reject: (reason: Error) => void
  }
  type StagedDraft = {
    content: SessionSurfaceDraftContent
    serialized: string
    sentContent?: string
    sentSeq: number
    ackedSeq: number
    revision: number
  }
  const stagedDrafts = new Map<string, StagedDraft>()
  const terminalSequences = new Map<number, { key: SessionSurfaceKey; status: "acked" | "rejected" }>()
  const pendingAcks = new Map<number, Set<PendingAck>>()

  const rememberTerminal = (sequence: number, key: SessionSurfaceKey, status: "acked" | "rejected") => {
    terminalSequences.set(sequence, { key, status })
    if (terminalSequences.size <= 256) return
    const oldest = terminalSequences.keys().next().value
    if (oldest !== undefined) terminalSequences.delete(oldest)
  }

  type DraftReply = Extract<ExtensionMessage, { type: "sessionSurface.draft.ack" | "sessionSurface.draft.rejected" }>

  const matchesDraftReply = (waiter: PendingAck, reply: DraftReply) =>
    sameSessionSurfaceKey(waiter.key, reply.key) &&
    (!reply.draftKind || (waiter.kind === reply.draftKind && waiter.operationId === reply.operationId))

  const rejectPendingAcks = (message: string, key?: SessionSurfaceKey, sequence?: number, reply?: DraftReply) => {
    for (const [clientSequence, pending] of pendingAcks) {
      if (sequence !== undefined && clientSequence !== sequence) continue
      for (const waiter of pending) {
        if (key && !sameSessionSurfaceKey(key, waiter.key)) continue
        if (reply && !matchesDraftReply(waiter, reply)) continue
        clearTimeout(waiter.timeout)
        waiter.reject(new Error(message))
        pending.delete(waiter)
      }
      if (pending.size === 0) pendingAcks.delete(clientSequence)
    }
  }

  const resolvePendingAcks = (reply: Extract<DraftReply, { type: "sessionSurface.draft.ack" }>) => {
    const { key, clientSeq: sequence, revision } = reply
    const pending = pendingAcks.get(sequence)
    let elapsed: number | undefined
    for (const waiter of pending ?? []) {
      if (!matchesDraftReply(waiter, reply)) continue
      clearTimeout(waiter.timeout)
      elapsed = performance.now() - waiter.started
      waiter.resolve({ key, clientSeq: sequence, revision })
      pending?.delete(waiter)
    }
    if (pending?.size === 0) pendingAcks.delete(sequence)
    if (reply.operationId) vscode.trace({
      stage: "draft-consumed", operationId: reply.operationId, sessionID: key.id, draftKind: reply.draftKind,
      clientSeq: sequence, revision, elapsed,
    })
  }

  const waitForAck = (key: SessionSurfaceKey, sequence: number, kind: DraftTraceKind, timeoutMessage: string, operationId?: string, timeoutMs = props.ackTimeoutMs ?? 5000) =>
    new Promise<{ key: SessionSurfaceKey; clientSeq: number; revision: number }>((resolve, reject) => {
      const timeout = setTimeout(() => {
        const pending = pendingAcks.get(sequence)
        if (pending) {
          for (const waiter of pending) {
            if (waiter.resolve !== resolve) continue
            pending.delete(waiter)
            break
          }
          if (pending.size === 0) pendingAcks.delete(sequence)
        }
        if (operationId) vscode.trace({ stage: "draft-timeout", operationId, sessionID: key.id, draftKind: kind, clientSeq: sequence, elapsed: performance.now() - waiter.started })
        reject(new Error(timeoutMessage))
      }, timeoutMs)
      const waiter: PendingAck = { key, kind, timeout, operationId, started: performance.now(), resolve, reject }
      const pending = pendingAcks.get(sequence) ?? new Set<PendingAck>()
      pending.add(waiter)
      pendingAcks.set(sequence, pending)
    })

  const applyState = (next: SessionSurfaceState) => {
    const key = activeKey()
    if (key && !sameSessionSurfaceKey(key, next.key)) return false
    batch(() => {
      if (!key) setActiveKey(next.key)
      setState(next)
    })
    if (next.token && generation && generation !== next.token.generation) snapshots.clear()
    generation = next.token?.generation ?? generation
    vscode.setSessionSurfaceCredential(next.token ? { key: next.key, token: next.token } : undefined)
    persistPanelState()
    return true
  }

  const clearBinding = () => {
    rejectPendingAcks("会话所有权已切换")
    vscode.setSessionSurfaceCredential(undefined)
    setState(undefined)
    setDraft(undefined)
  }

  const persistPanelState = () => {
    if (kind() !== "main-editor") return
    const key = activeKey() ?? pinnedKey()
    if (!key) return
    const current = vscode.getState<Record<string, unknown>>() ?? {}
    const value: MainEditorPanelStateV1 = {
      sessionSurfaceVersion: 1,
      key,
      directory: state()?.directory,
      title: state()?.title,
      draftRevision: draft()?.revision ?? state()?.draftRevision ?? 0,
    }
    vscode.setState({ ...current, ...value })
  }

  type ExtensionMessage = Parameters<Parameters<typeof vscode.onMessage>[0]>[0]
  const applyDraftSnapshot = (next: SessionSurfaceDraft) => {
    if (activeKey() && !sameSessionSurfaceKey(activeKey(), next.key)) return
    const id = sessionSurfaceKey(next.key)
    const staged = stagedDrafts.get(id)
    const current = draft()
    const revision = Math.max(staged?.revision ?? 0, current?.revision ?? 0)
    if (next.revision < revision) return
    if (generation) {
      snapshots.delete(id)
      snapshots.set(id, { generation, draft: next })
      if (snapshots.size > 32) snapshots.delete(snapshots.keys().next().value!)
    }
    if (staged && (staged.ackedSeq < staged.sentSeq || staged.serialized !== staged.sentContent)) {
      staged.revision = Math.max(staged.revision, next.revision)
      setDraft({ ...next, content: staged.content })
      persistPanelState()
      return
    }
    const serialized = JSON.stringify(next.content)
    stagedDrafts.set(id, {
      content: next.content,
      serialized,
      sentContent: serialized,
      sentSeq: staged?.sentSeq ?? 0,
      ackedSeq: staged?.sentSeq ?? 0,
      revision: next.revision,
    })
    setDraft(next)
    persistPanelState()
  }

  type DraftRejection = Extract<DraftReply, { type: "sessionSurface.draft.rejected" }>
  const applyRejectedState = (message: DraftRejection, waiting: boolean) => {
    if (!sameSessionSurfaceKey(activeKey(), message.key)) return
    const staged = stagedDrafts.get(sessionSurfaceKey(message.key))
    if (!waiting && staged?.sentSeq !== message.clientSeq) return
    const current = state()?.token
    const reply = message.state.token
    if (current && reply && (current.generation !== reply.generation || current.epoch > reply.epoch)) return
    applyState(message.state)
  }

  const applyDraftRejection = (message: DraftRejection) => {
    const waiting = [...(pendingAcks.get(message.clientSeq) ?? [])].some((waiter) => matchesDraftReply(waiter, message))
    if (message.draftKind === "barrier" && !waiting) {
      if (message.operationId) vscode.trace({
        stage: "draft-consumed", operationId: message.operationId, sessionID: message.key.id,
        clientSeq: message.clientSeq, draftKind: message.draftKind, result: "已忽略过期回执",
      })
      return
    }
    if (message.draftKind !== "barrier") {
      const terminal = terminalSequences.get(message.clientSeq)
      if (terminal?.status === "acked" && sameSessionSurfaceKey(terminal.key, message.key)) return
      rememberTerminal(message.clientSeq, message.key, "rejected")
      const staged = stagedDrafts.get(sessionSurfaceKey(message.key))
      if (staged?.sentSeq === message.clientSeq) staged.sentContent = undefined
    }
    if (message.operationId) vscode.trace({
      stage: "draft-consumed", operationId: message.operationId, sessionID: message.key.id,
      clientSeq: message.clientSeq, draftKind: message.draftKind, result: "拒绝",
    })
    rejectPendingAcks("草稿提交被拒绝，请重试", message.key, message.clientSeq, message)
    applyRejectedState(message, waiting)
  }

  const applyDraftAck = (message: Extract<ExtensionMessage, { type: "sessionSurface.draft.ack" }>) => {
    if (message.draftKind !== "barrier") {
      const terminal = terminalSequences.get(message.clientSeq)
      if (terminal?.status === "rejected" && sameSessionSurfaceKey(terminal.key, message.key)) return
      rememberTerminal(message.clientSeq, message.key, "acked")
    }
    const current = vscode.getState<Record<string, unknown>>() ?? {}
    vscode.setState({ ...current, sessionSurfaceClientSeq: Math.max(clientSeq, message.clientSeq) })
    const staged = stagedDrafts.get(sessionSurfaceKey(message.key))
    if (staged) {
      staged.ackedSeq = Math.max(staged.ackedSeq, message.clientSeq)
      staged.revision = Math.max(staged.revision, message.revision)
    }
    if (sameSessionSurfaceKey(activeKey(), message.key)) {
      const currentDraft = draft()
      if (currentDraft && currentDraft.revision < message.revision) {
        setDraft({ ...currentDraft, revision: message.revision, content: staged?.content ?? currentDraft.content })
      }
      persistPanelState()
    }
    resolvePendingAcks(message)
  }

  const handleDraftMessage = (message: ExtensionMessage) => {
    if (message.type === "sessionSurface.draft.snapshot") {
      applyDraftSnapshot(message.draft)
      return true
    }
    if (message.type === "sessionSurface.draft.flushRequested") {
      const key = activeKey()
      if (key && !sameSessionSurfaceKey(key, message.key)) {
        vscode.postMessage({ type: "sessionSurface.draft.flushFailed", key: message.key })
        return true
      }
      void flushDraft().catch(() => {
        vscode.postMessage({ type: "sessionSurface.draft.flushFailed", key: message.key })
      })
      return true
    }
    if (message.type === "sessionSurface.draft.rejected") {
      applyDraftRejection(message)
      return true
    }
    if (message.type !== "sessionSurface.draft.ack") return false
    applyDraftAck(message)
    return true
  }

  const applyBinding = (message: Extract<ExtensionMessage, { type: "sessionSurface.binding" }>) => {
    const pending = binding
    if (!pending || pending.id !== message.operationId || !sameSessionSurfaceKey(pending.key, message.state.key)) return
    const cached = snapshots.get(sessionSurfaceKey(pending.key))
    const snapshot = message.draft ?? (cached?.generation === message.generation &&
      cached.draft.revision === message.state.draftRevision ? cached.draft : undefined)
    clearBindingWait()
    if (!snapshot) {
      setBindingFailed(true)
      return
    }
    batch(() => {
      setBindingFailed(false)
      applyState(message.state)
      generation = message.generation
      applyDraftSnapshot(snapshot)
    })
    vscode.trace({ stage: "binding-applied", operationId: pending.id, sessionID: pending.key.id,
      revision: snapshot.revision, elapsed: performance.now() - pending.started, result: message.state.token ? "可写" : "只读" })
    return
  }

  const retainUnconfirmedDrafts = () => {
    for (const [key, staged] of stagedDrafts) {
      if (staged.sentSeq === staged.ackedSeq && staged.serialized === staged.sentContent) {
        stagedDrafts.delete(key)
      } else {
        stagedDrafts.set(key, { content: staged.content, serialized: staged.serialized, sentSeq: 0, ackedSeq: 0, revision: 0 })
      }
    }
  }

  const unsubscribe = vscode.onMessage((message) => {
    if (message.type === "sessionSurface.bootstrap") {
      clearBindingWait()
      snapshots.clear()
      generation = undefined
      setBindingFailed(false)
      clearBinding()
      retainUnconfirmedDrafts()
      readySignature = ""
      batch(() => {
        setKind(message.kind)
        setPinnedKey(message.pinnedKey)
        if (message.pinnedKey) setActiveKey(message.pinnedKey)
        setId(message.surfaceId)
      })
      persistPanelState()
      return
    }
    if (message.type === "sessionSurface.bindingFailed") {
      if (binding?.id !== message.operationId) return
      clearBindingWait()
      setBindingFailed(true)
      return
    }
    if (message.type === "sessionSurface.binding") return applyBinding(message)
    if (message.type === "sessionSurface.state") {
      applyState(message.state)
      return
    }
    if (binding && message.type === "sessionSurface.draft.snapshot") return
    if (handleDraftMessage(message)) return
    if (message.type === "sessionSurface.mutationRejected") {
      if (!sameSessionSurfaceKey(activeKey(), message.key)) return
      applyState(message.state)
      return
    }
    if (message.type === "sessionSurface.select") {
      if (kind() === "main-editor") setPinnedKey(message.key)
      // 草稿提升后，宿主可能用正式编号回应旧草稿的就绪消息。重复选择不能中断提交。
      if (sameSessionSurfaceKey(activeKey(), message.key) && canMutate()) return
      setActive(message.key)
    }
  })
  onCleanup(() => {
    clearBindingWait()
    rejectPendingAcks("会话界面已关闭")
    vscode.setSessionSurfaceCredential(undefined)
    unsubscribe()
  })

  const setActive = (key: SessionSurfaceKey, operationId?: string, started = performance.now()) => {
    if (kind() === "main-editor" && pinnedKey() && !sameSessionSurfaceKey(pinnedKey(), key)) return
    clearBindingWait()
    setBindingFailed(false)
    inputOperation = undefined
    batch(() => {
      clearBinding()
      setActiveKey(key)
    })
    const cached = snapshots.get(sessionSurfaceKey(key))
    if (operationId) {
      inputOperation = { id: operationId, key, started }
      const stop = measureWebviewStall((elapsed) => vscode.trace({ stage: "webview-stall", operationId, elapsed }))
      const timeout = setTimeout(() => {
        clearBindingWait(true)
        setBindingFailed(true)
        vscode.trace({ stage: "binding-failed", operationId, sessionID: key.id, result: "超时" })
      }, props.ackTimeoutMs ?? 5000)
      binding = { id: operationId, key, started, stop, timeout }
      notice = setTimeout(() => setRestoring(true), Math.max(0, 200 - (performance.now() - started)))
      vscode.trace({ stage: "switch-request", operationId, sessionID: key.id })
    }
    vscode.postMessage({
      type: "sessionSurface.active", key, operationId,
      knownDraft: cached && { generation: cached.generation, revision: cached.draft.revision },
    })
    persistPanelState()
  }

  const retryBinding = (existing?: string) => {
    const key = activeKey()
    if (!key || !bindingFailed()) return
    const operationId = existing ?? crypto.randomUUID()
    if (!existing) vscode.trace({ stage: "switch-click", operationId, sessionID: key.id, targetSessionID: key.id })
    setActive(key, operationId)
  }

  const isDurable = () => {
    const key = activeKey()
    const current = state()
    if (!key || !current?.token || current.storageMaintenance || !sameSessionSurfaceKey(key, draft()?.key)) return false
    const staged = stagedDrafts.get(sessionSurfaceKey(key))
    return !!staged && staged.ackedSeq === staged.sentSeq && staged.serialized === staged.sentContent
  }

  let switchQueue = Promise.resolve()
  const switchActive = (key: SessionSurfaceKey, operationId?: string, current = () => true, started?: number) => {
    const next = switchQueue.catch(() => undefined).then(async () => {
      if (!current()) return
      if (sameSessionSurfaceKey(activeKey(), key)) {
        if (bindingFailed()) retryBinding(operationId)
        else if (operationId) vscode.trace({ stage: "switch-skipped", operationId, sessionID: key.id })
        return
      }
      if (activeKey() && !binding && !bindingFailed()) {
        if (!isDurable()) {
          const deadline = performance.now() + (props.ackTimeoutMs ?? 5000)
          do {
            const remaining = deadline - performance.now()
            if (remaining <= 0) throw new Error("草稿保存超时，已保留当前输入")
            await flushDraft(operationId, remaining)
          } while (current() && !props.unmanaged && !isDurable() && canMutate())
        } else if (operationId) {
          vscode.trace({ stage: "switch-save-skipped", operationId, sessionID: activeKey()?.id })
        }
      }
      if (current()) setActive(key, operationId, started)
    })
    switchQueue = next.catch(() => undefined)
    return next
  }

  let readySignature = ""
  createEffect(() => {
    const key = kind() === "main-editor" ? pinnedKey() : activeKey()
    if (!key || !sameSessionSurfaceKey(key, draft()?.key)) return
    const ownershipEpoch = state()?.token?.epoch
    const signature = `${key.kind}:${key.id}:${draft()?.revision ?? 0}:${ownershipEpoch ?? "mirror"}`
    if (signature === readySignature) return
    readySignature = signature
    vscode.postMessage({ type: "sessionSurface.ready", key, draftRevision: draft()?.revision ?? 0, ownershipEpoch })
  })

  const stageDraft = (content: SessionSurfaceDraftContent) => {
    const key = activeKey()
    if (!key || !sameSessionSurfaceKey(key, draft()?.key)) return
    const id = sessionSurfaceKey(key)
    const previous = stagedDrafts.get(id)
    stagedDrafts.set(id, {
      content,
      serialized: JSON.stringify(content),
      sentContent: previous?.sentContent,
      sentSeq: previous?.sentSeq ?? 0,
      ackedSeq: previous?.ackedSeq ?? 0,
      revision: Math.max(previous?.revision ?? 0, draft()?.revision ?? 0),
    })
  }

  const updateDraft = (content: SessionSurfaceDraftContent, operationId?: string) => {
    stageDraft(content)
    const key = activeKey()
    const token = state()?.token
    if (!key || !token) return clientSeq
    clientSeq++
    const staged = stagedDrafts.get(sessionSurfaceKey(key))
    if (staged) {
      staged.sentSeq = clientSeq
      staged.sentContent = staged.serialized
    }
    if (operationId) vscode.trace({ stage: "draft-request", operationId, sessionID: key.id, draftKind: "write", clientSeq })
    vscode.postMessage({ type: "sessionSurface.draft.update", key, clientSeq, token, content, operationId })
    return clientSeq
  }

  const commitDraft = (content: SessionSurfaceDraftContent, operationId?: string, latest = content) => {
    const key = activeKey()
    if (props.unmanaged && key) return Promise.resolve({ key, revision: draft()?.revision ?? 0 })
    const current = state()
    if (!key || !current?.token || !sameSessionSurfaceKey(key, current.key)) {
      return Promise.reject(new Error("当前会话尚未取得写入权限"))
    }
    const sequence = updateDraft(content, operationId)
    if (!sameSubmissionDraft(latest, content)) updateDraft(latest)
    return waitForAck(key, sequence, "write", "草稿提交超时，请重试", operationId).then(({ key: committedKey, revision }) => ({
      key: committedKey,
      revision,
    }))
  }

  const flushDraft = (operationId?: string, timeoutMs?: number) => {
    const key = activeKey()
    if (props.unmanaged && key) {
      return Promise.resolve({ key, clientSeq, revision: draft()?.revision ?? 0 })
    }
    const current = state()
    if (!key || !current?.token || !sameSessionSurfaceKey(key, current.key)) {
      return Promise.reject(new Error("当前会话尚未取得写入权限"))
    }
    const staged = stagedDrafts.get(sessionSurfaceKey(key))
    const changed = staged && staged.serialized !== staged.sentContent
    const observesWrite = !changed && !!staged && staged.ackedSeq < staged.sentSeq
    const sequence = changed ? updateDraft(staged.content, operationId) : (staged?.sentSeq ?? 0)
    const pending = waitForAck(key, sequence, "barrier", "草稿保存超时，已保留当前输入", operationId, timeoutMs)
    if (operationId) vscode.trace({
      stage: "draft-request", operationId, sessionID: key.id, clientSeq: sequence, draftKind: "barrier", observesWrite,
    })
    vscode.postMessage({ type: "sessionSurface.draft.flush", key, clientSeq: sequence, token: current.token, operationId, observesWrite })
    return pending
  }

  const canMutate = createMemo(() => {
    if (props.unmanaged) return true
    const current = state()
    if (!current?.token || current.phase === "deleted" || current.storageMaintenance) return false
    if (!sameSessionSurfaceKey(activeKey(), current.key)) return false
    if (!sameSessionSurfaceKey(activeKey(), draft()?.key)) return false
    return current.phase === "sidebar" || current.phase === "main"
  })

  const value: SessionSurfaceContextValue = {
    id,
    kind,
    pinnedKey,
    activeKey,
    state,
    draft,
    canMutate,
    setActive,
    switchActive,
    restoring,
    retryBinding: () => retryBinding(),
    bindingFailed,
    traceInput,
    stageDraft,
    updateDraft,
    commitDraft,
    flushDraft,
    openMain: () => {
      const key = activeKey()
      if (key) vscode.postMessage({ type: "sessionSurface.openMain", key })
    },
    returnToSidebar: () => {
      const key = activeKey()
      if (key) vscode.postMessage({ type: "sessionSurface.returnToSidebar", key })
    },
    focusOwner: () => {
      const key = activeKey()
      if (key) vscode.postMessage({ type: "sessionSurface.focusOwner", key })
    },
  }

  return <SessionSurfaceContext.Provider value={value}>{props.children}</SessionSurfaceContext.Provider>
}

export function useSessionSurface(): SessionSurfaceContextValue {
  const context = useContext(SessionSurfaceContext)
  if (!context) throw new Error("useSessionSurface must be used within a SessionSurfaceProvider")
  return context
}
