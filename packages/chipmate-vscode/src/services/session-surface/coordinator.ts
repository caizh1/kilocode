import { conversationDiagnostic, measureHostStall } from "../diagnostics/conversation"
import * as crypto from "node:crypto"
import * as fs from "node:fs/promises"
import * as path from "node:path"
import type * as vscode from "vscode"
import {
  type ChatSurfaceKind,
  type MainEditorPanelStateV1,
  type SessionOwnershipToken,
  type SessionSurfaceDraft,
  type SessionSurfaceDraftContent,
  type SessionSurfaceExtensionMessage,
  type SessionSurfaceKey,
  type SessionSurfaceMutationRejectionReason,
  type SessionSurfacePhase,
  type SessionSurfaceState,
  type SessionSurfaceWebviewMessage,
  isSessionSurfaceMutation,
  sameSessionSurfaceKey,
  sessionSurfaceKey,
} from "../../shared/session-surface"

type Surface = {
  id: string
  kind: ChatSurfaceKind
  pinnedKey?: SessionSurfaceKey
  post: (message: SessionSurfaceExtensionMessage) => void
}

type RecordState = {
  key: SessionSurfaceKey
  phase: SessionSurfacePhase
  ownerSurfaceId?: string
  epoch: number
  draftRevision: number
  title?: string
  directory?: string
  panel?: vscode.WebviewPanel
  panelSurfaceId?: string
  deleted: boolean
}

type PersistedImage = Omit<SessionSurfaceDraftContent["images"][number], "dataUrl"> & { sha256: string }

type PersistedDraftValue = Omit<SessionSurfaceDraft, "content"> & {
  content: Omit<SessionSurfaceDraftContent, "images"> & { images: PersistedImage[] }
}

type PersistedDraft = {
  checksum: string
  draft: PersistedDraftValue
}

type OpenMainHandler = (key: SessionSurfaceKey) => Promise<void>
type ReturnHandler = (key: SessionSurfaceKey) => Promise<void>
type FocusHandler = (key: SessionSurfaceKey, ownerSurfaceId?: string) => Promise<void>
type ReadyWaiter = {
  key: SessionSurfaceKey
  revision: number
  ownershipEpoch?: number
  resolve: () => void
  reject: (error: Error) => void
}
type FlushWaiter = { key: SessionSurfaceKey; resolve: () => void; reject: (error: Error) => void }

const EMPTY_CONTENT: SessionSurfaceDraftContent = {
  boxId: "prompt:default",
  text: "",
  reviewComments: [],
  images: [],
  references: [],
  inputScrollTop: 0,
}

export class SessionSurfaceCoordinator implements vscode.Disposable {
  readonly generation = crypto.randomUUID()
  private readonly surfaces = new Map<string, Surface>()
  private readonly active = new Map<string, SessionSurfaceKey>()
  private readonly records = new Map<string, RecordState>()
  private readonly aliases = new Map<string, SessionSurfaceKey>()
  private readonly drafts = new Map<string, SessionSurfaceDraft>()
  private readonly draftLoads = new Map<string, Promise<SessionSurfaceDraft | undefined>>()
  private readonly clients = new Map<string, number>()
  private readonly draftWrites = new Map<string, { revision: number; elapsed: number }>()
  private readonly writes = new Map<string, Promise<void>>()
  private readonly ready = new Map<string, { key: SessionSurfaceKey; revision: number; ownershipEpoch?: number }>()
  private readonly readyWaiters = new Map<string, Set<ReadyWaiter>>()
  private readonly flushWaiters = new Map<string, Set<FlushWaiter>>()
  private readonly draftOperations = new Map<string, Promise<void>>()
  private openMainHandler?: OpenMainHandler
  private returnHandler?: ReturnHandler
  private focusHandler?: FocusHandler
  private sidebarSurfaceId?: string
  private epoch = 0
  private disposed = false
  private storageMaintenance = false

  constructor(private readonly context: vscode.ExtensionContext) {}

  resolveKey(key: SessionSurfaceKey): SessionSurfaceKey {
    const seen = new Set<string>()
    let current = key
    while (!seen.has(sessionSurfaceKey(current))) {
      const id = sessionSurfaceKey(current)
      seen.add(id)
      const next = this.aliases.get(id)
      if (!next) return current
      current = next
    }
    return current
  }

  setHandlers(handlers: { openMain: OpenMainHandler; returnToSidebar: ReturnHandler; focusOwner: FocusHandler }): void {
    this.openMainHandler = handlers.openMain
    this.returnHandler = handlers.returnToSidebar
    this.focusHandler = handlers.focusOwner
  }

  registerSurface(surface: Surface): vscode.Disposable {
    if (surface.pinnedKey) surface.pinnedKey = this.resolveKey(surface.pinnedKey)
    this.surfaces.set(surface.id, surface)
    if (surface.kind === "sidebar") this.sidebarSurfaceId = surface.id
    if (surface.pinnedKey) this.active.set(surface.id, surface.pinnedKey)
    surface.post({
      type: "sessionSurface.bootstrap",
      surfaceId: surface.id,
      kind: surface.kind,
      pinnedKey: surface.pinnedKey,
    })
    const key = surface.pinnedKey
    if (key) {
      const record = this.ensure(key)
      this.sendState(surface, record)
      void this.sendDraft(surface, key)
    }
    return {
      dispose: () => this.unregisterSurface(surface.id),
    }
  }

