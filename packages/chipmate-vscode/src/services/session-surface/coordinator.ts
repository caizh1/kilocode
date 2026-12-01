import { conversationDiagnostic, measureHostStall } from "../diagnostics/conversation"
import * as crypto from "node:crypto"
import * as fs from "node:fs/promises"
import * as path from "node:path"
import type * as vscode from "vscode"
import {
  type ChatSurfaceKind,
  type DraftReceiptIdentity,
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
  hasDraftContent,
  isSessionSurfaceMutation,
  sameSubmissionDraft,
  sameSessionSurfaceKey,
  sessionSurfaceKey,
} from "../../shared/session-surface"
import { PromptSubmissions, type RestoreDraft, type StoredDraft, type Submission } from "./submissions"
import { draftStorageVersion, withDraftCleanup, withDraftStorage, writeDraftFile } from "./draft-storage"
import { draftFile, isUnownedDraft } from "./legacy-drafts"

type Draft = SessionSurfaceDraft & Pick<StoredDraft["draft"], "recovery" | "accountDirectory">
type DraftOperation = Extract<SessionSurfaceWebviewMessage, { type: "sessionSurface.draft.update" | "sessionSurface.draft.flush" }>

function isDraftOperation(message: SessionSurfaceWebviewMessage): message is DraftOperation {
  return message.type === "sessionSurface.draft.update" || message.type === "sessionSurface.draft.flush"
}

function receiptKey({ token, key, clientSeq, draftKind, operationId }: DraftReceiptIdentity) {
  return JSON.stringify([token.generation, token.surfaceId, token.epoch, key.kind, key.id, clientSeq, draftKind, operationId])
}

function publicDraft(draft: Draft): SessionSurfaceDraft {
  const { recovery: _, accountDirectory: __, ...snapshot } = draft
  return snapshot
}

function packDraft(draft: StoredDraft["draft"]): StoredDraft {
  return { draft, checksum: crypto.createHash("sha256").update(JSON.stringify(draft)).digest("hex") }
}

function draftRecoveryFields(previous: Draft | undefined, seen: string | undefined, content: SessionSurfaceDraftContent) {
  const recovery = previous?.recovery
  const fields = {
    recovery,
    missingAttachments: previous?.missingAttachments,
    ...(previous?.legacyUnowned && !hasDraftContent(content) && { legacyUnowned: true }),
  }
  if (!previous?.restoreId || !recovery || previous.restoreId === seen) return fields
  // 同稿回写无需另存。保留恢复标记，以便随后到达的不同草稿仍能保护原稿。
  if (sameSubmissionDraft(previous.content, content, true)) return { ...fields, restoreId: previous.restoreId }
  // 恢复时已经读回并核验过图片 blob。只引用现有 blob，避免再次写入图片。
  const images = previous.content.images.map(({ dataUrl: _, sha256, ...image }) => ({ ...image, sha256: sha256! }))
  return {
    ...fields,
    recovery: { ...recovery, parked: [...recovery.parked, {
      id: `parked:${previous.restoreId}`, content: { ...previous.content, images }, missingAttachments: previous.missingAttachments,
    }] },
  }
}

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
type SubmissionListener = (message: Extract<SessionSurfaceExtensionMessage, {
  type: "sessionSurface.submissionResolved"
}>) => void

const EMPTY_CONTENT: SessionSurfaceDraftContent = {
  boxId: "prompt:default",
  text: "",
  reviewComments: [],
  images: [],
  references: [],
  inputScrollTop: 0,
}

export class SessionSurfaceCoordinator implements vscode.Disposable {
  generation = crypto.randomUUID()
  private accountScope?: string
  private submissionsConnection?: Parameters<PromptSubmissions["connect"]>[0]
  submissions: PromptSubmissions

  private createSubmissions() {
    const generation = this.generation
    const directory = this.draftDirectory()
    const current = () => !this.disposed && generation === this.generation
    return new PromptSubmissions(
      () => directory,
      (key) => { if (current()) this.publishSubmissions(key) },
      (entry) => {
        if (!current()) return Promise.reject(new Error("会话账号已切换"))
        return this.acceptSubmission(entry)
      },
      (entry, request) => current() ? this.restoreSubmission(entry, request) : Promise.resolve(false),
      (key) => current() ? this.resolveKey(key) : key,
      (entry, result) => {
        if (!current()) return
        const message = { type: "sessionSurface.submissionResolved", key: this.resolveKey(entry.key), messageID: entry.messageID, result } as const
        for (const surface of this.surfaces.values()) surface.post(message)
        for (const listener of this.submissionListeners) listener(message)
      },
    )
  }

