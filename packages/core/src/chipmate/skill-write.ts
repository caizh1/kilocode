import { createHash, randomUUID } from "node:crypto"
import { lstat, mkdir, open, readFile, readdir, realpath, rename, rm, writeFile } from "node:fs/promises"
import path from "node:path"
import { Flock } from "../util/flock"
import { isSkillId } from "./skill-identity"
import { lockWindowsSkill, WindowsSkillRecoveryError, windowsLegacyLockOwner, windowsSkillTransactions } from "./windows-skill-lock"

export { windowsSkillTransactions } from "./windows-skill-lock"
const journal = ".chipmate-skill-writes"
const sha = /^[a-f0-9]{64}$/
const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/

type RegistryProof = { before: string | null; after: string }

export type SkillWriteRecord = {
  version: 1
  token: string
  state: "pending" | "done" | "blocked" | "verifying"
  change?: Change
  owner?: string
  outcome?: { status: "committed" | "restored"; digest: string | null }
  registry?: RegistryProof
}
type Record = SkillWriteRecord
type Change = { before: string | null; after: string | null; backup: string }
type Cleanup = Record & { cleanup?: { backup?: string[]; discard?: string[] } }
type Move = (source: string, target: string) => Promise<void>

export function missing(error: unknown) {
  return (error as NodeJS.ErrnoException).code === "ENOENT"
}

async function info(file: string) {
  return lstat(file).catch((error: unknown) => {
    if (!missing(error)) throw error
  })
}

async function regularDirectory(dir: string) {
  const stat = await info(dir)
  if (stat && !stat.isDirectory()) throw new Error("Skill 写入路径必须是普通目录")
  return Boolean(stat)
}

function location(base: string, id: string) {
  if (!isSkillId(id)) throw new Error("无效的 Skill ID")
  return path.join(base, journal, id + ".json")
}

function validDigest(value: unknown) {
  return value === null || (typeof value === "string" && sha.test(value))
}

async function read(base: string, id: string): Promise<Record | undefined> {
  const file = location(base, id)
  if (!(await regularDirectory(path.dirname(file)))) return
  const stat = await info(file)
  if (!stat) return
  if (!stat.isFile() || stat.size > 8192) throw new Error("Skill 写入记录无效")
  const value = JSON.parse(await readFile(file, "utf8")) as Record
  if (
    value?.version !== 1 ||
    !uuid.test(value.token) ||
    !["pending", "done", "blocked", "verifying"].includes(value.state) ||
    (value.owner !== undefined && typeof value.owner !== "string") ||
    (value.outcome &&
      (!["committed", "restored"].includes(value.outcome.status) || !validDigest(value.outcome.digest))) ||
    (value.registry && (!validDigest(value.registry.before) || !sha.test(value.registry.after))) ||
    (value.change &&
      (!validDigest(value.change.before) ||
        !validDigest(value.change.after) ||
        value.change.backup !== ".backup-" + id + "-" + value.token))
  )
    throw new Error("Skill 写入记录无效")
  return value
}

async function save(base: string, id: string, value: Record) {
  await atomicRecord(location(base, id), value)
}

async function atomicRecord(file: string, value: Record) {
  const temp = path.join(path.dirname(file), "." + randomUUID() + ".tmp")
  const handle = await open(temp, "wx", 0o666)
  try {
    try {
      await handle.writeFile(JSON.stringify(value))
      await handle.sync()
    } finally {
      await handle.close()
    }
    await rename(temp, file)
  } catch (error) {
    await rm(temp, { force: true }).catch((cause: unknown) => console.warn("无法清理 Skill 事务临时文件", cause))
    throw error
  }
}

async function lock(
  base: string,
  id: string,
  timeoutMs?: number,
  windows = process.platform === "win32",
  beforeWindowsLock?: () => Promise<void>,
): Promise<Flock.Lease> {
  await mkdir(base, { recursive: true })
  const root = await realpath(base)
  const dir = path.join(root, journal)
  await mkdir(dir, { recursive: true })
  await regularDirectory(dir)
  const locks = path.join(dir, "locks")
  await mkdir(locks, { recursive: true })
  await regularDirectory(locks)
  const lease = await Flock.acquire(id, {
    dir: locks,
    checkLocalOwner: true,
    retireOnRelease: true,
    timeoutMs,
    baseDelayMs: 25,
    maxDelayMs: 100,
  })
  if (!windows) return lease
  try {
    await beforeWindowsLock?.()
    const unlock = await lockWindowsSkill(base, id, timeoutMs)
    const release = async () => {
      try {
        await unlock()
      } finally {
        await lease.release()
      }
    }
    return { release, [Symbol.asyncDispose]: release }
  } catch (error) {
    await release(lease)
    throw error
  }
}