  unregisterSurface(surfaceId: string): void {
    const surface = this.surfaces.get(surfaceId)
    if (!surface) return
    this.surfaces.delete(surfaceId)
    this.active.delete(surfaceId)
    this.ready.delete(surfaceId)
    this.rejectWaiters(surfaceId, new Error("会话界面已关闭"))
    for (const record of this.records.values()) {
      if (record.ownerSurfaceId !== surfaceId) continue
      record.ownerSurfaceId = this.sidebarSurfaceId
      record.phase = record.deleted ? "deleted" : "sidebar"
      record.epoch = this.nextEpoch()
      this.broadcast(record)
    }
  }

  bindSurface(
    surfaceId: string,
    key: SessionSurfaceKey,
    metadata: Partial<Pick<RecordState, "title" | "directory">> = {},
    notify = true,
  ): SessionSurfaceState {
    key = this.resolveKey(key)
    const surface = this.surfaces.get(surfaceId)
    if (surface?.kind === "main-editor" && surface.pinnedKey && !sameSessionSurfaceKey(surface.pinnedKey, key)) {
      const pinned = this.ensure(surface.pinnedKey)
      this.sendState(surface, pinned)
      return this.toState(pinned, surfaceId)
    }
    const previous = this.active.get(surfaceId)
    this.active.set(surfaceId, key)
    const record = this.ensure(key)
    if (!sameSessionSurfaceKey(previous, key) && record.ownerSurfaceId === surfaceId) record.epoch = this.nextEpoch()
    if (metadata.title !== undefined) record.title = metadata.title
    if (metadata.directory !== undefined) record.directory = metadata.directory
    if (surface && notify) {
      this.sendState(surface, record)
      void this.sendDraft(surface, key)
    }
    return this.toState(record, surfaceId)
  }

  prepareMain(key: SessionSurfaceKey): SessionSurfaceState {
    const record = this.ensure(key)
    if (record.deleted) return this.toState(record)
    record.phase = "opening-main"
    this.broadcast(record)
    return this.toState(record)
  }

  prepareRestore(key: SessionSurfaceKey): SessionSurfaceState {
    const record = this.ensure(key)
    if (record.deleted) return this.toState(record)
    record.phase = "restoring"
    record.ownerSurfaceId = undefined
    record.epoch = this.nextEpoch()
    this.broadcast(record)
    return this.toState(record)
  }

  registerPanel(
    key: SessionSurfaceKey,
    panel: vscode.WebviewPanel,
    surfaceId: string,
    metadata: Partial<Pick<RecordState, "title" | "directory">> = {},
  ): boolean {
    const record = this.ensure(key)
    if (record.panel && record.panel !== panel) return false
    record.panel = panel
    record.panelSurfaceId = surfaceId
    this.bindSurface(surfaceId, key, metadata)
    return true
  }

  panel(key: SessionSurfaceKey): vscode.WebviewPanel | undefined {
    key = this.resolveKey(key)
    return this.records.get(sessionSurfaceKey(key))?.panel
  }

  panelState(key: SessionSurfaceKey): MainEditorPanelStateV1 {
    const record = this.ensure(key)
    return {
      sessionSurfaceVersion: 1,
      key: record.key,
      directory: record.directory,
      title: record.title,
      draftRevision: record.draftRevision,
    }
  }

  async loadDraftRevision(key: SessionSurfaceKey): Promise<number> {
    key = this.resolveKey(key)
    return (await this.getDraft(key)).revision
  }

  async draftSnapshot(key: SessionSurfaceKey): Promise<SessionSurfaceDraft> {
    key = this.resolveKey(key)
    return this.getDraft(key)
  }

  waitForSurfaceReady(surfaceId: string, key: SessionSurfaceKey, revision: number, ownershipEpoch?: number): Promise<void> {
    key = this.resolveKey(key)
    const current = this.ready.get(surfaceId)
    if (
      current &&
      sameSessionSurfaceKey(current.key, key) &&
      current.revision >= revision &&
      (ownershipEpoch === undefined || current.ownershipEpoch === ownershipEpoch)
    )
      return Promise.resolve()
    return this.waitForAcknowledgement(
      this.readyWaiters,
      surfaceId,
      { key, revision, ownershipEpoch },
      "会话界面准备超时",
    )
  }

  async flushOwner(key: SessionSurfaceKey): Promise<void> {
    key = this.resolveKey(key)
    const record = this.ensure(key)
    const ownerSurfaceId = record.ownerSurfaceId
    const owner = ownerSurfaceId ? this.surfaces.get(ownerSurfaceId) : undefined
    if (!ownerSurfaceId || !owner || !sameSessionSurfaceKey(this.active.get(ownerSurfaceId), key)) {
      return
    }
    const ownerEpoch = record.epoch
    await this.waitForSurfaceReady(ownerSurfaceId, key, record.draftRevision, ownerEpoch)
    if (record.ownerSurfaceId !== ownerSurfaceId || record.epoch !== ownerEpoch) return this.flushOwner(record.key)
    const pending = this.waitForAcknowledgement(
      this.flushWaiters,
      ownerSurfaceId,
      { key: record.key },
      "草稿提交超时",
    )
    owner.post({ type: "sessionSurface.draft.flushRequested", key: record.key })
    return pending
  }

