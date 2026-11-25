import { withQaModelCalls } from "@opencode-ai/core/chipmate/ai-relay"
import {
  CodeIndexAnalysisService,
  CodeIndexManager,
  disabledCodeGraphSidecarStatus,
} from "@chipmate/chipmate-indexing/engine"
import { Flock } from "@opencode-ai/core/util/flock"
import { normalizeIndexingStatus } from "@chipmate/chipmate-indexing/status"
import type { Event, Request, Result } from "./indexing-worker-protocol"
import { ProjectIndexStorage, pausedStorageStatus, projectIndexStorageEnabled } from "./index-storage"
import { canonical, privateDirectory } from "./index-storage-files"
import type { IndexingPressure } from "./indexing-memory"

export function createIndexingHost(send: (message: Result | Event) => void) {
  let manager: CodeIndexManager | undefined
  let mode: IndexingPressure = "normal"
  let stopping = false
  let closing: Promise<void> | undefined
  let progress: { dispose(): void } | undefined
  let telemetry: { dispose(): void } | undefined
  let usage: Awaited<ReturnType<ProjectIndexStorage["use"]>> | undefined
  let baselineUse: typeof usage
  let storage: ProjectIndexStorage | undefined
  let relocation: Promise<void> | undefined
  let controller: AbortController | undefined
  let poll: ReturnType<typeof setInterval> | undefined
  const readers = new Map<CodeIndexManager, Set<Promise<unknown>>>()

  const readQuery = <T>(index: CodeIndexManager, run: () => Promise<T>) => {
    const pending = readers.get(index) ?? new Set()
    readers.set(index, pending)
    const task = Promise.resolve().then(run)
    pending.add(task)
    return task.finally(() => {
      pending.delete(task)
      if (!pending.size) readers.delete(index)
    })
  }

  const shutdown = async (index?: CodeIndexManager) => {
    if (!index) return
    await Promise.allSettled(readers.get(index) ?? [])
    try { await index.dispose() } finally { await index.checkpoint() }
  }

  const release = async () => {
    controller?.abort()
    if (poll) clearInterval(poll)
    poll = undefined
    await relocation
    progress?.dispose()
    telemetry?.dispose()
    progress = undefined
    telemetry = undefined
    const current = manager
    manager = undefined
    try {
      await shutdown(current)
    } finally {
      await Promise.all([usage?.release(), baselineUse?.release()])
      usage = undefined
      baselineUse = undefined
    }
  }

  const dispose = () => {
    stopping = true
    return closing ??= release()
  }

  const checkpoint = async () => {
    await manager?.checkpoint()
  }

  function attach(next: CodeIndexManager) {
    progress?.dispose()
    telemetry?.dispose()
    manager = next
    next.setMemoryPressure(mode)
    progress = next.onProgressUpdate.on(() => {
      send({ type: "event", event: "status", data: normalizeIndexingStatus(next) })
    })
    telemetry = next.onTelemetry.on((data) => send({ type: "event", event: "telemetry", data }))
  }

  const init = async (request: Extract<Request, { method: "init" }>) => {
    await release()
    if (stopping) throw new Error("索引实例正在退出")
    const input = request.input
    if (input.lancedbPath) process.env.CHIPMATE_LANCEDB_PATH = input.lancedbPath
    const admission = process.env.CHIPMATE_INDEXING_SCAN_ROOT
    controller = new AbortController()
    const { signal } = controller
    let baselineRoot: string | undefined
    let compact: boolean | undefined
    let identity: string | undefined
    storage = undefined
    let root = input.root
    if (projectIndexStorageEnabled()) {
      storage = new ProjectIndexStorage(input.root, await canonical(input.directory))
      await storage.registerWorker()
      if (input.baselineDirectory) {
        const baseline = new ProjectIndexStorage(input.root, await canonical(input.baselineDirectory))
        baselineUse = await baseline.use(signal)
        baselineRoot = (await baseline.current())?.root ?? storage.legacy
      }
      usage = await storage.use(signal)
      const row = await storage.lock(async () => {
        const row = await storage!.resolve()
        await storage!.describe(input.config)
        return row
      }, signal)
      if (row.phase === "paused" || row.empty) {
        await Promise.all([usage?.release(), baselineUse?.release()])
        usage = undefined
        baselineUse = undefined
        send({ type: "result", id: request.id, method: "init", ok: true, value: pausedStorageStatus(row) })
        return
      }
      root = row.root
      compact = row.compact
      identity = row.identity ?? root
      if (root !== storage.legacy) await privateDirectory(root)
    }

    const open = async (target: string, runtime?: Awaited<ReturnType<CodeIndexManager["freezeStorage"]>>, projectLayout = compact) => {
      signal.throwIfAborted()
      const next = new CodeIndexManager(input.directory, target, input.baselineDirectory, {
        activity: (busy) => {
          if (!relocation) send({ type: "event", event: "activity", data: busy })
        },
        run: (work, cancellation) => admission ? Flock.withLock("indexing-full-scan", work, {
          dir: admission, signal: cancellation, timeoutMs: 24 * 60 * 60 * 1000,
          onWait: () => send({ type: "event", event: "status", data: { ...normalizeIndexingStatus(next), state: "In Progress", message: "等待其他项目完成全量扫描，可继续聊天或取消索引" } }),
        }) : work(),
      }, { baselineRoot, runtime, identity, compact: projectLayout })
      next.setMemoryPressure(mode)
      try {
        await next.initialize(input.config)
        return next
      } catch (error) {
        await shutdown(next)
        throw error
      }
    }
    const next = await open(root)
    attach(next)
    send({ type: "result", id: request.id, method: "init", ok: true, value: normalizeIndexingStatus(next) })
    if (!storage || !usage) return

    const registry = storage
    const token = usage.token
    let announced: number | undefined
    const relocate = async () => {
      if (signal.aborted || relocation || !manager) return
      const row = await registry.current()
      if (!row || signal.aborted || relocation || !manager) return
      if (row.phase === "blocked" && row.message && announced !== row.revision) {
        announced = row.revision
        const status = normalizeIndexingStatus(manager)
        send({ type: "event", event: "status", data: {
          ...status,
          notices: [...(status.notices ?? []), {
            id: `index-storage-${row.workspace}-${row.revision}`,
            level: "warning",
            message: `项目索引迁移受阻：${row.message}。旧索引仍可使用，可在 ChipMate 设置的索引存储管理中重试或选用其他目录。`,
          }],
        } })
      }
      if (row.phase === "ready" || row.phase === "blocked" || row.phase === "cancelled") {
        if (Date.now() - row.used >= 60_000) await registry.lock(() => registry.updateSize(row), signal)
        return
      }
      const old = manager
      let candidate: CodeIndexManager | undefined
      let runtime: Awaited<ReturnType<CodeIndexManager["freezeStorage"]>>
      send({ type: "event", event: "activity", data: true })
      const task = registry.migrate(
        token,
        signal,
        async () => { runtime = await old.freezeStorage() },
        async (target, compact) => {
          candidate = await open(target, runtime, compact)
          await candidate.verifyRelocation(old)
          return normalizeIndexingStatus(candidate)
        },
        async () => {
          attach(candidate!)
          send({ type: "event", event: "status", data: normalizeIndexingStatus(candidate!) })
          await shutdown(old)
        },
        async () => {
          await shutdown(candidate)
          if (signal.aborted) return
          // 恢复后正常跑增量比对，补上暂停监听期间的变更。
          await shutdown(old)
          const restored = await open(row.root, runtime, row.compact)
          attach(restored)
          send({ type: "event", event: "status", data: normalizeIndexingStatus(restored) })
        },
      ).catch((error) => {
        if (!signal.aborted) send({ type: "event", event: "log", data: {
          level: "warn", message: `项目索引迁移未完成：${error instanceof Error ? error.message : String(error)}`,
        } })
      }).finally(() => {
        relocation = undefined
        send({ type: "event", event: "activity", data: false })
      })
      relocation = task
    }
    const check = () => void relocate().catch((error) => send({ type: "event", event: "log", data: {
      level: "warn", message: `项目索引状态读取失败：${error instanceof Error ? error.message : String(error)}`,
    } }))
    poll = setInterval(check, 5_000)
    poll.unref?.()
    check()
  }

  const handle = async (request: Request) => {
    try {
      if (request.method === "dispose") {
        await dispose()
        send({ type: "result", id: request.id, method: "dispose", ok: true, value: undefined })
        return
      }
      if (stopping) throw new Error("索引实例正在退出")

      if (request.method === "search") {
        const current = manager
        const value = current ? await readQuery(current, () => withQaModelCalls(request.qaSession, () => current.searchIndex(request.input.query, request.input.directoryPrefix))) : []
        send({ type: "result", id: request.id, method: "search", ok: true, value })
        return
      }

      if (request.method === "documentSearch") {
        const { query, ...options } = request.input
        const current = manager
        const value = current ? await readQuery(current, () => withQaModelCalls(request.qaSession, () => current.searchDocuments(query, options))) : []
        send({ type: "result", id: request.id, method: "documentSearch", ok: true, value })
        return
      }

      if (request.method === "rebuild" || request.method === "rebuildDocuments" || request.method === "updateConfig") {
        if (relocation && manager) {
          send({ type: "result", id: request.id, method: request.method, ok: true, value: normalizeIndexingStatus(manager) })
          return
        }
        if (!manager && storage) {
          const row = await storage.current()
          if (row) {
            send({ type: "result", id: request.id, method: request.method, ok: true, value: pausedStorageStatus(row) })
            return
          }
        }
      }

      if (request.method === "rebuild") {
        if (!manager) throw new Error("索引尚未初始化")
        await manager.startIndexing()
        send({ type: "result", id: request.id, method: "rebuild", ok: true, value: normalizeIndexingStatus(manager) })
        return
      }
      if (request.method === "rebuildDocuments") {
        if (!manager) throw new Error("Indexing process is not initialized.")
        await manager.rebuildDocuments()
        send({
          type: "result",
          id: request.id,
          method: "rebuildDocuments",
          ok: true,
          value: normalizeIndexingStatus(manager),
        })
        return
      }

      if (request.method === "documentDiagnostics") {
        const value = manager ? await manager.getDocumentDiagnosticReport(request.input.runId) : undefined
        send({ type: "result", id: request.id, method: "documentDiagnostics", ok: true, value })
        return
      }

      if (request.method === "updateConfig") {
        if (!manager) throw new Error("Indexing process is not initialized.")
        await manager.handleSettingsChange(request.input)
        send({
          type: "result",
          id: request.id,
          method: "updateConfig",
          ok: true,
          value: normalizeIndexingStatus(manager),
        })
        return
      }

      if (request.method === "queryEvidence") {
        const { query, ...options } = request.input
        const current = manager
        const value = current
          ? await readQuery(current, () => withQaModelCalls(request.qaSession, () => current.queryEvidence(query, options)))
          : await new CodeIndexAnalysisService().queryEvidence(query, options, { reason: "indexing-not-initialized" })
        send({ type: "result", id: request.id, method: "queryEvidence", ok: true, value })
        return
      }

      if (request.method === "codeGraphStatus") {
        const value = manager
          ? manager.getCodeGraphStatus()
          : disabledCodeGraphSidecarStatus({ reason: "indexing-not-initialized" })
        send({ type: "result", id: request.id, method: "codeGraphStatus", ok: true, value })
        return
      }

      await init(request)
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err)
      send({ type: "result", id: request.id, method: request.method, ok: false, error })
    }
  }

  const pressure = (value: IndexingPressure) => {
    mode = value
    manager?.setMemoryPressure(value)
  }

  return { handle, dispose, checkpoint, pressure }
}
