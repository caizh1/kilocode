import * as fs from "fs/promises"
import * as path from "path"
import { createHash, randomUUID } from "crypto"
import { validateSkillFiles, type SkillInputFile } from "@chipmate/skill-spec"
import { windowsLegacyLockOwner, windowsLegacyUpgradePhases, windowsSkillTakeoverPrefix } from "@opencode-ai/core/chipmate/windows-skill-lock"
import {
  beginSkillWrite,
  recoverExternalSkillWrite,
  recordedSkills,
  skillWriteVersion,
  skillDirectorySnapshot,
  windowsSkillTransactions,
  type SkillWriteRecord,
} from "@opencode-ai/core/chipmate/skill-write"

export type SkillInstallScope = "project" | "global"

export type SkillCopyPhase = "prepared" | "backup-ready" | "manifest-hidden" | "copying" | "committed"

export interface SkillCopyTransactionRecord {
  version: 1
  id: string
  scope: SkillInstallScope
  target: string
  staging: string
  backup: string
  sourceSha256: string
  snapshotSha256: string
  fileModes?: Record<string, number>
  backupSha256?: string
  targetRoot?: string | null
  guarded?: boolean
  operationId?: string
  previousExists: boolean
  phase: SkillCopyPhase
  createdAt: string
}

export interface SkillCopyCommitOptions {
  writeFile?: (file: string, data: Buffer, mode?: number) => Promise<void>
  onPhase?: (phase: SkillCopyPhase, record: SkillCopyTransactionRecord) => Promise<void>
  wait?: (milliseconds: number) => Promise<void>
  removeArtifact?: (dir: string) => Promise<void>
  recoverLegacy?: (base: string, id: string) => Promise<"restored" | "busy">
}

export interface SkillCopyCommitInput {
  base: string
  recovery: string
  id: string
  scope: SkillInstallScope
  sourceSha256: string
  snapshotSha256: string
  files: SkillInputFile[]
  allowUpdate: boolean
  check?: () => Promise<void>
}

const MANIFEST = "SKILL.md"
const COPY_TRANSACTIONS = ".chipmate-skill-copy"

export async function commitWindowsSkillByCopy(input: SkillCopyCommitInput, options: SkillCopyCommitOptions = {}) {
  const root = transactionRoot(input.base)
  await using change = await beginSkillWrite(input.base, input.id, "windows-copy", input.recovery, undefined, {
    recover: (previous, finish) => recoverOne(input.base, input.id, options, previous, finish),
    check: input.check,
  })
  try {
    const target = path.join(input.base, input.id)
    const previousRoot = await directoryIdentity(target)
    const previousExists = previousRoot !== undefined
    if (previousExists && !input.allowUpdate) throw new SkillAlreadyInstalledError()

    const home = path.join(root, input.id)
    const staging = path.join(home, `staging-${randomUUID()}`)
    const backup = path.join(home, `backup-${randomUUID()}`)
    const record: SkillCopyTransactionRecord = {
      version: 1,
      id: input.id,
      scope: input.scope,
      target,
      staging,
      backup,
      sourceSha256: input.sourceSha256,
      snapshotSha256: input.snapshotSha256,
      fileModes: Object.fromEntries(input.files.map((file) => [file.path, file.mode ?? portableMode(file.path)])),
      guarded: true,
      operationId: change.token,
      targetRoot: previousRoot ?? null,
      previousExists,
      phase: "prepared",
      createdAt: new Date().toISOString(),
    }

    await fs.mkdir(home, { recursive: true })
    try {
      await saveRecord(home, record)
      await fs.mkdir(staging)
      await writeFiles(staging, input.files, options)
      await verifySnapshot(staging, input.id, input.snapshotSha256, record.fileModes)
      await notify(record, options)

      if (previousExists) {
        const before = await directoryDigest(target)
        await copyDirectory(target, backup, options)
        const copied = await directoryDigest(backup)
        if (copied !== before) throw new Error("Skill backup verification failed")
        record.backupSha256 = before
      }
      await advance(home, record, "backup-ready", options)

      await advance(home, record, "manifest-hidden", options)
      if (!previousExists) {
        await fs.mkdir(target)
        record.targetRoot = (await directoryIdentity(target)) ?? null
        await saveRecord(home, record)
      }
      if (!(await sameTarget(record))) throw new Error("该 Skill 已在另一个窗口卸载")
      await fs.rm(path.join(target, MANIFEST), { force: true })
      await clearDirectory(target)
      await advance(home, record, "copying", options)
      if (!(await sameTarget(record))) throw new Error("该 Skill 已在另一个窗口卸载")
      await copySkillManifestLast(staging, target, options)
      await advance(home, record, "committed", options)
      await verifySnapshot(target, input.id, input.snapshotSha256, record.fileModes)
      const receipt = await change.complete()
      await retireTransaction(home)
        .then(() => cleanRetired(home, input.base, input.id, options))
        .catch(reportCleanup)
      return receipt
    } catch (error) {
      if (record.phase !== "prepared" && record.phase !== "backup-ready") {
        await rollback(record, options).catch(async (rollbackError) => {
          await change.needsRecovery()
          throw new AggregateError([error, rollbackError], "Skill install failed and rollback failed")
        })
      }
      await change.complete("restored")
      await retireTransaction(home)
        .then(() => cleanRetired(home, input.base, input.id, options))
        .catch(reportCleanup)
      throw error
    }
  } catch (error) {
    if (!(await exists(path.join(root, input.id)))) await change.complete("restored")
    throw error
  }
}