  async pauseForStorageMigration(): Promise<() => void> {
    if (this.storageMaintenance) throw new Error("数据优化已在等待重载")
    this.storageMaintenance = true
    const release = () => {
      this.storageMaintenance = false
      for (const record of this.records.values()) this.broadcast(record)
    }
    for (const record of this.records.values()) this.broadcast(record)
    try {
      for (const record of this.records.values()) await this.flushOwner(record.key)
      await Promise.all(this.writes.values())
      return release
    } catch (error) {
      release()
      throw error
    }
  }

  claimMain(key: SessionSurfaceKey, surfaceId: string): SessionSurfaceState {
    const record = this.ensure(key)
    key = record.key
    if (record.deleted) return this.toState(record, surfaceId)
    record.ownerSurfaceId = surfaceId
    record.panelSurfaceId = surfaceId
    record.phase = "main"
    record.epoch = this.nextEpoch()
    this.broadcast(record)
    return this.toState(record, surfaceId)
  }

  beginReturn(key: SessionSurfaceKey): SessionSurfaceState {
    const record = this.ensure(key)
    if (!record.deleted) record.phase = "returning-sidebar"
    this.broadcast(record)
    return this.toState(record)
  }

  claimSidebar(key: SessionSurfaceKey): SessionSurfaceState {
    const record = this.ensure(key)
    key = record.key
    record.ownerSurfaceId = this.sidebarSurfaceId
    record.phase = record.deleted ? "deleted" : "sidebar"
    record.epoch = this.nextEpoch()
    this.broadcast(record)
    return this.toState(record, this.sidebarSurfaceId)
  }

  releasePanel(key: SessionSurfaceKey, panel: vscode.WebviewPanel): void {
    key = this.resolveKey(key)
    const record = this.records.get(sessionSurfaceKey(key))
    if (!record || record.panel !== panel) return
    const surfaceId = record.panelSurfaceId
    record.panel = undefined
    record.panelSurfaceId = undefined
    if (surfaceId && record.ownerSurfaceId === surfaceId) this.claimSidebar(key)
  }

  promote(from: SessionSurfaceKey, to: SessionSurfaceKey, metadata: Partial<RecordState> = {}): void {
    from = this.resolveKey(from)
    to = this.resolveKey(to)
    if (sameSessionSurfaceKey(from, to)) return
    const beforeKey = sessionSurfaceKey(from)
    const afterKey = sessionSurfaceKey(to)
    const before = this.records.get(beforeKey)
    const record: RecordState = before
      ? Object.assign(before, metadata, { key: to })
      : Object.assign(this.ensure(to), metadata, { key: to })
    this.records.delete(beforeKey)
    this.records.set(afterKey, record)
    this.aliases.set(beforeKey, to)
    for (const [alias, target] of this.aliases) {
      if (sameSessionSurfaceKey(target, from)) this.aliases.set(alias, to)
    }
    const draft = this.drafts.get(beforeKey)
    if (draft) {
      this.drafts.delete(beforeKey)
      this.drafts.set(afterKey, { ...draft, key: to })
      void this.persistDraft({ ...draft, key: to })
        .then(() => this.removePersistedDraft(from))
        .catch(() => console.warn("[ChipMate New] 共享会话草稿 key 迁移持久化失败"))
    }
    for (const [surfaceId, key] of this.active) {
      if (!sameSessionSurfaceKey(key, from)) continue
      this.active.set(surfaceId, to)
      const surface = this.surfaces.get(surfaceId)
      if (surface?.kind === "main-editor") surface.pinnedKey = to
      surface?.post({ type: "sessionSurface.select", key: to })
    }
    for (const [surfaceId, current] of this.ready) {
      if (sameSessionSurfaceKey(current.key, from)) this.ready.set(surfaceId, { ...current, key: to })
    }
    for (const collection of [this.readyWaiters, this.flushWaiters]) {
      for (const waiters of collection.values()) {
        for (const waiter of waiters) {
          if (sameSessionSurfaceKey(waiter.key, from)) waiter.key = to
        }
      }
    }
    this.broadcast(record)
  }

  releasePanelFor(panel: vscode.WebviewPanel): void {
    const record = [...this.records.values()].find((value) => value.panel === panel)
    if (record) this.releasePanel(record.key, panel)
  }

  delete(key: SessionSurfaceKey): void {
    key = this.resolveKey(key)
    const record = this.ensure(key)
    if (record.deleted) return
    record.deleted = true
    record.phase = "deleted"
    record.ownerSurfaceId = undefined
    record.epoch = this.nextEpoch()
    this.drafts.delete(sessionSurfaceKey(key))
    void this.removePersistedDraftAfterWrites(key).catch(() =>
      console.warn("[ChipMate New] 删除共享会话草稿持久化文件失败"),
    )
    this.broadcast(record)
  }

  stateForSurface(surfaceId: string): SessionSurfaceState | undefined {
    const key = this.active.get(surfaceId)
    if (!key) return
    const record = this.records.get(sessionSurfaceKey(key))
    return record ? this.toState(record, surfaceId) : undefined
  }

