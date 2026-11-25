import { createHash } from "node:crypto"
import * as fs from "node:fs/promises"
import path from "node:path"
import type { ChipMateClient } from "@chipmate/sdk/v2/client"
import type { SessionSurfaceDraft, SessionSurfaceKey, SubmissionResult, SubmissionView } from "../../shared/session-surface"
import { withDraftStorage, writeDraftFile } from "./draft-storage"
import { conversationDiagnostic } from "../diagnostics/conversation"

type StoredContent = Omit<SessionSurfaceDraft["content"], "images"> & {
  images: Array<Omit<SessionSurfaceDraft["content"]["images"][number], "dataUrl"> & { sha256: string }>
}
type DraftRecovery = { taken: string[]; parked: Array<{ id: string; content: StoredContent; missingAttachments?: boolean }> }

export type StoredDraft = {
  checksum: string
  draft: Omit<SessionSurfaceDraft, "content"> & {
    content: StoredContent
    recovery?: DraftRecovery
    accountDirectory?: string
  }
}

type Target = { sessionID: string; directory: string }
export type Submission = {
  messageID: string
  operationId?: string
  key: SessionSurfaceKey
  revision?: number
  snapshot?: StoredDraft
  owner?: number
  target?: Target
  phase: "staged" | "sending" | "checking" | "recover" | "saved"
  stop?: { operationId: string; reached?: boolean; beforeIntake?: true }
}

export type RestoreDraft = { revision: number; authorized: () => boolean }

type Connection = {
  getClient(): ChipMateClient | null
  onStateChange(listener: (state: string) => void): () => void
  onEvent(listener: (event: { type: string; properties?: unknown }) => void): () => void
}

export type Receipt = NonNullable<Awaited<ReturnType<ChipMateClient["session"]["promptSubmission"]>>["data"]>
const states = ["pending", "saved", "stopping", "stopped", "finished", "failed", "interrupted", "conflict"] as const

export function receiptFrom(response?: Response): Receipt | undefined {
  if (!response?.ok) return
  const state = states.find((state) => state === response.headers.get("x-chipmate-prompt-state"))
  if (state) return { state, saved: response.headers.get("x-chipmate-prompt-saved") === "1" }
}
const terminal = (receipt: Receipt) => ["stopped", "finished", "interrupted", "failed", "conflict"].includes(receipt.state)
function isReceipt(data: unknown): data is Receipt {
  if (!data || typeof data !== "object") return false
  const receipt = data as Receipt
  return typeof receipt.saved === "boolean" && (receipt.state === "missing" || states.some((state) => state === receipt.state))
}
const missing = (error: unknown) => (error as NodeJS.ErrnoException).code === "ENOENT"
function anotherHost(pid?: number) {
  if (!pid || !Number.isInteger(pid) || pid <= 0 || pid === process.pid) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM"
  }
}

export class PromptSubmissions {
  private readonly entries = new Map<string, Submission>()
  private readonly active = new Set<string>()
  private readonly writes = new Map<string, Promise<unknown>>()
  private readonly stops = new Map<string, Promise<void>>()
  private readonly checks = new Map<string, Promise<void>>()
  private readonly waiting = new Map<string, number>()
  private readonly savedHints = new Set<string>()
  private readonly unsubscribes: Array<() => void> = []
  private loaded?: Promise<void>
  private timer?: ReturnType<typeof setTimeout>
  private scan = 0
  private delay = 1200
  private client?: () => ChipMateClient | null
  private disposed = false

  constructor(
    private readonly directory: () => string,
    private readonly changed: (key: SessionSurfaceKey) => void,
    private readonly accepted: (entry: Submission) => Promise<void>,
    private readonly restored: (entry: Submission, request?: RestoreDraft) => Promise<boolean>,
    private readonly resolve: (key: SessionSurfaceKey) => SessionSurfaceKey,
    private readonly resolved: (entry: Submission, result: SubmissionResult) => void,
  ) {}

  connect(connection: Connection) {
    this.client = () => {
      try {
        return connection.getClient()
      } catch {
        return null
      }
    }
    this.unsubscribes.push(connection.onStateChange((state) => {
      if (state === "connected") {
        this.delay = 1200
        void this.recheck().catch(this.log)
      } else {
        this.savedHints.clear()
      }
    }), connection.onEvent((event) => this.observeEvent(event)))
    void this.recheck().catch(this.log)
  }

