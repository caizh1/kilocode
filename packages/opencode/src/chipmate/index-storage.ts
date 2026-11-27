import path from "node:path"
import { realpathSync } from "node:fs"
import { randomUUID } from "node:crypto"
import { lstat, readFile, readdir, rm, writeFile } from "node:fs/promises"
import { Flock } from "@opencode-ai/core/util/flock"
import { participants, withStorageLock } from "@opencode-ai/core/chipmate/storage-migration/coordination"
import { relocatedPath, resolveStorageLocation } from "@opencode-ai/core/chipmate/storage-migration/location"
import { durable, renameDurable } from "@opencode-ai/core/chipmate/storage-migration/files"
import { disabledIndexingStatus, type IndexingStatus } from "@chipmate/chipmate-indexing/status"
import { verifyStorage } from "./storage/verify"
import {
  availableSpace,
  canonical,
  copyIndex,
  digest,
  inventory,
  ignoreGit,
  measurements,
  preflight,
  privateDirectory,
  removeIndex,
  removeEmptyIndex,
  removeStage,
  stat,
} from "./index-storage-files"

export type StorageAction = "retry" | "cancel" | "delete" | "enable" | "location" | "project"
type Phase = "ready" | "legacy" | "copying" | "verifying" | "waiting" | "blocked" | "cancelled" | "release" | "paused"
type Record = {
  workspace: string
  home: string
  root: string
  custom?: string
  phase: Phase
  message?: string
  pending?: string
  retired?: string
  compact?: boolean
  retiredCompact?: boolean
  copied: number
  total: number
  code: number
  documents: number
  released: number
  releasedFrom?: string
  crossVolume?: boolean
  availableChange?: number
  initialSpace?: number
  pendingDeletion?: boolean
  used: number
  revision: number
  empty?: boolean
  identity?: string
  vectorDirectory?: string
  remoteVectors?: boolean
  transaction?: string
}

type Owner = { pid: number; token: string }
type Acknowledge = (root: string, compact: boolean) => Promise<IndexingStatus>

export function projectIndexStorageEnabled() {
  return process.env.CHIPMATE_PRODUCT_PROFILE === "chipmate-v2" && process.env.CHIPMATE_PLATFORM === "vscode"
}

function alive(pid: number) {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH"
  }
}

async function read<T>(file: string): Promise<T | undefined> {
  try {
    return JSON.parse(await readFile(file, "utf8"))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error
  }
}

export class ProjectIndexStorage {
  readonly catalog: string
  readonly home: string
  readonly legacy: string
  private readonly owner: string
  private readonly key: string
  private readonly entry: string

  constructor(
    private readonly original: string,
    readonly workspace: string,
    source = process.env.CHIPMATE_STORAGE_SOURCE ?? original,
  ) {
    // 扩展的数据目录可由系统重定向，比如 macOS 的 /var。
    const state = realpathSync.native(path.dirname(original))
    this.legacy = path.join(state, path.basename(original))
    this.catalog = path.join(state, "index-storage")
    this.owner = digest(process.platform === "win32" ? source.toLowerCase() : source).slice(0, 12)
    this.key = digest(process.platform === "win32" ? workspace.toLowerCase() : workspace)
    this.home = path.join(workspace, ".chipmate-v2", "index", this.owner)
    this.entry = path.join(this.catalog, "projects", this.key)
  }

  private get receipt() {
    return path.join(this.entry, "state.json")
  }
  private get cancel() {
    return path.join(this.entry, "cancel.json")
  }
  private get participants() {
    return path.join(this.entry, "readers")
  }
  private get originalFiles() {
    return path.join(this.entry, "retired.json")
  }

  lock<T>(task: () => Promise<T>, signal?: AbortSignal) {
    return Flock.withLock(this.key, task, {
      dir: path.join(this.catalog, "locks"),
      signal,
      timeoutMs: 24 * 60 * 60 * 1000,
    })
  }