  async acceptDraft(surfaceId: string, key: SessionSurfaceKey, expectedRevision?: number): Promise<void> {
    if (expectedRevision === undefined) return
    key = this.resolveKey(key)
    await this.enqueueSurfaceDraftOperation(surfaceId, async () => {
      const id = sessionSurfaceKey(key)
      const record = this.records.get(id)
      const previous = this.drafts.get(id)
      if (!record || record.deleted || !previous || record.draftRevision !== expectedRevision) return
      const draft: SessionSurfaceDraft = {
        ...previous,
        revision: expectedRevision + 1,
        updatedAt: Date.now(),
        content: {
          ...previous.content,
          text: "",
          reviewComments: [],
          images: [],
          references: [],
          inputScrollTop: 0,
        },
      }
      record.draftRevision = draft.revision
      this.drafts.set(id, draft)
      try {
        await this.persistDraft(draft)
      } catch {
        if (this.drafts.get(id) === draft) {
          record.draftRevision = previous.revision
          this.drafts.set(id, previous)
        }
        console.warn("[ChipMate New] 后端接受消息后清空共享草稿失败，已保留原草稿")
        return
      }
      if (record.deleted || this.records.get(id) !== record || this.drafts.get(id) !== draft) return
      for (const surface of this.surfaces.values()) {
        if (sameSessionSurfaceKey(this.active.get(surface.id), key)) {
          surface.post({ type: "sessionSurface.draft.snapshot", draft })
        }
      }
      this.broadcast(record)
    })
  }

  keyForSurface(surfaceId: string): SessionSurfaceKey | undefined {
    return this.active.get(surfaceId)
  }

  authorize(surfaceId: string, message: Record<string, unknown>): boolean {
    if (!isSessionSurfaceMutation(message.type)) return true
    const key = this.active.get(surfaceId)
    if (!key) return false
    const record = this.records.get(sessionSurfaceKey(key))
    const token = message.sessionSurfaceToken as SessionOwnershipToken | undefined
    const target = mutationTarget(message)
    const reason = this.mutationRejectionReason(surfaceId, record, target, token)
    if (reason && record) {
      this.surfaces.get(surfaceId)?.post({
        type: "sessionSurface.mutationRejected",
        key: record.key,
        state: this.toState(record, surfaceId),
        mutationType: String(message.type),
        messageID: typeof message.messageID === "string" ? message.messageID : undefined,
        reason,
      })
    }
    return reason === undefined
  }

  private mutationRejectionReason(
    surfaceId: string,
    record: RecordState | undefined,
    target: SessionSurfaceKey | undefined,
    token: SessionOwnershipToken | undefined,
  ): SessionSurfaceMutationRejectionReason | undefined {
    if (this.storageMaintenance) return "storage-maintenance"
    if (!record) return "invalid-token"
    if (target && !sameSessionSurfaceKey(record.key, target)) return "target-mismatch"
    if (!this.validToken(surfaceId, record, token)) return "invalid-token"
    return undefined
  }

  async handleMessage(surfaceId: string, message: SessionSurfaceWebviewMessage): Promise<void> {
    if (message.type === "sessionSurface.ready") {
      const { key: reported, draftRevision, ownershipEpoch } = message
      await this.enqueueSurfaceDraftOperation(surfaceId, async () => {
        const key = this.resolveKey(reported)
        const active = this.active.get(surfaceId)
        // 就绪通知只确认当前绑定。切换目标由 active 消息或宿主发起的交接决定。
        if (active && !sameSessionSurfaceKey(active, key)) return
        if (!sameSessionSurfaceKey(key, reported)) {
          this.surfaces.get(surfaceId)?.post({ type: "sessionSurface.select", key })
        }
        if (!active) this.bindSurface(surfaceId, key)
        if (!sameSessionSurfaceKey(this.active.get(surfaceId), key)) return
        this.ready.set(surfaceId, { key, revision: draftRevision, ownershipEpoch })
        this.resolveReadyWaiters(surfaceId, key, draftRevision, ownershipEpoch)
      })
      return
    }
    const key = this.resolveKey(message.key)
    if (!sameSessionSurfaceKey(key, message.key)) {
      message = { ...message, key }
      this.surfaces.get(surfaceId)?.post({ type: "sessionSurface.select", key })
    }
    if (message.type === "sessionSurface.active") {
      const { operationId, knownDraft } = message
      const trace = (stage: "binding-received" | "binding-queue" | "binding-cache-hit" | "binding-loaded" | "binding-failed", elapsed?: number) => {
        if (operationId) conversationDiagnostic({ stage, operationId, sessionID: key.id, elapsed })
      }
      const started = performance.now()
      trace("binding-received")
      const stop = operationId && measureHostStall(operationId, key.id)
      try {
        await this.enqueueSurfaceDraftOperation(surfaceId, async () => {
          const surface = this.surfaces.get(surfaceId)
          if (!surface) return
          if (!operationId) {
            this.bindSurface(surfaceId, key)
            return
          }
          const reading = performance.now()
          trace("binding-queue", reading - started)
          const draft = await this.getDraft(key)
          if (this.surfaces.get(surfaceId) !== surface) return
          const state = this.bindSurface(surfaceId, key, {}, false)
          const reuse = knownDraft?.generation === this.generation && knownDraft.revision === draft.revision
          trace(reuse ? "binding-cache-hit" : "binding-loaded", performance.now() - reading)
          surface.post({
            type: "sessionSurface.binding", operationId, generation: this.generation, state,
            draft: reuse ? undefined : draft,
          })
        })
      } catch (error) {
        if (!operationId) throw error
        trace("binding-failed", performance.now() - started)
        this.surfaces.get(surfaceId)?.post({ type: "sessionSurface.bindingFailed", operationId, key })
      } finally {
        if (stop) stop()
      }
      return
    }
    if (message.type === "sessionSurface.openMain") {
      await this.openMainHandler?.(message.key)
      return
    }
    if (message.type === "sessionSurface.returnToSidebar") {
      await this.returnHandler?.(message.key)
      return
    }
    if (message.type === "sessionSurface.focusOwner") {
      await this.focusHandler?.(message.key, this.ensure(message.key).ownerSurfaceId)
      return
    }
    if (message.type === "sessionSurface.draft.update" || message.type === "sessionSurface.draft.flush") {
      await this.enqueueDraftOperation(surfaceId, message)
      return
    }
    if (message.type === "sessionSurface.draft.flushFailed") {
      this.rejectFlushWaiters(surfaceId, message.key, new Error("草稿未能保存，已保留当前输入"))
      return
    }
  }