  private observeEvent(event: { type: string; properties?: unknown }) {
    if (event.type === "session.queue.changed") {
      const queue = event.properties as { sessionID: string; active?: string; queued: string[] }
      for (const id of [...queue.queued, queue.active]) {
        if (id && this.entries.get(id)?.target?.sessionID === queue.sessionID) this.savedHints.add(id)
      }
      const client = this.client?.()
      if (client && queue.active && this.entries.get(queue.active)?.stop) {
        void this.flushStop(queue.active, client).catch(this.log)
      }
    }
    if (event.type === "message.updated") this.checkLateIntake(event.properties)
    if (["session.queue.changed", "message.part.updated", "session.idle"].includes(event.type)) this.schedule()
  }

  private checkLateIntake(properties: unknown) {
    const message = (properties as { info?: { id: string; sessionID: string; role: string } } | undefined)?.info
    if (message?.role !== "user") return
    const entry = this.entries.get(message.id)
    if (!entry?.stop?.beforeIntake || entry.target?.sessionID !== message.sessionID) return
    const client = this.client?.()
    if (client) void this.check(entry.messageID, client)
  }

  dispose() {
    this.disposed = true
    clearTimeout(this.timer)
    for (const unsubscribe of this.unsubscribes) unsubscribe()
  }

  private log(error: unknown) {
    // 路径和原稿属于恢复数据，不属于日志。
    console.warn("[ChipMate New] 对话提交对账未完成", (error as NodeJS.ErrnoException)?.code ?? "unknown")
  }

  private file(id: string) {
    return path.join(this.directory(), `submission-${createHash("sha256").update(id).digest("hex")}.json`)
  }

  private load() {
    return this.loaded ??= (async () => {
      const files = await fs.readdir(this.directory()).catch((error) => {
        if (missing(error)) return [] as string[]
        throw error
      })
      for (const file of files.filter((file) => file.startsWith("submission-") && file.endsWith(".json"))) {
        try {
          const entry = JSON.parse(await fs.readFile(path.join(this.directory(), file), "utf8")) as Submission
          if (typeof entry.messageID !== "string" || path.basename(this.file(entry.messageID)) !== file ||
              !entry.key || typeof entry.key.id !== "string") continue
          if (anotherHost(entry.owner)) continue
          if (entry.phase === "staged") entry.phase = "recover"
          if (entry.phase === "sending") entry.phase = "checking"
          if (entry.stop?.beforeIntake) this.waiting.set(entry.messageID, performance.now())
          this.entries.set(entry.messageID, entry)
        } catch (error) {
          if (!missing(error)) this.log(error)
        }
      }
    })().catch((error) => {
      this.loaded = undefined
      throw error
    })
  }

  private async serial<T>(id: string, work: () => Promise<T>): Promise<T> {
    await this.load()
    const before = this.writes.get(id)
    const next = (before?.catch(this.log) ?? Promise.resolve()).then(work)
    this.writes.set(id, next)
    try {
      return await next
    } finally {
      if (this.writes.get(id) === next) this.writes.delete(id)
    }
  }

  private async save(entry: Submission, notify = true, storageLocked = false) {
    const write = () => writeDraftFile(this.file(entry.messageID), JSON.stringify({ ...entry, owner: process.pid }))
    if (storageLocked) await write()
    else await withDraftStorage(this.directory(), write)
    this.entries.set(entry.messageID, entry)
    if (notify) this.changed(this.resolve(entry.key))
  }

  private async remove(entry: Submission) {
    await withDraftStorage(this.directory(), () => fs.unlink(this.file(entry.messageID)).catch((error) => { if (!missing(error)) throw error }))
    this.entries.delete(entry.messageID)
    this.savedHints.delete(entry.messageID)
    this.waiting.delete(entry.messageID)
    this.changed(this.resolve(entry.key))
  }

  stage(messageID: string, operationId: string | undefined, encode: () => Promise<StoredDraft>) {
    // 已经落盘的回执可能正在回调草稿恢复，不再等待同一消息的串行任务。
    if (this.entries.get(messageID)?.snapshot) return Promise.resolve()
    return this.serial(messageID, async () => {
      const entry = this.entries.get(messageID)
      if (entry?.snapshot) return
      await withDraftStorage(this.directory(), async () => {
        const snapshot = await encode()
        await this.save({
          ...entry, messageID, operationId, key: snapshot.draft.key, revision: snapshot.draft.revision,
          snapshot, phase: entry?.phase ?? "staged",
        }, false, true)
      })
    })
  }