export async function skillDirectoryEntries(base: string) {
  return readdir(base, { withFileTypes: true }).catch((error: unknown) => {
    if (missing(error)) return []
    throw error
  })
}

export async function skillDirectorySnapshot(dir: string, entries?: string[]): Promise<string | null> {
  if (!(await regularDirectory(dir))) return null
  const hash = createHash("sha256")
  async function visit(folder: string) {
    for (const entry of (await readdir(folder, { withFileTypes: true })).sort((a, b) =>
      a.name.localeCompare(b.name, "en"),
    )) {
      const file = path.join(folder, entry.name)
      const stat = await lstat(file)
      const relative = path.relative(dir, file).split(path.sep).join("/")
      if (stat.isDirectory()) {
        const label = JSON.stringify([relative, "目录"])
        hash.update(label)
        entries?.push(createHash("sha256").update(label).digest("hex"))
        await visit(file)
        continue
      }
      if (!stat.isFile()) throw new Error("Skill 目录含有不支持的文件")
      const bytes = await readFile(file)
      const label = JSON.stringify([relative, stat.mode & 0o777, bytes.length])
      hash.update(label)
      hash.update(bytes)
      entries?.push(createHash("sha256").update(label).update(bytes).digest("hex"))
    }
  }
  await visit(dir)
  return hash.digest("hex")
}

async function cleanup(file: string) {
  await rm(file, { recursive: true, force: true, maxRetries: 2 }).catch((error: unknown) => {
    console.warn("无法清理已完成的 Skill 备份", error)
  })
}

async function rollback(base: string, id: string, root: string, entry: Record, move: Move) {
  const change = entry.change
  if (!change) throw new Error("Skill 事务需要由原写入方恢复")
  const target = path.join(base, id)
  const backup = path.join(base, change.backup)
  const actual = await skillDirectorySnapshot(target)
  if (actual !== change.before) {
    if (actual !== null && actual !== change.after) throw new Error("Skill 已被修改，保留现有文件")
    if (change.before !== null && (await skillDirectorySnapshot(backup)) !== change.before)
      throw new Error("Skill 备份校验失败")
    if (actual !== null) await move(target, path.join(base, ".discard-" + entry.token))
    if (change.before !== null) await move(backup, target)
  }
  if ((await skillDirectorySnapshot(target)) !== change.before) throw new Error("Skill 回滚结果校验失败")
  await complete(base, id, root, entry, "restored", change.before)
}

async function receipt(base: string, root: string, token: string) {
  const key = createHash("sha256")
    .update(await realpath(base))
    .digest("hex")
  return path.join(root, ".skill-recovery", key, token + ".json")
}

async function approved(base: string, root: string, entry: Record) {
  const file = await receipt(base, root, entry.token)
  const stat = await info(file)
  return stat?.isFile() && stat.size < 8192 && (await readFile(file, "utf8")) === JSON.stringify(entry)
}

async function complete(
  base: string,
  id: string,
  root: string,
  entry: Record,
  status: "committed" | "restored",
  digest: string | null,
) {
  const done = { ...entry, state: "done", outcome: { status, digest } } as const
  // 保留独立于当前事务的清理记录，后续写入不会覆盖它。
  if (entry.change) {
    const queue = await cleanupQueue(base, root, id)
    await mkdir(queue, { recursive: true, mode: 0o700 })
    await atomicRecord(path.join(queue, entry.token + ".json"), done)
  }
  await save(base, id, done)
}

async function cleanupQueue(base: string, root: string, id: string) {
  return path.join(path.dirname(await receipt(base, root, "unused")), id)
}