  dispose(): void {
    this.disposed = true
    this.surfaces.clear()
    this.active.clear()
    this.records.clear()
    this.aliases.clear()
    this.drafts.clear()
    this.draftLoads.clear()
    this.draftWrites.clear()
    for (const surfaceId of new Set([...this.readyWaiters.keys(), ...this.flushWaiters.keys()])) {
      this.rejectWaiters(surfaceId, new Error("会话协调器已关闭"))
    }
  }

  private ensure(key: SessionSurfaceKey): RecordState {
    key = this.resolveKey(key)
    const id = sessionSurfaceKey(key)
    const existing = this.records.get(id)
    if (existing) return existing
    const record: RecordState = {
      key,
      phase: "sidebar",
      ownerSurfaceId: this.sidebarSurfaceId,
      epoch: this.nextEpoch(),
      draftRevision: 0,
      deleted: false,
    }
    this.records.set(id, record)
    return record
  }

  private async updateDraft(
    surfaceId: string,
    message: Extract<SessionSurfaceWebviewMessage, { type: "sessionSurface.draft.update" }>,
  ): Promise<void> {
    const surface = this.surfaces.get(surfaceId)
    if (!surface) return
    const record = this.ensure(message.key)
    const clientKey = `${surfaceId}:${sessionSurfaceKey(message.key)}`
    const writeKey = `${clientKey}:${message.clientSeq}`
    const last = this.clients.get(clientKey) ?? -1
    const operationId = message.operationId
    const trace = (stage: "draft-write" | "draft-ack" | "draft-rejected", result?: string, elapsed?: number) => {
      if (operationId) conversationDiagnostic({ stage, operationId, sessionID: message.key.id, surfaceId,
        draftKind: "write", clientSeq: message.clientSeq, revision: record.draftRevision, result, elapsed })
    }
    if (!this.validToken(surfaceId, record, message.token) || message.clientSeq <= last) {
      trace("draft-rejected", "所有权或序号无效")
      surface.post({
        type: "sessionSurface.draft.rejected",
        draftKind: "write",
        key: message.key,
        clientSeq: message.clientSeq,
        ...(operationId && { operationId }),
        state: this.toState(record, surfaceId),
      })
      return
    }
    const previousClient = last
    const previousRevision = record.draftRevision
    const previousDraft = this.drafts.get(sessionSurfaceKey(message.key))
    let normalized: SessionSurfaceDraftContent
    try {
      normalized = this.normalizeImages(message.content)
    } catch {
      trace("draft-rejected", "附件无效")
      surface.post({
        type: "sessionSurface.draft.rejected",
        draftKind: "write",
        key: message.key,
        clientSeq: message.clientSeq,
        ...(operationId && { operationId }),
        state: this.toState(record, surfaceId),
      })
      return
    }
    this.clients.set(clientKey, message.clientSeq)
    record.draftRevision = previousRevision + 1
    const draft: SessionSurfaceDraft = {
      schemaVersion: 1,
      key: message.key,
      revision: record.draftRevision,
      updatedAt: Date.now(),
      content: normalized,
    }
    this.drafts.set(sessionSurfaceKey(message.key), draft)
    const started = performance.now()
    try {
      await this.persistDraft(draft)
      const elapsed = performance.now() - started
      this.draftWrites.set(writeKey, { revision: draft.revision, elapsed })
      if (this.draftWrites.size > 256) this.draftWrites.delete(this.draftWrites.keys().next().value!)
      trace("draft-write", "已落盘", elapsed)
    } catch {
      trace("draft-rejected", "落盘失败", performance.now() - started)
      if (this.drafts.get(sessionSurfaceKey(message.key)) === draft) {
        record.draftRevision = previousRevision
        if (previousDraft) this.drafts.set(sessionSurfaceKey(message.key), previousDraft)
        else this.drafts.delete(sessionSurfaceKey(message.key))
        if (previousClient < 0) this.clients.delete(clientKey)
        else this.clients.set(clientKey, previousClient)
      }
      surface.post({
        type: "sessionSurface.draft.rejected",
        draftKind: "write",
        key: message.key,
        clientSeq: message.clientSeq,
        ...(operationId && { operationId }),
        state: this.toState(record, surfaceId),
      })
      console.warn("[ChipMate New] 共享会话草稿持久化失败，已保留 Webview 草稿")
      return
    }
    if (record.deleted || this.records.get(sessionSurfaceKey(message.key)) !== record) {
      await this.removePersistedDraftAfterWrites(message.key)
      return
    }
    for (const target of this.surfaces.values()) {
      const active = this.active.get(target.id)
      if (sameSessionSurfaceKey(active, message.key)) target.post({ type: "sessionSurface.draft.snapshot", draft })
    }
    trace("draft-ack")
    surface.post({
      type: "sessionSurface.draft.ack",
      draftKind: "write",
      key: message.key,
      clientSeq: message.clientSeq,
      ...(operationId && { operationId }),
      revision: draft.revision,
    })
    this.broadcast(record)
  }