  private readonly submissionListeners = new Set<SubmissionListener>()
  private readonly surfaces = new Map<string, Surface>()
  private readonly active = new Map<string, SessionSurfaceKey>()
  private readonly records = new Map<string, RecordState>()
  private readonly aliases = new Map<string, SessionSurfaceKey>()
  private readonly drafts = new Map<string, Draft>()
  private readonly draftLoads = new Map<string, Promise<Draft | undefined>>()
  private readonly clients = new Map<string, Map<string, number>>()
  private readonly draftReceipts = new Map<string, number>()
  private readonly draftWrites = new Map<string, { revision: number; elapsed: number }>()
  private readonly writes = new Map<string, Promise<void>>()
  private readonly ready = new Map<string, { key: SessionSurfaceKey; revision: number; ownershipEpoch?: number }>()
  private readonly readyWaiters = new Map<string, Set<ReadyWaiter>>()
  private readonly flushWaiters = new Map<string, Set<FlushWaiter>>()
  private readonly draftOperations = new Map<string, Promise<unknown>>()
  private openMainHandler?: OpenMainHandler
  private returnHandler?: ReturnHandler
  private focusHandler?: FocusHandler
  private sidebarSurfaceId?: string
  private epoch = 0
  private disposed = false
  private storageMaintenance = false
  private readonly cleanupTimers = new Map<string, ReturnType<typeof setTimeout>>()

  constructor(private readonly context: vscode.ExtensionContext) {
    this.submissions = this.createSubmissions()
  }

  connectSubmissions(connection: Parameters<PromptSubmissions["connect"]>[0]) {
    this.submissionsConnection = connection
    if (this.accountScope !== "") this.submissions.connect(connection)
  }

  setAccount(scope?: string) {
    const next = scope ?? ""
    if (next === this.accountScope) return
    this.accountScope = next
    this.generation = crypto.randomUUID()
    this.submissions.dispose()
    this.submissions = this.createSubmissions()
    const panels = [...this.records.values()].flatMap((record) => record.panel ? [record.panel] : [])
    for (const id of new Set([...this.readyWaiters.keys(), ...this.flushWaiters.keys()]))
      this.rejectWaiters(id, new Error("会话账号已切换"))
    this.active.clear()
    this.records.clear()
    this.aliases.clear()
    this.drafts.clear()
    this.draftLoads.clear()
    this.draftWrites.clear()
    this.draftReceipts.clear()
    this.clients.clear()
    this.ready.clear()
    this.draftOperations.clear()
    for (const panel of panels) panel.dispose()
    if (next) {
      if (this.submissionsConnection) this.submissions.connect(this.submissionsConnection)
    }
  }

  isAccount(scope: string) {
    return this.accountScope === scope
  }