  async views(key: SessionSurfaceKey): Promise<SubmissionView[]> {
    await this.load()
    const target = this.resolve(key)
    return [...this.entries.values()].flatMap<SubmissionView>((entry) => {
      const current = this.resolve(entry.key)
      if (target.kind !== current.kind || target.id !== current.id) return []
      if (entry.stop) {
        if (entry.stop.beforeIntake && !entry.snapshot) return []
        return [{ messageID: entry.messageID, state: entry.stop.beforeIntake ? "reserved" : "stopping", ...(entry.snapshot && { canRestore: true }) }]
      }
      if (entry.phase === "checking" || entry.phase === "recover")
        return [{ messageID: entry.messageID, state: entry.phase, ...(entry.snapshot && { canRestore: true }) }]
      if (entry.phase === "sending" || entry.phase === "staged") return [{ messageID: entry.messageID, state: "sending" }]
      return []
    })
  }

  /** 此记录必须先于 HTTP 派发落盘，且不能因面板销毁而丢失。 */
  async dispatch(input: { messageID: string; key: SessionSurfaceKey; target: Target; revision?: number }) {
    this.active.add(input.messageID)
    try {
      await this.serial(input.messageID, async () => {
        const entry = this.entries.get(input.messageID)
        const { messageID, target, key, revision } = input
        if (entry?.target && entry.target.sessionID !== target.sessionID) {
          throw new Error("消息提交目标已改变")
        }
        await this.save({ ...entry, messageID, target, key, revision, phase: "sending" }, false)
      })
    } catch (error) {
      this.active.delete(input.messageID)
      throw error
    }
  }

  async flushStop(id: string, client: ChipMateClient) {
    await this.stops.get(id)
    if (this.disposed || !this.entries.get(id)?.stop) return
    const check = this.checks.get(id)
    if (check) await check
    await this.check(id, client)
  }

  stop(input: { messageID: string; key: SessionSurfaceKey; operationId: string; target?: Target }, client: ChipMateClient | null) {
    const id = input.messageID
    const durable = this.serial(id, async () => {
      const entry = this.entries.get(input.messageID)
      const { messageID, key, operationId, target } = input
      if (entry && (this.resolve(entry.key).id !== this.resolve(key).id || this.resolve(entry.key).kind !== this.resolve(key).kind))
        throw new Error("停止请求与原提交不匹配")
      if (client && !this.client) this.client = () => client
      await this.save({
        ...entry, messageID, key, target: entry?.target ?? target,
        phase: entry?.phase ?? "sending", stop: entry?.stop ?? { operationId },
      })
    })
    this.stops.set(id, durable)
    return durable.finally(() => {
      if (this.stops.get(id) === durable) this.stops.delete(id)
      if (client) void this.flushStop(id, client).catch(this.log).finally(() => this.schedule())
    })
  }

  settle(id: string, receipt?: Receipt, client?: ChipMateClient) {
    this.active.delete(id)
    return this.serial(id, async () => {
      if (this.disposed) return
      const entry = this.entries.get(id)
      if (entry) await this.apply(entry, receipt)
    }).finally(() => {
      if (client && !this.client) this.client = () => client
      if (client) this.schedule()
    })
  }

  failBeforeDispatch(id: string) {
    this.active.delete(id)
    return this.serial(id, async () => {
      if (this.disposed) return
      const entry = this.entries.get(id)
      if (entry) await this.recover(entry)
    })
  }

  abandon(id: string, key: SessionSurfaceKey) {
    return this.serial(id, async () => {
      const entry = this.entries.get(id)
      const current = entry && this.resolve(entry.key)
      if (!entry || entry.phase !== "staged" || current?.id !== key.id || current.kind !== key.kind) return
      await this.recover(entry)
    })
  }

  async drop(key: SessionSurfaceKey) {
    await this.load()
    const list = [...this.entries.values()].filter((entry) => {
      const current = this.resolve(entry.key)
      return current.kind === key.kind && current.id === key.id
    })
    await Promise.all(list.map(({ messageID }) => this.serial(messageID, async () => {
      const entry = this.entries.get(messageID)
      if (entry) await this.remove(entry)
    })))
  }

  async promote(from: SessionSurfaceKey, to: SessionSurfaceKey) {
    await this.load()
    const list = [...this.entries.values()].filter((entry) => entry.key.kind === from.kind && entry.key.id === from.id)
    await Promise.all(list.map(({ messageID }) => this.serial(messageID, async () => {
      const entry = this.entries.get(messageID)
      if (entry?.key.kind === from.kind && entry.key.id === from.id) await this.save({ ...entry, key: to })
    })))
  }

