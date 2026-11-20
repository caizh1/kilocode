import { createHash, randomUUID } from "node:crypto"
import { lstat, mkdir, readFile, opendir, realpath, rm, statfs } from "node:fs/promises"
import path from "node:path"
import { copyTree, durable, exists, hash, rebaseLinks, verifyTree, verifyInventory, walk, renameDurable } from "./files"
import { resolveStorageLocation, storageLocator, type StorageLocation } from "./location"

export type Phase =
  | "checking"
  | "waiting"
  | "quiescing"
  | "copying"
  | "verifying"
  | "ready"
  | "source-moved"
  | "committed"
  | "complete"
export type MigrationState = {
  schema: 1
  id: string
  transaction: string
  phase: Phase
  count: number
  bytes: number
  validation?: string
  restart?: boolean
  error?: { message: string; time: number }
}
type Envelope = { value: MigrationState; sha256: string }
export type MigrationOptions = {
  location: StorageLocation
  safe: () => Promise<void>
  preflight?: () => Promise<void>
  validate: (root: string) => Promise<string>
  prepareCandidate?: (root: string) => Promise<void>
  finalizeCandidate?: (root: string) => Promise<void>
  progress?: (phase: Phase, bytes: number, total: number) => void
  checkpoint?: (
    point: Phase | "candidate-renamed" | "source-renamed" | "locator-written" | "backup-renamed" | "receipt-written",
  ) => Promise<void>
}
export const LOCATOR = ".chipmate-storage.json"

function checksum(value: MigrationState) {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex")
}

export async function readState(location: StorageLocation): Promise<MigrationState | undefined> {
  const file = path.join(location.control, "migration.json")
  if (!(await exists(file))) return
  const envelope = JSON.parse(await readFile(file, "utf8")) as Envelope
  const value = envelope.value
  if (
    !value ||
    value.schema !== 1 ||
    value.id !== location.id ||
    envelope.sha256 !== checksum(value) ||
    !/^[a-f0-9-]{36}$/.test(value.transaction) ||
    ![
      "checking",
      "waiting",
      "quiescing",
      "copying",
      "verifying",
      "ready",
      "source-moved",
      "committed",
      "complete",
    ].includes(value.phase)
  ) {
    throw new Error("数据迁移记录损坏，已停止写入；请保留数据目录以便恢复")
  }
  return value
}

export async function recordMigrationError(location: StorageLocation, error: unknown) {
  const state = await readState(location)
  if (!state) return
  const value = { ...state, error: { message: error instanceof Error ? error.message : "迁移失败", time: Date.now() } }
  await durable(path.join(location.control, "migration.json"), { value, sha256: checksum(value) })
  return value
}

export async function checkComplete(location: StorageLocation) {
  if (!(await exists(location.directory)) || !(await exists(path.join(location.source, LOCATOR)))) {
    throw new Error("已迁移的数据目录或定位记录不可用，已停止初始化空数据库")
  }
  const pointer = await resolveStorageLocation(location.source)
  if (
    pointer.id !== location.id ||
    pointer.directory !== location.directory ||
    pointer.generation !== location.generation
  ) {
    throw new Error("数据定位记录不一致，已停止初始化空数据库")
  }
  const receipt = JSON.parse(await readFile(path.join(location.control, "receipt.json"), "utf8")) as {
    required?: string[]
  }
  if (!Array.isArray(receipt.required)) throw new Error("迁移收据缺少必要文件记录")
  for (const file of receipt.required) {
    if (!(await exists(path.join(location.directory, file))))
      throw new Error("已迁移的数据库文件缺失，已停止初始化空数据库")
  }
  await checkRetiredSource(location)
}

async function checkRetiredSource(location: StorageLocation) {
  if (!(await exists(location.source))) return
  for await (const entry of await opendir(location.source)) {
    if (entry.name !== LOCATOR && !entry.name.startsWith(`${LOCATOR}.`)) {
      throw new Error("原位置出现新的业务数据，已保留两处数据并停止自动切换")
    }
  }
}