export async function recoverWindowsSkillTransactions(
  base: string,
  recovery: string,
  options: SkillCopyCommitOptions = {},
  id?: string,
): Promise<void> {
  const root = transactionRoot(base)
  if (id) {
    if (options.recoverLegacy && await shouldResumeLegacy(base, id)) {
      if ((await options.recoverLegacy(base, id)) === "busy") return
    }
    await recoverExternalSkillWrite(base, id, "windows-copy", recovery, (previous, finish) =>
      recoverOne(base, id, options, previous, finish),
    )
    return
  }
  const entries = (await Promise.all([root, legacyRoot(base)].map(transactionEntries))).flat()
  const ids = new Set(
    entries.filter((entry) => entry.isDirectory() && entry.name !== ".locks").map((entry) => entry.name),
  )
  const recorded = await recordedSkills(base).catch((error: unknown) => {
    console.warn("无法枚举 Skill 写入记录", error)
    return []
  })
  for (const id of recorded) {
    const version = await skillWriteVersion(base, id).catch((error: unknown) => {
      console.warn("无法核对 Windows Skill 事务", { id, error })
    })
    if (version?.pending && version.owner === "windows-copy") ids.add(id)
  }
  for (const id of ids) {
    await recoverWindowsSkillTransactions(base, recovery, options, id).catch((error: unknown) => {
      console.warn("无法恢复 Windows Skill 事务", { id, error })
    })
  }
}

export async function verifyInstalledSkillSnapshot(target: string, id: string, expected: string): Promise<void> {
  await verifySnapshot(target, id, expected)
}

export class SkillAlreadyInstalledError extends Error {
  constructor() {
    super("Skill already installed. Uninstall it before installing again.")
    this.name = "SkillAlreadyInstalledError"
  }
}

async function recoverOne(
  base: string,
  id: string,
  options: SkillCopyCommitOptions,
  previous: SkillWriteRecord | undefined,
  confirm: (status: "committed" | "restored", digest: string | null) => Promise<void>,
): Promise<void> {
  const current = path.join(transactionRoot(base), id)
  const legacy = path.join(legacyRoot(base), id)
  const active = await readRecoveryRecord(current, base, id)
  const home = active ? current : legacy
  const record = active ?? (await readRecoveryRecord(legacy, base, id))
  if (!record) {
    if (previous && previous.state !== "done") {
      await confirm("restored", await skillDirectorySnapshot(path.join(base, id)))
    }
    await cleanRetired(current, base, id, options)
    await cleanRetired(legacy, base, id, options)
    return
  }
  if (!active && await takeoverMarker(home)) {
    throw new Error("该 Skill 有待完成的旧版恢复")
  }
  if (alreadyFinished(record, previous)) {
    // 当前版本已经有终态。历史事务只能清理自己的文件。
    await retireTransaction(home)
    await cleanRetired(home, base, id, options)
    return
  }
  if (record.operationId && previous?.token !== record.operationId) {
    throw new Error("Windows Skill 事务与当前写入记录不匹配")
  }
  if (record.phase === "committed" && (await verifiedCopy(record))) {
    await finish("committed")
    return
  }
  if (record.phase === "prepared" || record.phase === "backup-ready") {
    await finish("restored")
    return
  }
  if (record.phase === "committed" && !record.operationId) {
    throw new Error("无法核实历史 Windows Skill 事务，保留现场")
  }
  if (!(await sameTarget(record))) {
    await finish("restored")
    return
  }
  if (record.guarded) await verifyRecoveryTarget(record)
  await rollback(record, options)
  await finish("restored")

  async function finish(status: "committed" | "restored") {
    await confirm(status, await skillDirectorySnapshot(record!.target))
    await retireTransaction(home)
    await cleanRetired(home, base, id, options)
  }
}