  restore(id: string, key: SessionSurfaceKey, request: RestoreDraft) {
    return this.serial(id, async () => {
      const entry = this.entries.get(id)
      const current = entry && this.resolve(entry.key)
      if (!entry?.snapshot || current?.id !== key.id || current.kind !== key.kind) return false
      if (!entry.stop && entry.phase !== "recover" && entry.phase !== "checking") return false
      if (!(await this.restored(entry, request))) return false
      if (entry.phase === "recover" && !entry.stop) await this.remove(entry)
      else await this.save({ ...entry, snapshot: undefined })
      this.recordStop(entry, "原稿已取回")
      return true
    })
  }

  private async recover(entry: Submission) {
    if (!entry.snapshot || await this.restored(entry)) await this.remove(entry)
    else if (entry.phase !== "recover") await this.save({ ...entry, phase: "recover", stop: undefined })
    this.resolved(entry, "failed")
  }

  private async apply(entry: Submission, receipt?: Receipt) {
    if (!entry.stop && receipt?.saved && receipt.state === "failed") {
      await this.recover(entry)
      return
    }
    if (receipt?.saved && entry.phase !== "saved") {
      await this.acceptSaved(entry, receipt)
    } else if (!entry.stop && (receipt?.state === "failed" || receipt?.state === "conflict")) {
      await this.recover(entry)
    } else if (entry.phase !== "checking" && entry.phase !== "saved" && entry.phase !== "recover") {
      if (!this.waiting.has(entry.messageID)) this.waiting.set(entry.messageID, performance.now())
      await this.save({ ...entry, phase: "checking" })
    }
  }

  private async acceptSaved(entry: Submission, receipt: Receipt) {
    await this.accepted(entry)
    if (entry.phase === "checking" && entry.target) conversationDiagnostic({
      stage: "send-accepted", operationId: entry.operationId, sessionID: entry.target.sessionID, messageID: entry.messageID,
      result: "重查确认用户消息已完整入库",
    }, entry.target.directory)
    const since = this.waiting.get(entry.messageID)
    if (since !== undefined && entry.target) conversationDiagnostic({
      stage: "prompt-confirmation-wait", operationId: entry.operationId, sessionID: entry.target.sessionID,
      messageID: entry.messageID, elapsed: performance.now() - since,
    }, entry.target.directory)
    const next = { ...entry, phase: "saved" as const, snapshot: undefined }
    if (!entry.stop || terminal(receipt)) await this.remove(next)
    else await this.save(next)
    this.resolved(entry, receipt.state === "stopped" ? "stopped" : "saved")
  }

  private async finishStop(entry: Submission, receipt: Receipt) {
    const state = receipt.state === "stopped" ? "目标已停止" : "目标执行已结束"
    this.recordStop(entry, state)
    if (receipt.state === "stopped" && !receipt.saved) {
      await this.recover({ ...entry, stop: undefined })
      return
    }
    if (entry.phase !== "saved") {
      await this.apply({ ...entry, stop: undefined }, receipt)
      return
    }
    await this.remove(entry)
    if (receipt.state === "stopped") this.resolved(entry, "stopped")
  }

  private recordStop(entry: Submission, result: string) {
    if (!entry.target || !entry.stop) return
    const { sessionID, directory } = entry.target
    conversationDiagnostic({
      stage: "cancel-result", sessionID, messageID: entry.messageID, operationId: entry.stop.operationId, result,
    }, directory)
  }

  private async sendStop(
    entry: Submission,
    client: ChipMateClient,
    target: { sessionID: string; directory: string; messageID: string },
    stop: NonNullable<Submission["stop"]>,
  ) {
    const { operationId } = stop
    const { response, data } = await client.session.stopPromptSubmission(target, {
      signal: AbortSignal.timeout(4000), headers: { "x-chipmate-cancel-operation": operationId },
    })
    if (this.disposed || this.client?.() !== client) return true
    if (isReceipt(data) && data.state !== "missing") {
      if (terminal(data)) {
        await this.finishStop(entry, data)
        return true
      }
      await this.observeStop(entry, data)
      return false
    }
    if (isReceipt(data) && data.state === "missing") return await this.unavailable(entry, "stop-unavailable")
    if (response?.status === 404) return await this.inspectStopSupport(entry, client, target)
    return false
  }

  private async inspectStopSupport(entry: Submission, client: ChipMateClient, target: Target) {
    const options = { signal: AbortSignal.timeout(4000) }
    const capabilities = (await client.experimental.capabilities.get({ directory: target.directory }, options)).data
    const session = (await client.session.get(target, options)).data
    if (this.disposed || this.client?.() !== client) return true
    if (!capabilities?.promptSubmissionStop && session?.id !== target.sessionID) return false
    const legacy = typeof capabilities?.backgroundSubagents === "boolean" && !capabilities.promptSubmissionStop
    return await this.unavailable(entry, legacy ? "legacy-stop" : "stop-unavailable")
  }