  private validToken(surfaceId: string, record: RecordState, token: SessionOwnershipToken | undefined): boolean {
    return Boolean(
      token &&
        sameSessionSurfaceKey(this.active.get(surfaceId), record.key) &&
        !record.deleted &&
        record.ownerSurfaceId === surfaceId &&
        token.generation === this.generation &&
        token.surfaceId === surfaceId &&
        token.epoch === record.epoch,
    )
  }

  private async enqueueDraftOperation(
    surfaceId: string,
    message: Extract<
      SessionSurfaceWebviewMessage,
      { type: "sessionSurface.draft.update" | "sessionSurface.draft.flush" }
    >,
  ): Promise<void> {
    const { operationId, clientSeq } = message
    const sessionID = message.key.id
    const draftKind = message.type === "sessionSurface.draft.update" ? "write" : "barrier"
    const observesWrite = message.type === "sessionSurface.draft.flush" && message.observesWrite === true
    const evidence = { operationId, sessionID, surfaceId, draftKind, clientSeq, observesWrite } as const
    const started = performance.now()
    if (operationId) conversationDiagnostic({ stage: "draft-received", ...evidence })
    const stop = operationId && measureHostStall(operationId, sessionID)
    try {
      await this.enqueueSurfaceDraftOperation(surfaceId, () => {
        if (operationId) conversationDiagnostic({ stage: "draft-queue", ...evidence, elapsed: performance.now() - started })
        return this.handleDraftOperation(surfaceId, message)
      })
    } finally {
      if (stop) stop()
    }
  }

  private async enqueueSurfaceDraftOperation(surfaceId: string, operation: () => Promise<void>): Promise<void> {
    const prior = this.draftOperations.get(surfaceId) ?? Promise.resolve()
    const next = prior.catch(() => undefined).then(operation)
    this.draftOperations.set(surfaceId, next)
    await next.finally(() => {
      if (this.draftOperations.get(surfaceId) === next) this.draftOperations.delete(surfaceId)
    })
  }

  private async handleDraftOperation(
    surfaceId: string,
    message: Extract<
      SessionSurfaceWebviewMessage,
      { type: "sessionSurface.draft.update" | "sessionSurface.draft.flush" }
    >,
  ): Promise<void> {
    if (message.type === "sessionSurface.draft.update") {
      await this.updateDraft(surfaceId, message)
      return
    }
    const record = this.ensure(message.key)
    const surface = this.surfaces.get(surfaceId)
    if (!surface) return
    const operationId = message.operationId
    const trace = (stage: "draft-ack" | "draft-rejected", result?: string) => {
      if (operationId) conversationDiagnostic({ stage, operationId, sessionID: message.key.id, surfaceId,
        draftKind: "barrier", clientSeq: message.clientSeq, revision: record.draftRevision, result })
    }
    if (!this.validToken(surfaceId, record, message.token)) {
      trace("draft-rejected", "保存屏障未通过")
      surface.post({
        type: "sessionSurface.draft.rejected",
        draftKind: "barrier",
        key: message.key,
        clientSeq: message.clientSeq,
        ...(operationId && { operationId }),
        state: this.toState(record, surfaceId),
      })
      this.rejectFlushWaiters(surfaceId, message.key, new Error("草稿所有权已变化，已保留当前输入"))
      return
    }
    const last = this.clients.get(`${surfaceId}:${sessionSurfaceKey(message.key)}`) ?? 0
    if (last < message.clientSeq) {
      trace("draft-rejected", "保存屏障未通过")
      surface.post({
        type: "sessionSurface.draft.rejected",
        draftKind: "barrier",
        key: message.key,
        clientSeq: message.clientSeq,
        ...(operationId && { operationId }),
        state: this.toState(record, surfaceId),
      })
      this.rejectFlushWaiters(surfaceId, message.key, new Error("草稿保存未完成，已保留当前输入"))
      return
    }
    const pendingWrite = this.writes.get(sessionSurfaceKey(message.key))
    if (pendingWrite) await pendingWrite
    if (operationId && message.observesWrite === true) {
      const write = this.draftWrites.get(`${surfaceId}:${sessionSurfaceKey(message.key)}:${message.clientSeq}`)
      if (write) conversationDiagnostic({
        stage: "draft-linked-write", operationId, sessionID: message.key.id, surfaceId, draftKind: "barrier",
        clientSeq: message.clientSeq, revision: write.revision, elapsed: write.elapsed,
      })
    }
    trace("draft-ack")
    surface.post({
      type: "sessionSurface.draft.ack",
      draftKind: "barrier",
      key: message.key,
      clientSeq: message.clientSeq,
      ...(operationId && { operationId }),
      revision: record.draftRevision,
    })
    this.resolveFlushWaiters(surfaceId, message.key)
  }

  private nextEpoch(): number {
    this.epoch++
    return this.epoch
  }

  private toState(record: RecordState, targetSurfaceId?: string): SessionSurfaceState {
    const token =
      targetSurfaceId &&
      record.ownerSurfaceId === targetSurfaceId &&
      sameSessionSurfaceKey(this.active.get(targetSurfaceId), record.key)
        ? { generation: this.generation, surfaceId: targetSurfaceId, epoch: record.epoch }
        : undefined
    return {
      key: record.key,
      phase: record.phase,
      ownerSurfaceId: record.ownerSurfaceId,
      token,
      draftRevision: record.draftRevision,
      title: record.title,
      directory: record.directory,
      ...(this.storageMaintenance ? { storageMaintenance: true } : {}),
    }
  }