async function takeoverMarker(home: string) {
  const record = path.join(home, "record.json")
  const stat = await fs.lstat(record).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error
  })
  if (!stat?.isFile() || stat.size > 128 * 1024) return false
  const key = createHash("sha256").update(await fs.readFile(record)).digest("hex")
  return exists(path.join(home, windowsSkillTakeoverPrefix + key))
}

async function shouldResumeLegacy(base: string, id: string) {
  const root = legacyRoot(base)
  const home = path.join(root, id)
  const record = await readRecoveryRecord(home, base, id)
  if (!record?.previousExists || !windowsLegacyUpgradePhases.includes(record.phase)) return false
  if (await takeoverMarker(home)) return true
  const lock = path.join(root, ".locks", id + ".lock")
  const stat = await fs.lstat(lock).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error
  })
  return Boolean(stat?.isFile() && stat.size <= 4096 && (await windowsLegacyLockOwner(lock)) !== "active")
}

async function readRecoveryRecord(home: string, base: string, id: string, file = "record.json") {
  const root = await fs.lstat(path.dirname(home)).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error
  })
  if (!root) return
  if (!root.isDirectory()) throw new Error("Windows Skill 恢复根目录无效")
  const stat = await fs.lstat(home).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error
  })
  if (!stat) return
  if (!stat.isDirectory()) throw new Error("Windows Skill 事务目录无效")
  const record = await readRecord(path.join(home, file))
  if (!record) return
  if (record.id !== id || path.resolve(record.target) !== path.resolve(path.join(base, id))) {
    throw new Error(`Invalid Skill transaction record for ${id}`)
  }
  if (!transactionPath(home, record.staging, "staging-") || !transactionPath(home, record.backup, "backup-")) {
    throw new Error(`Invalid Skill transaction paths for ${id}`)
  }
  return record
}

function alreadyFinished(record: SkillCopyTransactionRecord, previous: SkillWriteRecord | undefined) {
  return (
    previous?.state === "done" &&
    (record.operationId ? previous.token === record.operationId : record.guarded && Boolean(previous.outcome))
  )
}

function verifiedCopy(record: SkillCopyTransactionRecord) {
  return verifySnapshot(record.target, record.id, record.snapshotSha256, record.fileModes ?? "portable").then(
    () => true,
    () => false,
  )
}

async function verifyRecoveryTarget(record: SkillCopyTransactionRecord) {
  if (record.previousExists && (await directoryDigest(record.backup)) !== record.backupSha256) {
    throw new Error("Skill 备份校验失败")
  }
  if (!(await exists(record.target))) return
  const staged = await collectFiles(record.staging)
  const previous = record.previousExists ? await collectFiles(record.backup) : []
  for (const file of await collectFiles(record.target)) {
    if (
      ![...staged, ...previous].some(
        (known) => known.path === file.path && Buffer.from(known.data).equals(Buffer.from(file.data)),
      )
    ) {
      throw new Error("Skill 内容在中断后已变更，保留现有文件")
    }
  }
}

async function rollback(record: SkillCopyTransactionRecord, options: SkillCopyCommitOptions): Promise<void> {
  if (!(await sameTarget(record))) return
  try {
    await restore(record, options)
  } catch (error) {
    if (await sameTarget(record)) throw error
  }
}

async function directoryIdentity(target: string) {
  const stat = await fs.lstat(target, { bigint: true }).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error
  })
  if (!stat) return undefined
  if (!stat.isDirectory()) throw new Error("Skill 安装目标不是普通目录")
  return `${stat.dev}:${stat.ino}:${stat.birthtimeNs}`
}