async function cleanCompleted(base: string, root: string, id: string, current: Record) {
  const queue = await cleanupQueue(base, root, id)
  for (const file of await skillDirectoryEntries(queue)) {
    const token = file.name.slice(0, -5)
    if (!file.isFile() || file.name !== token + ".json" || !uuid.test(token)) continue
    if (current.token === token && current.state !== "done") continue
    const job = path.join(queue, file.name)
    const done = JSON.parse(await readFile(job, "utf8")) as Cleanup
    const change = done.change
    if (done.token !== token || !change || change.backup !== ".backup-" + id + "-" + token) continue
    for (const [kind, name, digest] of [
      ["backup", change.backup, change.before],
      ["discard", ".discard-" + token, change.after],
    ] as const) {
      const target = path.join(base, name)
      if (!digest) continue
      const remaining: string[] = []
      const actual = await skillDirectorySnapshot(target, remaining)
      if (actual === null) continue
      const proof = done.cleanup?.[kind]
      if (!proof) {
        if (actual !== digest) continue
        // 首次删除前记住完整树。以后只清理仍与原记录匹配的子集。
        done.cleanup = { ...done.cleanup, [kind]: remaining }
        await atomicRecord(job, done)
      } else {
        const known = new Set(proof)
        if (!remaining.every((entry) => known.has(entry))) continue
      }
      await cleanup(target)
    }
    if ((await info(path.join(base, change.backup))) || (await info(path.join(base, ".discard-" + token)))) continue
    await cleanup(await receipt(base, root, token))
    await cleanup(job)
  }
}

async function recoverLocked(
  base: string,
  id: string,
  root: string,
  current: Record,
  registry?: () => Promise<string | null>,
): Promise<"done" | "recovery" | "host"> {
  if (current.state === "done") return "done"
  const pending = { ...current, state: "pending" } as const
  if (!(await approved(base, root, pending))) return "recovery"
  if (!current.change) return current.owner ? "host" : "recovery"
  if (current.registry) {
    if (!registry) return "host"
    const installed = await skillDirectorySnapshot(path.join(base, id))
    const recorded = await registry()
    if (recorded === current.registry.after && installed === current.change.after) {
      await complete(base, id, root, pending, "committed", installed)
      return "done"
    }
    if (recorded !== current.registry.before) return "recovery"
  } else if (current.state !== "pending") {
    return "recovery"
  }
  await rollback(base, id, root, pending, rename)
  return "done"
}

export async function recoverSkillWrite(
  base: string,
  id: string,
  root: string,
  registry?: () => Promise<string | null>,
): Promise<"done" | "updating" | "recovery" | "host"> {
  if (!(await read(base, id))) {
    if (process.platform !== "win32") return "recovery"
    const legacy = path.join(path.dirname(base), windowsSkillTransactions)
    const file = path.join(legacy, ".locks", id + ".lock")
    const entry = await info(file)
    if (entry?.isDirectory()) return "updating"
    if (entry?.isFile() && entry.size <= 4096 && (await windowsLegacyLockOwner(file)) === "active") return "updating"
    return "recovery"
  }
  const lease = await lock(base, id, 0).catch((error: unknown) => {
    if (error instanceof WindowsSkillRecoveryError) return "recovery" as const
    if (!(error instanceof Flock.TimeoutError)) throw error
  })
  if (lease === "recovery") return lease
  if (!lease) return "updating"
  try {
    const current = await read(base, id)
    if (!current) return "recovery"
    const result = await recoverLocked(base, id, root, current, registry)
    if (result === "done") await cleanCompleted(base, root, id, (await read(base, id))!).catch(reportCleanup)
    return result
  } catch (error) {
    console.warn("无法恢复 Skill 事务", { id, error })
    return "recovery"
  } finally {
    await release(lease)
  }
}

function reportCleanup(error: unknown) {
  console.warn("无法清理已完成的 Skill 事务", error)
}

export async function recordedSkills(base: string) {
  const records = await skillDirectoryEntries(path.join(base, journal))
  return records.flatMap((file) => {
    const id = file.name.slice(0, -5)
    return file.isFile() && file.name.endsWith(".json") && isSkillId(id) ? [id] : []
  })
}

export async function recoverSkillWrites(
  base: string,
  root: string,
  registry?: (id: string) => Promise<string | null>,
) {
  for (const id of await recordedSkills(base)) {
    await recoverSkillWrite(base, id, root, registry && (() => registry(id))).catch((error: unknown) =>
      console.warn("无法读取 Skill 恢复记录", { id, error }),
    )
  }
}