  private sendState(surface: Surface, record: RecordState): void {
    surface.post({ type: "sessionSurface.state", state: this.toState(record, surface.id) })
  }

  private broadcast(record: RecordState): void {
    for (const surface of this.surfaces.values()) {
      const active = this.active.get(surface.id)
      if (sameSessionSurfaceKey(active, record.key)) this.sendState(surface, record)
    }
  }

  private async sendDraft(surface: Surface, key: SessionSurfaceKey): Promise<void> {
    const draft = await this.getDraft(key)
    surface.post({ type: "sessionSurface.draft.snapshot", draft })
  }

  private async getDraft(key: SessionSurfaceKey): Promise<SessionSurfaceDraft> {
    key = this.resolveKey(key)
    const id = sessionSurfaceKey(key)
    const cached = this.drafts.get(id)
    if (cached) return cached
    const pending = this.draftLoads.get(id) ?? this.loadPersistedDraft(key)
    this.draftLoads.set(id, pending)
    const loaded = await pending.finally(() => {
      if (this.draftLoads.get(id) === pending) this.draftLoads.delete(id)
    })
    const updated = this.drafts.get(id)
    if (updated) return updated
    const draft =
      loaded ??
      ({ schemaVersion: 1, key, revision: 0, updatedAt: 0, content: EMPTY_CONTENT } satisfies SessionSurfaceDraft)
    const record = this.ensure(key)
    if (record.deleted) return { ...draft, revision: 0, updatedAt: 0, content: EMPTY_CONTENT }
    this.drafts.set(id, draft)
    record.draftRevision = Math.max(record.draftRevision, draft.revision)
    return draft
  }

  private draftDirectory(): string {
    return path.join(this.context.globalStorageUri.fsPath, "session-surface-drafts")
  }

  private draftPath(key: SessionSurfaceKey): string {
    const digest = crypto.createHash("sha256").update(sessionSurfaceKey(key)).digest("hex")
    return path.join(this.draftDirectory(), `${digest}.json`)
  }

  private previousDraftPath(key: SessionSurfaceKey): string {
    return `${this.draftPath(key)}.previous`
  }

  private blobDirectory(): string {
    return path.join(this.draftDirectory(), "blobs")
  }

  private async persistDraft(draft: SessionSurfaceDraft): Promise<void> {
    if (this.disposed) return
    const id = sessionSurfaceKey(draft.key)
    const prior = this.writes.get(id) ?? Promise.resolve()
    const next = prior
      .catch(() => undefined)
      .then(async () => {
        const dir = this.draftDirectory()
        await fs.mkdir(dir, { recursive: true })
        const target = this.draftPath(draft.key)
        const temp = `${target}.${crypto.randomUUID()}.tmp`
        const images: PersistedImage[] = []
        await fs.mkdir(this.blobDirectory(), { recursive: true })
        for (const image of draft.content.images) {
          const data = imageData(image.dataUrl)
          const sha256 = crypto.createHash("sha256").update(data).digest("hex")
          const blob = path.join(this.blobDirectory(), sha256)
          try {
            await fs.writeFile(blob, data, { flag: "wx", mode: 0o600 })
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error
          }
          images.push({ id: image.id, filename: image.filename, mime: image.mime, sha256 })
        }
        const stored: PersistedDraftValue = {
          ...draft,
          content: { ...draft.content, images },
        }
        const payload = JSON.stringify(stored)
        const persisted: PersistedDraft = {
          checksum: crypto.createHash("sha256").update(payload).digest("hex"),
          draft: stored,
        }
        await fs.writeFile(temp, JSON.stringify(persisted), { mode: 0o600 })
        const previous = this.previousDraftPath(draft.key)
        await fs.unlink(previous).catch(ignoreMissing)
        await fs.rename(target, previous).catch(ignoreMissing)
        try {
          await fs.rename(temp, target)
        } catch (error) {
          await fs.rename(previous, target).catch(ignoreMissing)
          await fs.unlink(temp).catch(ignoreMissing)
          throw error
        }
      })
    this.writes.set(id, next)
    await next.finally(() => {
      if (this.writes.get(id) === next) this.writes.delete(id)
    })
  }

  private async loadPersistedDraft(key: SessionSurfaceKey): Promise<SessionSurfaceDraft | undefined> {
    for (const candidate of [this.draftPath(key), this.previousDraftPath(key)]) {
      try {
        const raw = await fs.readFile(candidate, "utf8")
        const persisted = JSON.parse(raw) as PersistedDraft
        const payload = JSON.stringify(persisted.draft)
        const checksum = crypto.createHash("sha256").update(payload).digest("hex")
        if (checksum !== persisted.checksum || persisted.draft.schemaVersion !== 1) continue
        const images = await Promise.all(
          persisted.draft.content.images.map(async (image) => {
            const data = await fs.readFile(path.join(this.blobDirectory(), image.sha256))
            const sha256 = crypto.createHash("sha256").update(data).digest("hex")
            if (sha256 !== image.sha256) throw new Error("共享草稿附件校验失败")
            return { ...image, dataUrl: `data:${image.mime};base64,${data.toString("base64")}` }
          }),
        )
        return { ...persisted.draft, key, content: { ...persisted.draft.content, images } }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT")
          console.warn("[ChipMate New] 共享会话草稿快照无效，正在尝试备份快照")
      }
    }
    return
  }