  async list() {
    const parent = path.dirname(this.entry)
    const ids = (
      await readdir(parent).catch((error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return []
        throw error
      })
    ).filter((id) => /^[a-f0-9]{64}$/.test(id))
    const rows = await Promise.all(
      ids.map(async (id) => this.relocate(await read<Record>(path.join(parent, id, "state.json")))),
    )
    return rows.filter((row): row is Record => Boolean(row)).sort((a, b) => b.code + b.documents - a.code - a.documents)
  }

  async current() {
    return this.relocate(await read<Record>(this.receipt))
  }

  private relocate(row: Record | undefined) {
    const source = process.env.CHIPMATE_STORAGE_SOURCE
    const active = process.env.CHIPMATE_STORAGE_ROOT
    if (!row || !source || !active || source === active) return row
    // 用户稍后完成旧的整库迁移时，项目登记也随用户数据一起移动。
    // 只更新实际路径，向量及检查点的逻辑身份保持原值。
    const rebase = (value: string | undefined) => value && relocatedPath(value, source, active)
    return {
      ...row,
      root: rebase(row.root)!,
      retired: rebase(row.retired),
      pending: rebase(row.pending),
      custom: rebase(row.custom),
    }
  }

  private write(record: Record) {
    return durable(this.receipt, record)
  }