export async function migrateStorage(options: MigrationOptions): Promise<StorageLocation> {
  const { location } = options
  await mkdir(location.control, { recursive: true, mode: 0o700 })
  if (await exists(location.source)) {
    const relative = path.relative(await realpath(location.source), await realpath(path.dirname(location.control)))
    if (!relative || (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))) {
      throw new Error("独立数据目录不能通过目录链接指向原数据目录内部")
    }
  }
  let state = (await readState(location)) ?? {
    schema: 1 as const,
    id: location.id,
    transaction: randomUUID(),
    phase: "checking" as Phase,
    count: 0,
    bytes: 0,
  }
  const root = path.dirname(location.control)
  const stage = path.join(root, "staging", state.transaction)
  const backup = path.join(root, "backups", state.transaction)
  const retired = path.join(path.dirname(location.source), `.chipmate-storage-${location.id}-${state.transaction}`)
  const manifest = path.join(location.control, `${state.transaction}.jsonl`)
  const candidateManifest = path.join(location.control, `${state.transaction}-candidate.jsonl`)
  const set = async (phase: Phase) => {
    state = { ...state, phase, error: undefined }
    await durable(path.join(location.control, "migration.json"), { value: state, sha256: checksum(state) })
    options.progress?.(phase, 0, state.bytes)
    await options.checkpoint?.(phase)
  }
  const locate = async () => {
    await mkdir(location.source, { recursive: true, mode: 0o700 })
    await durable(path.join(location.source, LOCATOR), storageLocator(location))
    await options.checkpoint?.("locator-written")
  }
  if (state.phase === "complete") {
    await checkComplete(location)
    return location
  }
  if (state.phase === "checking") await set("checking")
  try {
    await options.safe()
  } catch (error) {
    if (state.phase === "ready") {
      state = { ...state, restart: true }
      await set("ready")
    } else if (!["source-moved", "committed"].includes(state.phase)) await set("waiting")
    throw error
  }
  if (state.restart) {
    if (state.phase !== "ready") throw new Error("迁移重试记录不一致，已停止切换")
    const abandoned = path.join(root, "abandoned", state.transaction)
    await mkdir(abandoned, { recursive: true, mode: 0o700 })
    for (const [from, name] of [
      [location.directory, "candidate"],
      [stage, "staging"],
    ] as const) {
      if (!(await exists(from))) continue
      const saved = path.join(abandoned, name)
      if (await exists(saved)) throw new Error("未完成的候选目录出现冲突，已保留所有副本")
      await renameDurable(from, saved)
    }
    state = { schema: 1, id: location.id, transaction: randomUUID(), phase: "checking", count: 0, bytes: 0 }
    await set("checking")
    return migrateStorage(options)
  }
  if (state.phase === "committed" || state.phase === "source-moved") {
    if (!(await exists(location.directory))) throw new Error("切换中的目标数据目录不可用，请保留原始备份")
    if (state.phase === "source-moved" && !(await exists(retired)) && (await exists(location.source))) {
      await verifyInventory(location.source, manifest)
      await verifyInventory(location.directory, candidateManifest)
      await renameDurable(location.source, retired)
      await options.checkpoint?.("source-renamed")
    }
    if (!(await exists(retired)) && !(await exists(backup))) throw new Error("切换中的原始备份不可用，已停止迁移")
    await checkRetiredSource(location)
    await locate()
    await set("committed")
  } else {
    const prepare = async () => {
      if (["checking", "waiting"].includes(state.phase)) await set("quiescing")
      if (!(await exists(location.source))) await mkdir(location.source, { recursive: true, mode: 0o700 })
      if (!(await lstat(location.source)).isDirectory() || (await lstat(location.source)).isSymbolicLink()) {
        throw new Error("原始数据根目录必须为实际目录，请先检查自定义目录链接")
      }
      if (await exists(path.join(location.source, LOCATOR))) throw new Error("存在无法匹配的迁移定位记录，已停止迁移")
      await options.preflight?.()
      if (!(await exists(stage)) && (await exists(location.directory)) && state.phase !== "ready") {
        throw new Error("目标数据目录已经存在，已保留两处数据并停止覆盖")
      }
      let bytes = 0
      let allocated = 0
      let files = 0
      for await (const entry of walk(location.source)) {
        if (entry.kind === "file") bytes += entry.bytes
        allocated += Math.max(4096, Math.ceil(entry.bytes / 4096) * 4096)
        files++
        if (process.platform === "win32" && path.join(location.directory, entry.name).length > 240) {
          throw new Error(`迁移目标路径过长：${entry.name}`)
        }
      }
      state = { ...state, bytes }
      if (state.phase !== "ready" && (await exists(stage))) await rm(stage, { recursive: true })
      const space = await statfs(root)
      const sameVolume = (await lstat(location.source)).dev === (await lstat(root)).dev
      const copies = (state.phase === "ready" ? 0 : 1) + (sameVolume ? 0 : 1)
      const required = allocated * copies + Math.max(64 * 1024 * 1024, Math.ceil(allocated * 0.1))
      if (space.bavail * space.bsize < required)
        throw new Error(
          `磁盘空间不足，需要 ${required} 字节，可用 ${space.bavail * space.bsize} 字节，目标位置 ${root}`,
        )
      if (space.ffree > 0 && space.ffree < files) throw new Error("目标文件系统剩余文件节点不足")
      if (state.phase !== "ready") {
        await set("copying")
        let copied = 0
        try {
          await copyTree(location.source, stage, (size) => {
            copied += size
            options.progress?.("copying", copied, bytes)
          })
        } catch (error) {
          await rm(stage, { recursive: true, force: true })
          throw error
        }
        await set("verifying")
        const inventory = await verifyTree(location.source, stage, manifest)
        state = { ...state, ...inventory }
        const original = await options.validate(location.source)
        await options.prepareCandidate?.(stage)
        const candidate = await options.validate(stage)
        if (original !== candidate) throw new Error("迁移前后数据库或索引读取结果不一致")
        state.validation = original
        await options.finalizeCandidate?.(stage)
        await verifyTree(stage, stage, candidateManifest)
        await set("ready")
      }
      if (!(await exists(location.directory))) {
        await renameDurable(stage, location.directory)
        await options.checkpoint?.("candidate-renamed")
      }
      // ready 阶段可能在目录重命名后中断，提交前再次逐文件验证。
      await verifyInventory(location.source, manifest)
      await verifyInventory(location.directory, candidateManifest)
      await options.safe()
      // 先记录意图。重启时同时检查原始位置和隔离位置，避免重命名后丢失状态。
      await set("source-moved")
      await renameDurable(location.source, retired)
      await options.checkpoint?.("source-renamed")
      await locate()
      await set("committed")
    }
    try {
      await prepare()
    } catch (error) {
      if (state.phase === "ready") {
        state = { ...state, restart: true }
        await set("ready")
      }
      throw error
    }
  }
  await rebaseLinks(location.directory, location.source, location.directory, candidateManifest, state.transaction)
  await verifyInventory(location.directory, candidateManifest, { source: location.source, target: location.directory })
  if ((await options.validate(location.directory)) !== state.validation)
    throw new Error("切换后数据库或索引加载校验失败，原始备份已保留")
  await mkdir(path.dirname(backup), { recursive: true, mode: 0o700 })
  if (await exists(retired)) {
    if (!(await exists(backup))) {
      try {
        await renameDurable(retired, backup)
        await options.checkpoint?.("backup-renamed")
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EXDEV") throw error
      }
    }
    if (await exists(retired)) {
      await copyTree(retired, backup, undefined, true)
      await verifyTree(retired, backup)
      // 仅移除已完整复制并逐字节校验的跨盘隔离副本，最终原始备份永久保留。
      await rm(retired, { recursive: true })
    }
  }
  if (!(await exists(backup))) throw new Error("原始备份尚未完成")
  const required: string[] = []
  for await (const entry of walk(backup)) {
    if (entry.kind === "file" && /\.(db|sqlite|sqlite3)$/.test(entry.name)) required.push(entry.name)
  }
  await durable(path.join(location.control, "receipt.json"), {
    schema: 1,
    id: location.id,
    transaction: state.transaction,
    count: state.count,
    bytes: state.bytes,
    inventory: await hash(manifest),
    validation: state.validation,
    required,
  })
  await options.checkpoint?.("receipt-written")
  await set("complete")
  return location
}