  private async observeStop(entry: Submission, receipt: Receipt) {
    if (!entry.stop || receipt.state !== "stopping") return
    if (entry.stop.reached && entry.stop.beforeIntake === receipt.stopBeforeIntake) return
    this.recordStop(entry, receipt.stopBeforeIntake ? "停止标记已落盘，正文尚未入库" : "CLI 已保存停止意图")
    await this.save({ ...entry, stop: { operationId: entry.stop.operationId, reached: true, beforeIntake: receipt.stopBeforeIntake } })
    if (receipt.stopBeforeIntake) {
      if (!this.waiting.has(entry.messageID)) this.waiting.set(entry.messageID, performance.now())
      this.resolved(entry, "failed")
    }
  }

  private async unavailable(entry: Submission, result: "legacy-stop" | "stop-unavailable") {
    this.recordStop(entry, result === "legacy-stop" ? "旧 CLI 不支持单条停止" : "未能确认目标可单条停止")
    if (!entry.snapshot && !this.active.has(entry.messageID)) await this.remove(entry)
    else await this.save({ ...entry, stop: undefined })
    this.resolved(entry, result)
    return true
  }

  private async confirmFromHistory(entry: Submission, client: ChipMateClient, target: {
    sessionID: string; directory: string; messageID: string
  }) {
    // 旧 CLI 在逐个保存部件之后才入队；只有消息头的历史查询不能证明附件完整。
    if (!this.savedHints.has(entry.messageID)) return
    const { data: history } = await client.session.message(target, { signal: AbortSignal.timeout(4000) })
    if (this.disposed) return
    if (history?.info.role === "user" && history.info.id === target.messageID && history.info.sessionID === target.sessionID && history.parts.length) {
      await this.apply(entry, { state: "saved", saved: true })
    }
  }

  private check(id: string, client: ChipMateClient) {
    const pending = this.checks.get(id)
    if (pending) return pending
    const operation = this.serial(id, async () => {
      if (this.disposed) return
      const entry = this.entries.get(id)
      if (!entry?.target || (entry.phase === "recover" && !entry.stop)) return
      const { sessionID, directory } = entry.target
      const target = { sessionID, directory, messageID: id }
      if (entry.stop && !entry.stop.reached && await this.sendStop(entry, client, target, entry.stop)) return
      if (this.active.has(id)) return
      const current = this.entries.get(id) ?? entry
      const { response, data } = await client.session.promptSubmission(target, { signal: AbortSignal.timeout(4000) })
      if (this.disposed || this.client?.() !== client) return
      if (isReceipt(data) && data.state !== "missing") {
        await this.reconcileReceipt(current, data)
        return
      }
      if (response?.status === 404 || data?.state === "missing") await this.confirmFromHistory(current, client, target)
    }).catch(this.log).finally(() => {
      this.checks.delete(id)
    })
    this.checks.set(id, operation)
    return operation
  }

  private async reconcileReceipt(entry: Submission, receipt: Receipt) {
    if (entry.stop && terminal(receipt)) return this.finishStop(entry, receipt)
    await this.observeStop(entry, receipt)
    await this.apply(this.entries.get(entry.messageID) ?? entry, receipt)
  }

  private logCheck = () => {
    this.timer = undefined
    this.delay = Math.min(this.delay * 2, 30_000)
    void this.recheck().catch(this.log)
  }

  private schedule() {
    if (this.disposed || this.timer || ![...this.entries.values()].some((entry) => this.shouldPoll(entry))) return
    this.timer = setTimeout(this.logCheck, this.delay)
    this.timer.unref?.()
  }

  private shouldPoll(entry: Submission) {
    if (!entry.target) return false
    if (!entry.stop?.beforeIntake) return entry.stop || entry.phase === "checking"
    return performance.now() - (this.waiting.get(entry.messageID) ?? 0) < 60_000
  }

  async recheck() {
    if (this.disposed) return
    await this.load()
    const client = this.client?.()
    if (!client) return
    const entries = [...this.entries.values()].filter((entry) => entry.target && (entry.stop || entry.phase === "checking"))
    if (!entries.length) return
    const first = this.scan % entries.length
    const batch = [...entries.slice(first), ...entries.slice(0, first)].slice(0, 12)
    this.scan = (first + batch.length) % entries.length
    await Promise.all(batch.map((entry) => this.check(entry.messageID, client)))
    this.schedule()
  }
}