  private async removePersistedDraft(key: SessionSurfaceKey): Promise<void> {
    await Promise.all([
      fs.unlink(this.draftPath(key)).catch(ignoreMissing),
      fs.unlink(this.previousDraftPath(key)).catch(ignoreMissing),
    ])
    await this.cleanupOrphanBlobs()
  }

  private async removePersistedDraftAfterWrites(key: SessionSurfaceKey): Promise<void> {
    await this.writes.get(sessionSurfaceKey(key))?.catch(() => undefined)
    await this.removePersistedDraft(key)
  }

  private normalizeImages(content: SessionSurfaceDraftContent): SessionSurfaceDraftContent {
    return {
      ...content,
      images: content.images.map((image) => {
        const sha256 = crypto.createHash("sha256").update(imageData(image.dataUrl)).digest("hex")
        return { ...image, sha256 }
      }),
    }
  }

  private async cleanupOrphanBlobs(): Promise<void> {
    await Promise.all([...this.writes.values()].map((write) => write.catch(() => undefined)))
    const referenced = new Set<string>()
    let entries: string[]
    try {
      entries = await fs.readdir(this.draftDirectory())
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return
      throw error
    }
    for (const entry of entries) {
      if (!entry.endsWith(".json") && !entry.endsWith(".json.previous")) continue
      try {
        const raw = await fs.readFile(path.join(this.draftDirectory(), entry), "utf8")
        const value = JSON.parse(raw) as PersistedDraft
        for (const image of value.draft.content.images ?? []) referenced.add(image.sha256)
      } catch {
        // 损坏快照不能为附件续期；有效的上一份快照仍会单独参与扫描。
      }
    }
    let blobs: string[]
    try {
      blobs = await fs.readdir(this.blobDirectory())
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return
      throw error
    }
    await Promise.all(
      blobs.filter((blob) => !referenced.has(blob)).map((blob) => fs.unlink(path.join(this.blobDirectory(), blob))),
    )
  }

  private waitForAcknowledgement<
    T extends { key: SessionSurfaceKey; resolve: () => void; reject: (error: Error) => void },
  >(
    collection: Map<string, Set<T>>,
    surfaceId: string,
    value: Omit<T, "resolve" | "reject">,
    timeoutMessage: string,
  ): Promise<void> {
    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => {
        const values = collection.get(surfaceId)
        values?.delete(waiter)
        if (values?.size === 0) collection.delete(surfaceId)
        reject(new Error(timeoutMessage))
      }, 15_000)
      const waiter = {
        ...value,
        resolve: () => {
          clearTimeout(timeout)
          resolve()
        },
        reject: (error: Error) => {
          clearTimeout(timeout)
          reject(error)
        },
      } as T
      const values = collection.get(surfaceId) ?? new Set<T>()
      values.add(waiter)
      collection.set(surfaceId, values)
    })
  }

  private resolveReadyWaiters(
    surfaceId: string,
    key: SessionSurfaceKey,
    revision: number,
    ownershipEpoch?: number,
  ): void {
    const waiters = this.readyWaiters.get(surfaceId)
    if (!waiters) return
    for (const waiter of waiters) {
      if (
        !sameSessionSurfaceKey(waiter.key, key) ||
        waiter.revision > revision ||
        (waiter.ownershipEpoch !== undefined && waiter.ownershipEpoch !== ownershipEpoch)
      )
        continue
      waiters.delete(waiter)
      waiter.resolve()
    }
    if (waiters.size === 0) this.readyWaiters.delete(surfaceId)
  }

  private resolveFlushWaiters(surfaceId: string, key: SessionSurfaceKey): void {
    const waiters = this.flushWaiters.get(surfaceId)
    if (!waiters) return
    for (const waiter of waiters) {
      if (!sameSessionSurfaceKey(waiter.key, key)) continue
      waiters.delete(waiter)
      waiter.resolve()
    }
    if (waiters.size === 0) this.flushWaiters.delete(surfaceId)
  }

  private rejectFlushWaiters(surfaceId: string, key: SessionSurfaceKey, error: Error): void {
    const waiters = this.flushWaiters.get(surfaceId)
    if (!waiters) return
    for (const waiter of waiters) {
      if (!sameSessionSurfaceKey(waiter.key, key)) continue
      waiters.delete(waiter)
      waiter.reject(error)
    }
    if (waiters.size === 0) this.flushWaiters.delete(surfaceId)
  }

  private rejectWaiters(surfaceId: string, error: Error): void {
    for (const collection of [this.readyWaiters, this.flushWaiters]) {
      const waiters = collection.get(surfaceId)
      if (!waiters) continue
      collection.delete(surfaceId)
      for (const waiter of waiters) waiter.reject(error)
    }
  }

}

function mutationTarget(message: Record<string, unknown>): SessionSurfaceKey | undefined {
  if (typeof message.sessionID === "string") return { kind: "session", id: message.sessionID }
  if (typeof message.sessionId === "string") return { kind: "session", id: message.sessionId }
  if (typeof message.draftID === "string") return { kind: "draft", id: message.draftID }
  return undefined
}

function imageData(dataUrl: string): Buffer {
  const match = /^data:[^;,]+;base64,([A-Za-z0-9+/=\r\n]+)$/.exec(dataUrl)
  if (!match) throw new Error("共享草稿包含无效的图片附件")
  return Buffer.from(match[1], "base64")
}

function ignoreMissing(error: unknown): void {
  if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error
}