async function release(lease: Flock.Lease) {
  await lease.release().catch((error: unknown) => {
    console.warn("无法移出已释放的 Skill 写锁，等待重试", error)
    const retry = () => {
      const timer = setTimeout(() => {
        void lease.release().catch((cause: unknown) => {
          if (["EACCES", "EPERM", "EBUSY"].includes((cause as NodeJS.ErrnoException).code ?? "")) retry()
          else console.warn("无法重试释放 Skill 写锁", cause)
        })
      }, 250)
      timer.unref()
    }
    retry()
  })
}

export async function skillWriteVersion(base: string, id: string) {
  const current = await read(base, id)
  if (current && current.state !== "done") {
    return { token: current.token, pending: true, owner: current.owner, blocked: current.state === "blocked" }
  }
  // 兼容已有的 Windows 写入记录。按名称访问，避免枚举相邻的事务目录。
  const legacy = path.join(path.dirname(base), windowsSkillTransactions, id, "record.json")
  const stat = await info(legacy).catch((error: unknown) => {
    if (process.platform === "win32") throw error
    // POSIX 写入独立使用上面的记录。历史 Windows 目录无权遍历时与本次写入无关。
    if (!["EACCES", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error
  })
  return {
    token: current?.token,
    digest: current?.outcome?.digest,
    pending: Boolean(stat),
    legacy: Boolean(stat),
    owner: stat ? "windows-copy" : undefined,
    blocked: false,
  }
}

export type SkillWriteVersion = { token?: string; digest: string | null }

export const skillVersionConflict = "Skill 版本已变化，请刷新后重试"

export async function skillWriteSnapshot(base: string, id: string): Promise<SkillWriteVersion> {
  const before = await skillWriteVersion(base, id)
  if (before.pending) throw new Error(skillVersionConflict)
  const digest = await skillDirectorySnapshot(path.join(base, id))
  const after = await skillWriteVersion(base, id)
  if (after.pending || before.token !== after.token) throw new Error(skillVersionConflict)
  return { token: after.token, digest }
}

export async function checkSkillWriteSnapshot(base: string, id: string, expected: SkillWriteVersion) {
  const current = await skillWriteSnapshot(base, id)
  if (current.token !== expected.token || current.digest !== expected.digest) throw new Error(skillVersionConflict)
}

export async function withSkillWriteSnapshot<T>(
  base: string,
  id: string,
  expected: SkillWriteVersion,
  run: () => Promise<T>,
): Promise<T> {
  const lease = await lock(base, id)
  try {
    await checkSkillWriteSnapshot(base, id, expected)
    return await run()
  } finally {
    await release(lease)
  }
}

export async function replaceSkillDirectory(input: {
  base: string
  id: string
  stage?: string
  recovery: string
  move?: Move
  check?: () => Promise<void>
  verify?: () => Promise<void>
  registry?: RegistryProof & { read: () => Promise<string | null> }
}) {
  const { base, id, stage, move = rename } = input
  const lease = await lock(base, id)
  try {
    if ((await skillWriteVersion(base, id)).legacy) throw new Error("该 Skill 有待恢复的 Windows 事务")
    const previous = await read(base, id)
    if (previous) {
      if ((await recoverLocked(base, id, input.recovery, previous, input.registry?.read)) !== "done") {
        throw new Error("该 Skill 有待恢复的事务")
      }
      await cleanCompleted(base, input.recovery, id, (await read(base, id))!).catch(reportCleanup)
    }
    await input.check?.()
    const token = randomUUID()
    const target = path.join(base, id)
    const backup = ".backup-" + id + "-" + token
    const before = await skillDirectorySnapshot(target)
    const after = stage ? await skillDirectorySnapshot(stage) : null
    if (stage && after === null) throw new Error("Skill 暂存目录缺失")
    if (input.registry && (await input.registry.read()) !== input.registry.before) throw new Error(skillVersionConflict)
    const entry: Record = {
      version: 1,
      token,
      state: "pending",
      change: { before, after, backup },
      ...(input.registry
        ? { owner: "local-import", registry: { before: input.registry.before, after: input.registry.after } }
        : {}),
    }
    const proof = await receipt(base, input.recovery, token)
    await mkdir(path.dirname(proof), { recursive: true, mode: 0o700 })
    await writeFile(proof, JSON.stringify(entry), { flag: "wx", mode: 0o600, flush: true })
    await save(base, id, entry)
    let verifying = false
    try {
      if (before !== null) await move(target, path.join(base, backup))
      if (stage) await move(stage, target)
      if ((await skillDirectorySnapshot(target)) !== after) throw new Error("Skill 写入结果校验失败")
      if (entry.registry) {
        await save(base, id, { ...entry, state: "verifying" })
        verifying = true
      }
      await input.verify?.()
      await complete(base, id, input.recovery, entry, "committed", after)
    } catch (error) {
      if (verifying && entry.registry && (await input.registry!.read()) !== entry.registry.before) throw error
      await rollback(base, id, input.recovery, entry, move).catch((cause: unknown) => {
        throw new AggregateError([error, cause], `Skill 写入失败且待恢复: ${String(error)}; ${String(cause)}`)
      })
      await cleanCompleted(base, input.recovery, id, { ...entry, state: "done" }).catch(reportCleanup)
      throw error
    }
    await cleanCompleted(base, input.recovery, id, { ...entry, state: "done" }).catch(reportCleanup)
    return { token, digest: after }
  } finally {
    await release(lease)
  }
}

type ExternalRecovery = (
  previous: Record | undefined,
  finish: (status: "committed" | "restored", digest: string | null) => Promise<void>,
) => Promise<void>

async function recoverExternal(base: string, id: string, owner: string, root: string, recover: ExternalRecovery) {
  const previous = await read(base, id)
  const pending = previous && previous.state !== "done"
  if (
    pending &&
    (previous.change || previous.owner !== owner || !(await approved(base, root, { ...previous, state: "pending" })))
  ) {
    throw new Error("该 Skill 有待恢复的事务")
  }
  await recover(previous, async (status, digest) => {
    const entry = pending ? previous : ({ version: 1, token: randomUUID(), state: "pending", owner } as const)
    await complete(base, id, root, entry, status, digest)
    if (pending) await cleanup(await receipt(base, root, entry.token))
  })
}

export async function recoverExternalSkillWrite(
  base: string,
  id: string,
  owner: string,
  root: string,
  recover: ExternalRecovery,
  beforeWindowsLock?: () => Promise<void>,
) {
  const lease = await lock(base, id, 0, owner === "windows-copy" || process.platform === "win32", beforeWindowsLock).catch((error: unknown) => {
    if (!(error instanceof Flock.TimeoutError)) throw error
  })
  if (!lease) return
  try {
    await recoverExternal(base, id, owner, root, recover)
  } finally {
    await release(lease)
  }
}

// 原事务恢复器负责自己的文件及登记状态。共享记录负责串行写入与可见性。
export async function beginSkillWrite(
  base: string,
  id: string,
  owner: string,
  recovery: string,
  timeoutMs?: number,
  options?: { recover?: ExternalRecovery; check?: () => Promise<void> },
) {
  const lease = await lock(base, id, timeoutMs, owner === "windows-copy" || process.platform === "win32")
  try {
    if (options?.recover) await recoverExternal(base, id, owner, recovery, options.recover)
    else if ((await skillWriteVersion(base, id)).legacy) throw new Error("该 Skill 有待恢复的 Windows 事务")
    await options?.check?.()
    const previous = await read(base, id)
    const unfinished = previous && previous.state !== "done"
    const entry: Record = { version: 1, token: unfinished ? previous.token : randomUUID(), state: "pending", owner }
    const proof = await receipt(base, recovery, entry.token)
    if (unfinished) {
      if (previous.change || previous.owner !== owner || !(await approved(base, recovery, entry))) {
        throw new Error("该 Skill 有未完成的事务")
      }
    } else {
      await mkdir(path.dirname(proof), { recursive: true, mode: 0o700 })
      await writeFile(proof, JSON.stringify(entry), { flag: "wx", mode: 0o600, flush: true })
    }
    await save(base, id, entry)
    return {
      token: entry.token,
      complete: async (status: "committed" | "restored" = "committed") => {
        const digest = await skillDirectorySnapshot(path.join(base, id))
        await complete(base, id, recovery, entry, status, digest)
        await cleanup(proof)
        return { token: entry.token, digest }
      },
      needsRecovery: () => save(base, id, { ...entry, state: "blocked" }),
      async [Symbol.asyncDispose]() {
        await release(lease)
      },
    }
  } catch (error) {
    await release(lease)
    throw error
  }
}