  private async owners() {
    const names = await readdir(this.participants).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return []
      throw error
    })
    const owners: Owner[] = []
    for (const name of names.filter((item) => /^[a-f0-9-]+\.json$/.test(item))) {
      const file = path.join(this.participants, name)
      const owner = await read<Owner>(file)
      if (owner && Number.isSafeInteger(owner.pid) && owner.pid > 0 && alive(owner.pid)) owners.push(owner)
      else await rm(file, { force: true })
    }
    return owners
  }

  private async admissionLocation() {
    const source = process.env.CHIPMATE_STORAGE_SOURCE
    if (!source || path.basename(source) !== "v2") return
    return resolveStorageLocation(path.dirname(source), { home: process.env.CHIPMATE_TEST_STORAGE_HOME })
  }

  async registerWorker() {
    const location = await this.admissionLocation()
    if (!location) return
    const admitted = await read<{ registration: string }>(
      path.join(location.control, "participants", `${process.pid}.json`),
    )
    if (admitted) await durable(path.join(this.catalog, "workers", `${process.pid}.json`), admitted.registration)
  }

  private async olderWorkers(location: NonNullable<Awaited<ReturnType<ProjectIndexStorage["admissionLocation"]>>>) {
    for (const item of await participants(location)) {
      if (!item.alive || item.role !== "indexer" || item.pid === process.pid) continue
      const marker = await read<string>(path.join(this.catalog, "workers", `${item.pid}.json`))
      if (marker !== item.registration) return true
    }
    return false
  }

  async use(signal?: AbortSignal) {
    return this.lock(async () => {
      const token = randomUUID()
      const file = path.join(this.participants, `${token}.json`)
      await durable(file, { token, pid: process.pid } satisfies Owner)
      return { token, release: () => rm(file, { force: true }) }
    }, signal)
  }

  private target(custom?: string) {
    return custom ? path.join(custom, ".chipmate-v2", "index", `${this.owner}-${this.key.slice(0, 12)}`) : this.home
  }

  private async prepare(target: string, custom?: string, compact = false) {
    await privateDirectory(path.dirname(target))
    await ignoreGit(custom ?? this.workspace, path.dirname(target), path.join(this.catalog, "locks"))
    await preflight(target, target, this.workspace, [])
    const existing = await stat(target)
    await privateDirectory(target)
    return !existing || compact
  }

  async resolve(): Promise<Record> {
    const existing = await this.current()
    if (existing) {
      // 1.2.44 会持久化这个错误；在同一把项目锁内重新排队一次，保留用户取消及其他受阻状态。
      if (
        existing.phase === "blocked" &&
        existing.message === "项目索引文件路径超过 Windows 写入预算" &&
        !existing.empty &&
        !existing.pending &&
        !existing.pendingDeletion &&
        !existing.retired
      ) {
        const retry: Record = { ...existing, phase: "legacy", message: undefined, revision: existing.revision + 1 }
        await this.write(retry)
        return retry
      }
      return existing
    }
    const files = await inventory(this.legacy, this.workspace)
    const row: Record = {
      workspace: this.workspace,
      home: this.home,
      root: files.length ? this.legacy : this.home,
      identity: files.length ? this.original : this.home,
      phase: files.length ? "legacy" : "ready",
      copied: 0,
      total: 0,
      released: 0,
      used: Date.now(),
      revision: 1,
      ...measurements(files),
    }
    if (!files.length) {
      try {
        row.compact = await this.prepare(this.home)
      } catch (error) {
        row.phase = "blocked"
        row.empty = true
        row.message = error instanceof Error ? error.message : String(error)
      }
    }
    await this.write(row)
    return row
  }

  async describe(input: { vectorStoreProvider?: string; lancedbVectorStoreDirectory?: string }) {
    const row = await this.current()
    if (!row) return
    await this.write({
      ...row,
      vectorDirectory: input.vectorStoreProvider !== "qdrant" ? input.lancedbVectorStoreDirectory : undefined,
      remoteVectors: input.vectorStoreProvider === "qdrant",
    })
  }

  /** 只登记确实有旧索引的目录，管理页可清理尚未重新打开的项目。 */
  async discover() {
    if (await this.current()) return
    await this.lock(async () => {
      if (await this.current()) return
      const files = await inventory(this.legacy, this.workspace)
      if (files.length) await this.resolve()
    })
  }

  async updateSize(record: Record) {
    const row = await this.current()
    if (!row || row.revision !== record.revision || row.phase === "copying" || row.phase === "verifying") return
    const files = await inventory(row.root, this.workspace, undefined, row.compact)
    await this.write({ ...row, ...measurements(files), used: Date.now() })
  }

  async action(action: StorageAction, revision: number, directory?: string) {
    if (action === "cancel") {
      const row = await this.current()
      if (row?.revision !== revision || !["copying", "verifying"].includes(row.phase))
        throw new Error("迁移状态已变化，请刷新")
      await durable(this.cancel, { revision })
      return
    }
    await this.lock(async () => {
      const row = (await this.current()) ?? (await this.resolve())
      if (revision !== row.revision) throw new Error("索引状态已变化，请刷新")
      if (action === "delete") {
        if (row.retired || row.pending) throw new Error("请先完成或取消迁移")
        if ((await this.owners()).length) throw new Error("索引仍被其他窗口或工作树使用，请关闭后重试")
        const paused = {
          ...row,
          empty: true,
          pendingDeletion: true,
          phase: "paused" as const,
          revision: row.revision + 1,
        }
        const initial = await availableSpace(path.dirname(row.root))
        const remove = async () => {
          await this.write(paused)
          try {
            const released = await removeIndex(row.root, this.workspace, undefined, row.compact)
            if (row.root !== this.legacy) await removeEmptyIndex(row.root)
            return released
          } catch (error) {
            const files = await inventory(row.root, this.workspace, undefined, row.compact).catch(() => undefined)
            await this.write({
              ...paused,
              ...(files ? measurements(files) : {}),
              message: error instanceof Error ? error.message : String(error),
            })
            throw error
          }
        }
        const location = row.root === this.legacy ? await this.admissionLocation() : undefined
        const released = location
          ? await withStorageLock(location, async () => {
              if (await this.olderWorkers(location)) throw new Error("请先关闭仍在使用旧索引目录的旧版 ChipMate")
              return remove()
            })
          : await remove()
        const space = await availableSpace(path.dirname(row.root))
        await this.write({
          ...paused,
          code: 0,
          documents: 0,
          released,
          releasedFrom: row.root,
          crossVolume: undefined,
          availableChange: initial === undefined || space === undefined ? undefined : space - initial,
          pendingDeletion: undefined,
          message: undefined,
        })
        return
      }
      if (action === "enable" && row.phase !== "paused") throw new Error("索引当前没有暂停")
      if (row.pendingDeletion) throw new Error("请先完成之前的索引删除")
      if (row.phase === "release") {
        if (action === "retry") return
        throw new Error("请先完成旧索引释放")
      }
      const custom =
        action === "project" ? undefined : action === "location" && directory ? await canonical(directory) : row.custom
      const target = this.target(custom)
      if (action === "location" && (!directory || target.startsWith(this.legacy + path.sep))) {
        throw new Error("请选择独立的本地索引目录")
      }
      if (row.empty) {
        const compact = await this.prepare(target, custom, row.root === target && row.compact)
        await this.write({
          ...row,
          root: target,
          identity: target,
          compact,
          custom,
          phase: "ready",
          empty: undefined,
          message: undefined,
          revision: row.revision + 1,
        })
        return
      }
      await this.write({
        ...row,
        custom,
        phase: "legacy",
        message: undefined,
        revision: row.revision + 1,
      })
    })
  }

  async migrate(
    token: string,
    stop: AbortSignal,
    freeze: () => Promise<void>,
    activate: Acknowledge,
    retire: () => Promise<void>,
    resume: () => Promise<void>,
  ) {
    await this.lock(async () => {
      let row = await this.resolve()
      if (["paused", "cancelled", "ready", "blocked"].includes(row.phase)) return
      const others = (await this.owners()).some((owner) => owner.token !== token)
      const location = await this.admissionLocation()
      if (others || (row.root === this.legacy && location && (await this.olderWorkers(location)))) {
        if (row.phase !== "release")
          await this.write({ ...row, phase: "waiting", message: "索引仍被其他窗口或工作树使用，旧索引可继续查询" })
        return
      }
      if (row.phase === "release" && row.retired) {
        try {
          await this.finish(row)
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error)
          await this.write({ ...row, message: `新索引已启用，旧索引暂未释放：${message}` })
        }
        return
      }

      const target = this.target(row.custom)
      const transaction = row.transaction ?? randomUUID().slice(0, 8)
      const stage = `${target}.m${transaction}`
      const marker = `${this.key}:${transaction}`
      const controller = new AbortController()
      const signal = AbortSignal.any([stop, controller.signal])
      const before = row
      let frozen = false
      let committed = false
      let timer: ReturnType<typeof setInterval> | undefined
      try {
        if (row.root === target || row.empty) {
          const compact = await this.prepare(target, row.custom, row.root === target && row.compact)
          await this.write({ ...row, root: target, compact, phase: "ready", empty: undefined, message: undefined })
          return
        }
        if (target.startsWith(row.root + path.sep) || row.root.startsWith(target + path.sep))
          throw new Error("迁移源和目标索引目录不能相互包含")
        await privateDirectory(path.dirname(target))
        await ignoreGit(row.custom ?? this.workspace, path.dirname(target), path.join(this.catalog, "locks"))
        const initial = await inventory(row.root, this.workspace, signal, row.compact)
        const initialSpace = await availableSpace(path.dirname(row.root))
        await preflight(target, stage, this.workspace, initial)
        if (!row.pending && ((await stat(stage)) || (await stat(target))))
          throw new Error("目标索引目录已存在，请选择另一位置")
        if (row.pending && row.pending !== target) throw new Error("上一轮迁移目标已变化，请先重试原位置")
        if (row.pending === target) {
          await removeStage(stage, marker, true)
          await removeStage(target, marker)
        }
        row = {
          ...row,
          pending: target,
          transaction,
          phase: "copying",
          message: undefined,
          copied: 0,
          total: 0,
          revision: row.revision + 1,
        }
        await this.write(row)
        const watch = async () => {
          if ((await read<{ revision: number }>(this.cancel))?.revision === row.revision)
            controller.abort(new Error("用户取消了索引迁移"))
        }
        timer = setInterval(() => void watch().catch((error) => controller.abort(error)), 400)
        await privateDirectory(stage)
        await writeFile(path.join(stage, ".owner"), marker, { flag: "wx", mode: 0o600 })
        frozen = true
        await freeze()
        const files = await inventory(row.root, this.workspace, signal, row.compact)
        await preflight(target, stage, this.workspace, files)
        row = { ...row, total: files.reduce((total, file) => total + file.bytes, 0) }
        await this.write(row)
        await copyIndex(row.root, stage, files, signal, async (copied) => {
          row = { ...row, copied }
          await this.write(row)
        })
        row = { ...row, phase: "verifying" }
        await this.write(row)
        const original = await inventory(row.root, this.workspace, signal, row.compact)
        if (JSON.stringify(files) !== JSON.stringify(original)) throw new Error("旧索引在迁移期间发生变化")
        await verifyStorage(stage, stage, { snapshots: false, queryVectors: true, signal })
        signal.throwIfAborted()
        await renameDurable(stage, target)
        const fresh = await activate(target, true)
        if (fresh.state === "Error") throw new Error(fresh.message)
        await watch()
        signal.throwIfAborted()
        const crossVolume = (await lstat(target)).dev !== (await lstat(row.root)).dev
        await durable(this.originalFiles, files)
        row = {
          ...row,
          ...measurements(files),
          phase: "release",
          retired: row.root,
          retiredCompact: row.compact,
          compact: true,
          identity: row.identity ?? row.root,
          root: target,
          pending: undefined,
          crossVolume,
          initialSpace,
          used: Date.now(),
        }
        await this.write(row)
        committed = true
        await retire()
        await this.finish(row)
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        if (committed) {
          await this.write({ ...row, message: `新索引已启用，旧索引暂未释放：${message}` })
          return
        }
        if (frozen) await resume()
        const cleanup = await (async () => {
          if (row.pending !== target) return
          await removeStage(stage, marker, true)
          await removeStage(target, marker)
        })().then(
          () => undefined,
          (error: unknown) => (error instanceof Error ? error.message : String(error)),
        )
        await this.write({
          ...before,
          revision: row.revision,
          pending: cleanup ? target : undefined,
          transaction: cleanup ? transaction : undefined,
          phase: controller.signal.aborted ? "cancelled" : stop.aborted ? "legacy" : "blocked",
          message: cleanup ? `${message} · ${cleanup}` : message,
        })
      } finally {
        if (timer) clearInterval(timer)
      }
    }, stop)
  }

  private async finish(row: Record) {
    if (!row.retired) return
    const expected = await read<Awaited<ReturnType<typeof inventory>>>(this.originalFiles)
    if (!expected) throw new Error("缺少旧索引校验清单")
    const retired = row.retired
    const remove = async () => {
      await removeIndex(retired, this.workspace, expected, row.retiredCompact)
      if (retired !== this.legacy) await removeEmptyIndex(retired)
    }
    const location = retired === this.legacy ? await this.admissionLocation() : undefined
    if (location) {
      await withStorageLock(location, async () => {
        if (await this.olderWorkers(location)) throw new Error("请先关闭仍在使用旧索引目录的旧版 ChipMate")
        await remove()
      })
    } else await remove()
    const space = await availableSpace(path.dirname(retired))
    await this.write({
      ...row,
      phase: "ready",
      retired: undefined,
      retiredCompact: undefined,
      message: undefined,
      transaction: undefined,
      availableChange: row.initialSpace === undefined || space === undefined ? undefined : space - row.initialSpace,
      initialSpace: undefined,
      released: expected.reduce((sum, file) => sum + file.allocated, 0),
      releasedFrom: row.retired,
      revision: row.revision + 1,
    })
    await rm(this.originalFiles, { force: true })
  }
}

export function pausedStorageStatus(record: { phase: Phase; message?: string }) {
  return disabledIndexingStatus(
    record.phase === "paused" ? "项目索引已由用户暂停" : (record.message ?? "项目索引等待可用存储目录"),
  )
}