async function sameTarget(record: SkillCopyTransactionRecord) {
  if (record.targetRoot === undefined) return true
  if (record.targetRoot === null) return false
  const identity = await directoryIdentity(record.target)
  if (identity === undefined) return false
  if (identity !== record.targetRoot) throw new Error("Skill 目录已被替换，保留当前文件")
  return true
}

async function restore(record: SkillCopyTransactionRecord, options: SkillCopyCommitOptions): Promise<void> {
  if (record.targetRoot === undefined && record.previousExists) await fs.mkdir(record.target, { recursive: true })
  await fs.rm(path.join(record.target, MANIFEST), { force: true })
  await clearDirectory(record.target)
  if (!record.previousExists) {
    await fs.rm(record.target, { recursive: true, force: true })
    return
  }
  if (!(await exists(record.backup))) throw new Error("Skill rollback backup is missing")
  await copySkillManifestLast(record.backup, record.target, options)
  if (record.backupSha256 && (await directoryDigest(record.target)) !== record.backupSha256) {
    throw new Error("Skill rollback verification failed")
  }
}

async function copySkillManifestLast(source: string, target: string, options: SkillCopyCommitOptions): Promise<void> {
  const files = await collectFiles(source)
  const manifest = files.find((file) => file.path === MANIFEST)
  if (!manifest) throw new Error("Skill staging manifest is missing")
  await writeFiles(
    target,
    files.filter((file) => file.path !== MANIFEST),
    options,
  )
  await writeOne(target, manifest, options)
}

async function copyDirectory(source: string, target: string, options: SkillCopyCommitOptions): Promise<void> {
  await fs.mkdir(target, { recursive: true })
  await writeFiles(target, await collectFiles(source), options)
}

async function writeFiles(root: string, files: SkillInputFile[], options: SkillCopyCommitOptions): Promise<void> {
  for (const file of files.toSorted((first, second) => first.path.localeCompare(second.path))) {
    await writeOne(root, file, options)
  }
}

async function writeOne(root: string, file: SkillInputFile, options: SkillCopyCommitOptions): Promise<void> {
  const parts = file.path.split("/")
  const name = parts.pop()!
  let parent = root
  for (const part of parts) {
    parent = path.join(parent, part)
    await fs.mkdir(parent).catch(async (error: NodeJS.ErrnoException) => {
      if (error.code !== "EEXIST" || !(await directoryIdentity(parent))) throw error
    })
  }
  const target = path.join(parent, name)
  if (options.writeFile) {
    await options.writeFile(target, Buffer.from(file.data), file.mode)
    return
  }
  await fs.writeFile(target, file.data, { mode: file.mode ?? 0o644 })
}

async function collectFiles(root: string): Promise<SkillInputFile[]> {
  const files: SkillInputFile[] = []
  const visit = async (current: string, prefix: string): Promise<void> => {
    const entries = await fs.readdir(current, { withFileTypes: true })
    for (const entry of entries.toSorted((first, second) => first.name.localeCompare(second.name))) {
      const relative = prefix ? path.posix.join(prefix, entry.name) : entry.name
      const file = path.join(current, entry.name)
      const stat = await fs.lstat(file)
      if (stat.isSymbolicLink()) throw new Error(`Skill contains a symbolic link: ${relative}`)
      if (stat.isDirectory()) {
        await visit(file, relative)
        continue
      }
      if (!stat.isFile()) throw new Error(`Skill contains an unsupported entry: ${relative}`)
      files.push({ path: relative, data: await fs.readFile(file), mode: stat.mode & 0o777 })
    }
  }
  await visit(root, "")
  return files
}

async function verifySnapshot(
  root: string,
  id: string,
  expected: string,
  modes?: Readonly<Record<string, number>> | "portable",
): Promise<void> {
  const collected = await collectFiles(root)
  const files = modes
    ? collected.map((file) => ({
        ...file,
        mode: modes === "portable" ? portableMode(file.path) : (modes[file.path] ?? portableMode(file.path)),
      }))
    : collected
  const manifests = files.filter((file) => path.posix.basename(file.path).toLocaleLowerCase() === "skill.md")
  if (manifests.length !== 1 || manifests[0]?.path !== MANIFEST)
    throw new Error("Skill snapshot must contain one root SKILL.md")
  const snapshot = validateSkillFiles(id, files)
  if (!snapshot.valid || snapshot.spec.id !== id) throw new Error("Installed Skill snapshot failed identity validation")
  if (snapshot.snapshotSha256 !== expected) throw new Error("Installed Skill snapshot SHA-256 mismatch")
}