  onSubmissionResolved(listener: SubmissionListener): vscode.Disposable {
    this.submissionListeners.add(listener)
    return { dispose: () => { this.submissionListeners.delete(listener) } }
  }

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
    this.unregisterSurface(surface.id)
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
      dispose: () => { if (this.surfaces.get(surface.id) === surface) this.unregisterSurface(surface.id) },
    }
  }

  unregisterSurface(surfaceId: string): void {
    const surface = this.surfaces.get(surfaceId)
    if (!surface) return
    this.surfaces.delete(surfaceId)
    this.clients.delete(surfaceId)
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
    void this.submissions.promote(from, to).catch(() =>
      console.warn("[ChipMate New] 待核对对话提交的目标迁移未完成"))
    for (const [alias, target] of this.aliases) {
      if (sameSessionSurfaceKey(target, from)) this.aliases.set(alias, to)
    }
    const draft = this.drafts.get(beforeKey)
    if (draft) {
      this.drafts.delete(beforeKey)
      this.drafts.set(afterKey, { ...draft, key: to })
      const generation = this.generation
      void this.persistDraft({ ...draft, key: to })
        .then(() => { if (generation === this.generation) return this.removePersistedDraft(from) })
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
    void this.submissions.drop(key).catch(() =>
      console.warn("[ChipMate New] 已删除会话的待核对草稿清理未完成"))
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

  async acceptDraft(surfaceId: string, key: SessionSurfaceKey, expectedRevision?: number, strict = false, sent?: SessionSurfaceDraftContent): Promise<void> {
    if (expectedRevision === undefined) return
    key = this.resolveKey(key)
    const generation = this.generation
    await this.enqueueSurfaceDraftOperation(surfaceId, async () => {
      if (generation !== this.generation) return
      const id = sessionSurfaceKey(key)
      const record = this.records.get(id)
      const previous = this.drafts.get(id)
      if (!record || record.deleted || !previous || record.draftRevision !== expectedRevision) return
      if (sent && !sameSubmissionDraft(previous.content, sent, true)) return
      const draft: Draft = {
        ...previous,
        revision: expectedRevision + 1,
        updatedAt: Date.now(),
        restoreId: undefined,
        missingAttachments: undefined,
        content: {
          ...previous.content,
          text: "",
          reviewComments: [],
          images: [],
          references: [],
          pastChats: [],
          selections: [],
          inputScrollTop: 0,
        },
      }
      record.draftRevision = draft.revision
      this.drafts.set(id, draft)
      try {
        await this.persistDraft(draft)
      } catch (error) {
        if (this.drafts.get(id) === draft) {
          record.draftRevision = previous.revision
          this.drafts.set(id, previous)
        }
        console.warn("[ChipMate New] 后端接受消息后清空共享草稿失败，已保留原草稿")
        if (strict) throw error
        return
      }
      if (record.deleted || this.records.get(id) !== record || this.drafts.get(id) !== draft) return
      for (const surface of this.surfaces.values()) {
        if (sameSessionSurfaceKey(this.active.get(surface.id), key)) {
          surface.post({ type: "sessionSurface.draft.snapshot", draft: publicDraft(draft) })
        }
      }
      this.broadcast(record)
    })
  }

  keyForSurface(surfaceId: string): SessionSurfaceKey | undefined {
    return this.active.get(surfaceId)
  }

  private async acceptSubmission(entry: Submission): Promise<void> {
    if (this.disposed || this.storageMaintenance) throw new Error("草稿存储暂不可用")
    const key = this.resolveKey(entry.key)
    const generation = this.generation
    if (!entry.snapshot || entry.revision === undefined) return
    const draft = await this.getDraft(key)
    if (generation !== this.generation) throw new Error("会话账号已切换")
    if (draft.revision === entry.revision) {
      // 提交记录可迁移到正式会话，快照保留原草稿键和校验和。
      const sent = await this.decodeDraft(entry.snapshot, entry.snapshot.draft.key)
      if (generation !== this.generation) throw new Error("会话账号已切换")
      if (sent) await this.acceptDraft(this.ensure(key).ownerSurfaceId ?? sessionSurfaceKey(key), key, entry.revision, true, sent.content)
    }
  }

  private restoreSubmission(entry: Submission, request?: RestoreDraft) {
    return this.restoreDraft(entry.key, entry.messageID, request, entry.snapshot, entry.revision)
  }

  private async restoreDraft(
    origin: SessionSurfaceKey,
    messageID: string,
    request?: RestoreDraft,
    snapshot?: StoredDraft,
    revision?: number,
  ): Promise<boolean> {
    if (this.disposed || this.storageMaintenance) return false
    const key = this.resolveKey(origin)
    const generation = this.generation
    const id = sessionSurfaceKey(key)
    const record = this.ensure(key)
    return this.enqueueSurfaceDraftOperation(record.ownerSurfaceId ?? id, async () => {
      const current = await this.getDraft(key)
      const allowed = () => !this.storageMaintenance && generation === this.generation && !record.deleted &&
        this.drafts.get(id) === current && (!request || request.authorized())
      if (!allowed()) return false
      if (snapshot && current.recovery?.taken.includes(messageID)) return true
      if (request && request.revision !== current.revision) return false
      const draft = await this.prepareDraftRecovery(current, messageID, !!request, snapshot, revision)
      if (!draft || !allowed()) return false
      return this.writeRestore(record, current, draft, generation)
    })
  }

  private async prepareDraftRecovery(current: Draft, messageID: string, explicit: boolean, snapshot?: StoredDraft, revision?: number) {
    const parked = current.recovery?.parked ?? []
    const alternate = parked.find((draft) => draft.id === messageID)
    const content = snapshot ? (await this.decodeDraft(snapshot, snapshot.draft.key))?.content
      : alternate ? await this.decodeDraftContent(alternate.content, this.blobDirectory()) : undefined
    if (!content) return
    const same = sameSubmissionDraft(current.content, content, true)
    const occupied = hasDraftContent(current.content)
    if (!explicit && occupied && !same) return
    const remaining = parked.filter((draft) => draft !== alternate)
    if (explicit && occupied && !(same && current.revision === revision)) {
      const stored = this.serializeDraft(publicDraft(current))
      remaining.push({ id: `parked:${crypto.randomUUID()}`, content: stored.draft.content, missingAttachments: current.missingAttachments })
    }
    const taken = current.recovery?.taken ?? []
    const recovered = snapshot?.draft ?? alternate
    return {
      ...current, revision: current.revision + 1, updatedAt: Date.now(), content, restoreId: crypto.randomUUID(),
      missingAttachments: recovered!.missingAttachments,
      recovery: { taken: snapshot && explicit ? [...taken, messageID] : taken, parked: remaining },
    } satisfies Draft
  }

  private async writeRestore(record: RecordState, previous: Draft, draft: Draft, generation: string) {
    const id = sessionSurfaceKey(draft.key)
    // 暂存、取回标记与当前草稿在同一次原子替换中保存。
    this.drafts.set(id, draft)
    record.draftRevision = draft.revision
    try {
      await this.persistDraft(draft, undefined, previous)
    } catch (error) {
      if (this.drafts.get(id) === draft) {
        this.drafts.set(id, previous)
        record.draftRevision = previous.revision
      }
      throw error
    }
    if (generation !== this.generation || record.deleted) return false
    if (this.drafts.get(id) !== draft) return true
    for (const surface of this.surfaces.values()) {
      if (sameSessionSurfaceKey(this.active.get(surface.id), draft.key)) {
        surface.post({ type: "sessionSurface.draft.snapshot", draft: publicDraft(draft) })
        this.sendState(surface, record)
      }
    }
    this.publishSubmissions(draft.key)
    return true
  }

  private publishSubmissions(key: SessionSurfaceKey): void {
    const generation = this.generation
    void this.submissions.views(key).then((entries) => {
      if (generation !== this.generation || this.disposed) return
      const recovery = this.drafts.get(sessionSurfaceKey(key))?.recovery
      const views = [...entries.filter((entry) => !recovery?.taken.includes(entry.messageID) || !entry.canRestore),
        ...(recovery?.parked ?? []).map((item) => ({ messageID: item.id, state: "parked" as const, canRestore: true }))]
      for (const surface of this.surfaces.values()) {
        if (sameSessionSurfaceKey(this.active.get(surface.id), key)) {
          surface.post({ type: "sessionSurface.submissions", key, entries: views })
        }
      }
    }).catch(() => console.warn("[ChipMate New] 未能读取待核对的对话提交"))
  }

  authorize(surfaceId: string, message: Record<string, unknown>): boolean {
    if (!isSessionSurfaceMutation(message.type)) return true
    const key = this.active.get(surfaceId)
    if (!key) return false
    const record = this.records.get(sessionSurfaceKey(key))
    const token = message.sessionSurfaceToken as SessionOwnershipToken | undefined
    const target = mutationTarget(message)
    const resolved = message.type === "stopSubmission" && target ? this.resolveKey(target) : target
    const reason = this.mutationRejectionReason(surfaceId, record, resolved, token)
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
    if (message.type === "sessionSurface.draft.check") return this.checkDraftReceipt(surfaceId, message)
    if (message.type.startsWith("sessionSurface.submission.")) return this.handleSubmissionDraft(surfaceId, message)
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
          const generation = this.generation
          const draft = await this.getDraft(key)
          if (generation !== this.generation || this.surfaces.get(surfaceId) !== surface) return
          const state = this.bindSurface(surfaceId, key, {}, false)
          const reuse = knownDraft?.generation === this.generation && knownDraft.revision === draft.revision
          trace(reuse ? "binding-cache-hit" : "binding-loaded", performance.now() - reading)
          surface.post({
            type: "sessionSurface.binding", operationId, generation: this.generation, state,
            draft: reuse ? undefined : publicDraft(draft),
          })
          this.publishSubmissions(key)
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
    if (isDraftOperation(message)) {
      await this.enqueueDraftOperation(surfaceId, message)
      return
    }
    if (message.type === "sessionSurface.draft.flushFailed") {
      this.rejectFlushWaiters(surfaceId, message.key, new Error("草稿未能保存，已保留当前输入"))
      return
    }
  }

  private async handleSubmissionDraft(surfaceId: string, message: SessionSurfaceWebviewMessage) {
    if (message.type !== "sessionSurface.submission.restore" && message.type !== "sessionSurface.submission.abandon") return
    const authorized = () => this.validToken(surfaceId, this.ensure(message.key), message.token)
    if (message.type === "sessionSurface.submission.abandon") {
      if (authorized()) await this.submissions.abandon(message.messageID, message.key)
      return
    }
    const { key, messageID, operationId, revision } = message
    const request = { authorized, revision }
    let restored = false
    try {
      if (authorized()) restored = messageID.startsWith("parked:")
        ? await this.restoreDraft(key, messageID, request)
        : await this.submissions.restore(messageID, key, request)
    } catch (error) {
      console.warn("[ChipMate New] 取回草稿未完成", (error as NodeJS.ErrnoException)?.code ?? "unknown")
    }
    this.surfaces.get(surfaceId)?.post({ type: "sessionSurface.submission.restored", key, operationId, restored })
  }

  dispose(): void {
    this.submissions.dispose()
    for (const timer of this.cleanupTimers.values()) clearTimeout(timer)
    this.cleanupTimers.clear()
    this.submissionListeners.clear()
    this.disposed = true
    this.surfaces.clear()
    this.active.clear()
    this.records.clear()
    this.aliases.clear()
    this.drafts.clear()
    this.draftLoads.clear()
    this.draftWrites.clear()
    this.draftReceipts.clear()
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

  private sequenceFor(surfaceId: string) {
    const existing = this.clients.get(surfaceId)
    if (existing) return existing
    const sequences = new Map<string, number>()
    this.clients.set(surfaceId, sequences)
    return sequences
  }

  private async updateDraft(
    surfaceId: string,
    message: Extract<SessionSurfaceWebviewMessage, { type: "sessionSurface.draft.update" }>,
  ): Promise<void> {
    const surface = this.surfaces.get(surfaceId)
    if (!surface) return
    const record = this.ensure(message.key)
    const key = sessionSurfaceKey(message.key)
    const sequences = this.sequenceFor(surfaceId)
    const writeKey = `${surfaceId}:${key}:${message.clientSeq}`
    const last = sequences.get(key) ?? -1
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
    sequences.set(key, message.clientSeq)
    record.draftRevision = previousRevision + 1
    const draft: Draft = {
      schemaVersion: 1,
      key: message.key,
      revision: record.draftRevision,
      updatedAt: Date.now(),
      content: normalized,
      ...draftRecoveryFields(previousDraft, message.seenRestoreId, normalized),
    }
    this.drafts.set(sessionSurfaceKey(message.key), draft)
    const generation = this.generation
    const rollback = () => {
      if (this.drafts.get(key) !== draft) return
      record.draftRevision = previousRevision
      if (previousDraft) this.drafts.set(key, previousDraft)
      else this.drafts.delete(key)
      if (previousClient < 0) sequences.delete(key)
      else sequences.set(key, previousClient)
    }
    const started = performance.now()
    try {
      await this.persistDraft(draft, { messageID: message.submissionId, operationId })
      if (generation !== this.generation) return
      const elapsed = performance.now() - started
      this.recordDraftWrite(writeKey, draft.revision, elapsed)
      trace("draft-write", "已落盘", elapsed)
    } catch {
      if (generation !== this.generation) return
      trace("draft-rejected", "落盘失败", performance.now() - started)
      rollback()
      if (this.surfaces.get(surfaceId) !== surface) return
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
    this.publishDraft(draft)
    if (draft.recovery !== previousDraft?.recovery) this.publishSubmissions(message.key)
    if (this.surfaces.get(surfaceId) !== surface) return
    trace("draft-ack")
    this.postDraftAck(surface, message, "write", draft.revision)
    this.broadcast(record)
  }

  private publishDraft(draft: Draft) {
    const snapshot = publicDraft(draft)
    for (const target of this.surfaces.values()) {
      if (sameSessionSurfaceKey(this.active.get(target.id), snapshot.key)) target.post({ type: "sessionSurface.draft.snapshot", draft: snapshot })
    }
  }

  private checkDraftReceipt(surfaceId: string, message: Extract<SessionSurfaceWebviewMessage, { type: "sessionSurface.draft.check" }>) {
    const record = this.records.get(sessionSurfaceKey(message.key))
    if (!record || this.storageMaintenance || !this.validToken(surfaceId, record, message.token)) return
    this.surfaces.get(surfaceId)?.post({
      type: "sessionSurface.draft.checked", key: message.key, clientSeq: message.clientSeq, token: message.token,
      operationId: message.operationId, draftKind: message.draftKind, revision: this.draftReceipts.get(receiptKey(message)),
    })
  }

  private postDraftAck(
    surface: Surface,
    message: DraftOperation,
    draftKind: DraftReceiptIdentity["draftKind"],
    revision: number,
  ) {
    const { key, token, clientSeq, operationId } = message
    if (token && operationId) {
      this.draftReceipts.set(receiptKey({ key, token, clientSeq, operationId, draftKind }), revision)
      if (this.draftReceipts.size > 256) this.draftReceipts.delete(this.draftReceipts.keys().next().value!)
    }
    surface.post({ type: "sessionSurface.draft.ack", key, clientSeq, draftKind, revision, ...(operationId && { operationId, token }) })
  }

  private recordDraftWrite(key: string, revision: number, elapsed: number) {
    this.draftWrites.set(key, { revision, elapsed })
    const oldest = this.draftWrites.keys().next().value
    if (this.draftWrites.size > 256 && oldest) this.draftWrites.delete(oldest)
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
    message: DraftOperation,
  ): Promise<void> {
    const { operationId, clientSeq } = message
    const sessionID = message.key.id
    const draftKind = message.type === "sessionSurface.draft.update" ? "write" : "barrier"
    const observesWrite = message.type === "sessionSurface.draft.flush" && message.observesWrite === true
    const evidence = { operationId, sessionID, surfaceId, draftKind, clientSeq, observesWrite } as const
    const started = performance.now()
    if (operationId) conversationDiagnostic({ stage: "draft-received", ...evidence })
    if (operationId && message.type === "sessionSurface.draft.update" && message.submissionId) {
      const record = this.records.get(sessionSurfaceKey(message.key))
      if (record && this.validToken(surfaceId, record, message.token))
        this.surfaces.get(surfaceId)?.post({ type: "sessionSurface.draft.saving", key: message.key, clientSeq, operationId, draftKind: "write" })
    }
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

  private async enqueueSurfaceDraftOperation<T>(surfaceId: string, operation: () => Promise<T>): Promise<T> {
    const generation = this.generation
    const prior = this.draftOperations.get(surfaceId) ?? Promise.resolve()
    const next = prior.catch(() => undefined).then(() => {
      if (generation !== this.generation || this.disposed) throw new Error("会话账号已切换")
      return operation()
    })
    this.draftOperations.set(surfaceId, next)
    return await next.finally(() => {
      if (this.draftOperations.get(surfaceId) === next) this.draftOperations.delete(surfaceId)
    })
  }

  private async handleDraftOperation(
    surfaceId: string,
    message: DraftOperation,
  ): Promise<void> {
    if (message.type === "sessionSurface.draft.update") {
      const record = this.records.get(sessionSurfaceKey(message.key))
      if (this.accountScope && record && this.validToken(surfaceId, record, message.token)) await this.getDraft(message.key)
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
    const last = this.clients.get(surfaceId)?.get(sessionSurfaceKey(message.key)) ?? 0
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
    const generation = this.generation
    const pendingWrite = this.writes.get(this.draftPath(message.key))
    if (pendingWrite) await pendingWrite
    if (generation !== this.generation || this.surfaces.get(surfaceId) !== surface) return
    if (operationId && message.observesWrite === true) {
      const write = this.draftWrites.get(`${surfaceId}:${sessionSurfaceKey(message.key)}:${message.clientSeq}`)
      if (write) conversationDiagnostic({
        stage: "draft-linked-write", operationId, sessionID: message.key.id, surfaceId, draftKind: "barrier",
        clientSeq: message.clientSeq, revision: write.revision, elapsed: write.elapsed,
      })
    }
    trace("draft-ack")
    this.postDraftAck(surface, message, "barrier", record.draftRevision)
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
    const generation = this.generation
    const draft = await this.getDraft(key)
    if (generation !== this.generation || this.surfaces.get(surface.id) !== surface) return
    surface.post({ type: "sessionSurface.draft.snapshot", draft: publicDraft(draft) })
    this.publishSubmissions(key)
  }

  private async getDraft(key: SessionSurfaceKey): Promise<Draft> {
    key = this.resolveKey(key)
    const id = sessionSurfaceKey(key)
    const cached = this.drafts.get(id)
    if (cached) return cached
    const generation = this.generation
    const pending = this.draftLoads.get(id) ?? this.loadPersistedDraft(key).then(async (stored) => {
      if ((stored && (stored.recovery || hasDraftContent(stored.content))) || generation !== this.generation || !this.accountScope || key.kind !== "session") return stored
      const root = this.draftRoot()
      try {
        const raw = await fs.readFile(draftFile(root, key), "utf8")
        const legacy = JSON.parse(raw) as StoredDraft
        if (!legacy?.draft || legacy.draft.accountDirectory !== undefined ||
          !await this.verifyDraft(legacy, key, path.join(root, "blobs"))) return stored
        if (stored) return { ...stored, legacyUnowned: true }
        return { schemaVersion: 1 as const, key, revision: 0, updatedAt: 0, content: EMPTY_CONTENT, legacyUnowned: true }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") console.warn("[ChipMate New] 无法检查旧草稿的归属")
        return stored
      }
    })
    this.draftLoads.set(id, pending)
    const loaded = await pending.finally(() => {
      if (this.draftLoads.get(id) === pending) this.draftLoads.delete(id)
    })
    if (generation !== this.generation) return { schemaVersion: 1, key, revision: 0, updatedAt: 0, content: EMPTY_CONTENT }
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

  private draftRoot() {
    return path.join(this.context.globalStorageUri.fsPath, "session-surface-drafts")
  }

  private accountDirectory(scope: string) {
    return path.join(this.draftRoot(), "accounts", crypto.createHash("sha256").update(scope).digest("hex"))
  }

  private draftDirectory(): string {
    return this.accountScope === undefined ? this.draftRoot() : this.accountDirectory(this.accountScope)
  }

  private draftPath(key: SessionSurfaceKey): string {
    return draftFile(this.draftDirectory(), key)
  }

  private blobDirectory(): string {
    return path.join(this.draftDirectory(), "blobs")
  }

  private async persistDraft(draft: Draft, submission?: { messageID?: string; operationId?: string }, parked?: Draft): Promise<void> {
    if (this.disposed) return
    const dir = this.draftDirectory()
    const target = this.draftPath(draft.key)
    const receipts = this.submissions
    const prior = this.writes.get(target) ?? Promise.resolve()
    const next = prior
      .catch(() => undefined)
      .then(async () => {
        const blobs = path.join(dir, "blobs")
        if (submission?.messageID && submission.operationId) {
          await receipts.stage(submission.messageID, submission.operationId, () => this.encodeDraft(publicDraft(draft), blobs))
        }
        await withDraftStorage(dir, async () => {
          if (parked) await this.encodeDraft(parked, blobs)
          const persisted = await this.encodeDraft(draft, blobs)
          const temp = `${target}.${crypto.randomUUID()}.tmp`
          const serialized = JSON.stringify(persisted)
          const previous = `${target}.previous`
          const backup = `${temp}.previous`
          try {
            await fs.writeFile(temp, serialized, { mode: 0o600, flush: true })
            if (await fs.readFile(temp, "utf8") !== serialized) throw new Error("草稿快照校验失败")
            const copied = await fs.copyFile(target, backup).then(() => true, (error) => {
              ignoreMissing(error)
              return false
            })
            if (copied) {
              {
                await using file = await fs.open(backup, "r+")
                await file.sync()
              }
              await fs.rename(backup, previous)
            }
            await fs.rename(temp, target)
          } finally {
            await Promise.all([fs.unlink(temp).catch(ignoreMissing), fs.unlink(backup).catch(ignoreMissing)])
          }
        })
      })
    this.writes.set(target, next)
    await next.finally(() => {
      if (this.writes.get(target) === next) this.writes.delete(target)
    })
  }

  private serializeDraft(draft: Draft, directory = this.draftDirectory()): StoredDraft {
    const { legacyUnowned: _, ...snapshot } = draft
    return packDraft({
      ...snapshot,
      ...(path.dirname(directory).endsWith(`${path.sep}accounts`) && { accountDirectory: path.basename(directory) }),
      content: {
        ...draft.content,
        images: draft.content.images.map(({ id, filename, mime, dataUrl }) => ({
          id, filename, mime, sha256: crypto.createHash("sha256").update(imageData(dataUrl)).digest("hex"),
        })),
      },
    })
  }

  private async encodeDraft(draft: Draft, directory: string): Promise<StoredDraft> {
    const stored = this.serializeDraft(draft, path.dirname(directory))
    await fs.mkdir(directory, { recursive: true })
    for (const [index, image] of stored.draft.content.images.entries()) {
      const data = imageData(draft.content.images[index].dataUrl)
      const blob = path.join(directory, image.sha256)
      const existing = await fs.readFile(blob).catch((error) => { ignoreMissing(error) })
      if (existing?.equals(data)) continue
      await writeDraftFile(blob, data, (saved) => saved.length === data.length &&
        crypto.createHash("sha256").update(saved).digest("hex") === image.sha256)
    }
    return stored
  }

  async stageStandaloneSubmission(messageID: string, key: SessionSurfaceKey, content: SessionSurfaceDraftContent) {
    const directory = this.blobDirectory()
    await this.submissions.stage(messageID, undefined, () =>
      this.encodeDraft({ schemaVersion: 1, key, revision: 0, updatedAt: Date.now(), content }, directory))
  }

  private async loadPersistedDraft(key: SessionSurfaceKey): Promise<Draft | undefined> {
    const directory = this.blobDirectory()
    const file = this.draftPath(key)
    await this.writes.get(file)?.catch(() => undefined)
    let damaged: StoredDraft | undefined
    for (const candidate of [file, `${file}.previous`]) {
      try {
        const raw = await fs.readFile(candidate, "utf8")
        const saved = JSON.parse(raw) as StoredDraft
        if (!await this.verifyDraft(saved, key, directory)) continue
        const content = await this.decodeDraftContent(saved.draft.content, directory).catch((error) => {
          damaged ??= saved
          throw error
        })
        if (!damaged) return { ...saved.draft, key, content }
        break
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT")
          console.warn("[ChipMate New] 共享会话草稿快照无效，正在尝试备份快照")
      }
    }
    if (!damaged) return
    const saved = damaged
    const content = await this.decodeDraftContent(saved.draft.content, directory, true)
    // 保留包含原始附件引用的快照，以便用户在附件找回后继续恢复。
    await withDraftStorage(path.dirname(file), () =>
      writeDraftFile(`${file}.damaged`, JSON.stringify(saved)))
    return { ...saved.draft, key, content, recovery: undefined, missingAttachments: true }
  }

  private async decodeDraft(persisted: StoredDraft, key: SessionSurfaceKey, directory = this.blobDirectory()): Promise<Draft | undefined> {
    if (!await this.verifyDraft(persisted, key, directory)) return
    const content = await this.decodeDraftContent(persisted.draft.content, directory)
    return { ...persisted.draft, key, content }
  }

  private async verifyDraft(persisted: StoredDraft, key: SessionSurfaceKey, directory: string) {
    if (persisted?.draft?.schemaVersion !== 1 || !sameSessionSurfaceKey(key, persisted.draft.key) ||
      !Array.isArray(persisted.draft.content?.images) || typeof persisted.draft.content.text !== "string") return false
    const checksum = crypto.createHash("sha256").update(JSON.stringify(persisted.draft)).digest("hex")
    if (checksum !== persisted.checksum) return false
    return !path.dirname(path.dirname(directory)).endsWith(`${path.sep}accounts`) ||
      !await isUnownedDraft(this.draftRoot(), path.dirname(directory), persisted)
  }

  private async decodeDraftContent(content: StoredDraft["draft"]["content"], directory: string, partial = false): Promise<SessionSurfaceDraftContent> {
    const images = await Promise.all(content.images.map(async (image) => {
      try {
        if (!/^[a-f0-9]{64}$/.test(image.sha256)) throw new Error("共享草稿附件校验失败")
        const data = await fs.readFile(path.join(directory, image.sha256))
        if (crypto.createHash("sha256").update(data).digest("hex") !== image.sha256) throw new Error("共享草稿附件校验失败")
        return { ...image, dataUrl: `data:${image.mime};base64,${data.toString("base64")}` }
      } catch (error) {
        if (!partial) throw error
      }
    }))
    return { ...content, images: images.filter((image) => image !== undefined) }
  }

  private async removePersistedDraft(key: SessionSurfaceKey): Promise<void> {
    const directory = this.draftDirectory()
    const file = draftFile(directory, key)
    await withDraftStorage(directory, async () => {
      await Promise.all([file, `${file}.previous`, `${file}.damaged`].map((entry) => fs.unlink(entry).catch(ignoreMissing)))
    })
    this.scheduleCleanup(directory)
  }

  private scheduleCleanup(directory: string, retry = true) {
    if (this.disposed || this.cleanupTimers.has(directory)) return
    const timer = setTimeout(() => {
      this.cleanupTimers.delete(directory)
      void this.cleanupOrphanBlobs(directory).then((complete) => {
        if (complete === false && retry) this.scheduleCleanup(directory, false)
      }).catch((error) => console.warn("[ChipMate New] 附件清理已推迟", (error as NodeJS.ErrnoException)?.code ?? "unknown"))
    }, 50)
    timer.unref?.()
    this.cleanupTimers.set(directory, timer)
  }

  private async removePersistedDraftAfterWrites(key: SessionSurfaceKey): Promise<void> {
    const generation = this.generation
    if (generation !== this.generation) return
    await this.writes.get(this.draftPath(key))?.catch(() => undefined)
    if (generation === this.generation) await this.removePersistedDraft(key)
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

  private async cleanupOrphanBlobs(directory: string) {
    const version = await draftStorageVersion(directory).catch((error) => { ignoreMissing(error) })
    if (!version) return
    const blobsDirectory = path.join(directory, "blobs")
    const referenced = new Set<string>()
    let entries: string[]
    try {
      entries = await fs.readdir(directory)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return
      throw error
    }
    for (const entry of entries) {
      if (!/^([a-f0-9]{64}\.json(?:\.(?:previous|damaged))?|submission-[a-f0-9]{64}\.json)$/.test(entry)) continue
      try {
        const raw = await fs.readFile(path.join(directory, entry), "utf8")
        const value = JSON.parse(raw) as StoredDraft & { snapshot?: StoredDraft }
        const draft = (value.snapshot ?? value).draft
        for (const image of draft?.content.images ?? []) referenced.add(image.sha256)
        for (const alternate of draft?.recovery?.parked ?? []) {
          for (const image of alternate.content.images) referenced.add(image.sha256)
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT" && entry.startsWith("submission-")) continue
        console.warn("[ChipMate New] 草稿引用无法读取，本轮保留所有附件")
        return
      }
    }
    const blobs = await fs.readdir(blobsDirectory).catch((error) => {
      ignoreMissing(error)
      return [] as string[]
    })
    const candidates = blobs.filter((blob) => /^[a-f0-9]{64}$/.test(blob) && !referenced.has(blob))
    for (let start = 0; start < candidates.length; start += 32) {
      const removed = await withDraftCleanup(directory, version, async () => {
        await Promise.all(candidates.slice(start, start + 32).map((blob) => fs.unlink(path.join(blobsDirectory, blob)).catch(ignoreMissing)))
      })
      if (!removed) return false
    }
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