function portableMode(file: string): number {
  return file.startsWith("scripts/") ? 0o755 : 0o644
}

async function directoryDigest(root: string): Promise<string> {
  const hash = createHash("sha256")
  for (const file of await collectFiles(root)) {
    hash.update(file.path.normalize("NFC"))
    hash.update("\0")
    hash.update(file.data)
    hash.update("\0")
  }
  return hash.digest("hex")
}

async function clearDirectory(root: string): Promise<void> {
  const entries = await fs.readdir(root, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return []
    throw error
  })
  for (const entry of entries) await fs.rm(path.join(root, entry.name), { recursive: true, force: true })
}

async function advance(
  home: string,
  record: SkillCopyTransactionRecord,
  phase: SkillCopyPhase,
  options: SkillCopyCommitOptions,
): Promise<void> {
  record.phase = phase
  await saveRecord(home, record)
  await notify(record, options)
}

async function notify(record: SkillCopyTransactionRecord, options: SkillCopyCommitOptions): Promise<void> {
  await options.onPhase?.(record.phase, { ...record })
}

async function saveRecord(home: string, record: SkillCopyTransactionRecord): Promise<void> {
  const file = path.join(home, "record.json")
  const temporary = path.join(home, `record-${randomUUID()}.tmp`)
  await fs.writeFile(temporary, `${JSON.stringify(record, null, 2)}\n`, "utf8")
  await fs.rename(temporary, file)
}

async function readRecord(file: string): Promise<SkillCopyTransactionRecord | undefined> {
  const content = await fs.readFile(file, "utf8").catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined
    throw error
  })
  if (!content) return undefined
  const value = JSON.parse(content) as SkillCopyTransactionRecord
  if (value.version !== 1 || !value.id || !value.target || !value.staging || !value.backup) {
    throw new Error("Invalid Skill transaction record")
  }
  return value
}

function retireTransaction(home: string) {
  // 旧版只会恢复 record.json。结果持久化后，旧备份进入独立的清理队列。
  return fs.rename(path.join(home, "record.json"), path.join(home, `cleanup-${randomUUID()}.json`))
}

async function cleanRetired(home: string, base: string, id: string, options: SkillCopyCommitOptions) {
  const files = await fs.readdir(home).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return []
    throw error
  })
  const remove = options.removeArtifact ?? ((dir) => fs.rm(dir, { recursive: true, force: true }))
  for (const file of files.filter((name) => /^cleanup-[a-f0-9-]{36}\.json$/.test(name))) {
    await (async () => {
      const record = await readRecoveryRecord(home, base, id, file)
      if (!record) return
      await remove(record.staging)
      await remove(record.backup)
      await fs.rm(path.join(home, file), { force: true })
    })().catch(reportCleanup)
  }
  await fs.rmdir(home).catch((error: NodeJS.ErrnoException) => {
    if (!["ENOENT", "ENOTEMPTY", "EEXIST"].includes(error.code ?? "")) reportCleanup(error)
  })
}

function reportCleanup(error: unknown) {
  console.warn("无法清理已完成的 Windows Skill 事务", error)
}

function transactionRoot(base: string): string {
  return path.join(path.dirname(base), COPY_TRANSACTIONS)
}

function legacyRoot(base: string): string {
  return path.join(path.dirname(base), windowsSkillTransactions)
}

function transactionEntries(root: string) {
  return fs.readdir(root, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") console.warn("无法枚举 Windows Skill 事务目录", { root, error })
    return []
  })
}

function transactionPath(root: string, file: string, prefix: string): boolean {
  return (
    path.dirname(path.resolve(file)) === path.resolve(root) &&
    path.basename(file).startsWith(prefix) &&
    /^[a-f0-9-]{36}$/.test(path.basename(file).slice(prefix.length))
  )
}

async function exists(file: string): Promise<boolean> {
  try {
    await fs.access(file)
    return true
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false
    throw error
  }
}
