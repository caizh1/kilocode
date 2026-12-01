import { randomUUID } from "node:crypto"
import { lstat, mkdir, open, readFile, realpath, rename, stat, unlink } from "node:fs/promises"
import path from "node:path"
import { Global } from "@opencode-ai/core/global"
import { ProviderStateError } from "@opencode-ai/core/chipmate/diagnostics/errors"
import { Flock } from "@opencode-ai/core/util/flock"
import { Effect } from "effect"
import { Filesystem } from "@/util/filesystem"

type FileChange = { file: string; content: string; mode?: number }
type Entry = { target: string; existed: boolean }
type Journal = { id: string; phase: "preparing" | "prepared"; entries: Entry[] }

const journalPath = () => path.join(Global.Path.data, ".provider-config-transaction.json")
const revisionPath = () => path.join(Global.Path.data, ".provider-config-revision")
export const providerAuthFile = () => path.join(Global.Path.data, "auth.json")
export const providerStateLock = () => `config:global:${path.resolve(Global.Path.config)}`
export const providerLockOptions = {
  checkLocalOwner: true,
  // 退出时先移走整个锁目录。进程在元数据落盘前退出时，陈旧阈值要早于重试截止。
  retireOnRelease: true,
  staleMs: 15_000,
  timeoutMs: 30_000,
} satisfies Flock.Options

function missing(error: unknown) {
  return !!error && typeof error === "object" && "code" in error && error.code === "ENOENT"
}

function tolerateMissing(error: unknown) {
  if (!missing(error)) throw error
}

const remove = (file: string) => unlink(file).catch(tolerateMissing)
const read = (file: string) => readFile(file, "utf8").catch(tolerateMissing)
const staging = (target: string, id: string, kind: "new" | "previous") =>
  path.join(path.dirname(target), `.chipmate-provider-${id}-${path.basename(target)}.${kind}`)

async function stage(file: string, content: string | Uint8Array, mode: number) {
  const handle = await open(file, "wx", 0o600)
  try {
    await handle.writeFile(content)
    await handle.chmod(mode)
    await handle.sync()
  } finally {
    await handle.close()
  }
}

async function syncDirectories(files: string[], allowMissing = false) {
  // Windows 不支持通过 Node 文件句柄同步目录，文件本身仍在改名前同步。
  if (process.platform === "win32") return
  for (const directory of new Set(files.map((file) => path.dirname(file)))) {
    const handle = await open(directory, "r").catch((error) => {
      if (!allowMissing) throw error
      return tolerateMissing(error)
    })
    if (!handle) continue
    try {
      await handle.sync()
    } finally {
      await handle.close()
    }
  }
}

async function move(from: string, to: string) {
  for (let attempt = 1; ; attempt++) {
    try {
      await rename(from, to)
      return
    } catch (error) {
      if (process.platform !== "win32" || attempt >= 8 || !error || typeof error !== "object" ||
        !("code" in error) || !["EBUSY", "EACCES", "EPERM"].includes(String(error.code))) throw error
      await Bun.sleep(50 * attempt)
    }
  }
}

function parseJournal(raw: string): Journal {
  const value = JSON.parse(raw) as Journal
  if (!/^[0-9a-f-]{36}$/.test(value.id) || !["preparing", "prepared"].includes(value.phase) ||
    !Array.isArray(value.entries) || value.entries.length > 8 ||
    value.entries.some((item) => !path.isAbsolute(item.target) || typeof item.existed !== "boolean")) {
    throw new Error("提供商保存恢复记录无效")
  }
  return value
}

async function clean(journal: Journal) {
  const files = journal.entries.flatMap(({ target }) => [
    staging(target, journal.id, "new"), staging(target, journal.id, "previous"),
  ])
  files.push(staging(revisionPath(), journal.id, "new"))
  for (const file of files) await remove(file)
  await syncDirectories(files, true)
  await remove(journalPath())
  await syncDirectories([journalPath()])
}

/** 调用者持有全局配置写锁。恢复过程可在任意一步中断并重入。 */
export async function recoverProviderConfig() {
  const raw = await read(journalPath())
  if (!raw) return
  const journal = parseJournal(raw)
  const committed = (await read(revisionPath())) === journal.id
  if (journal.phase === "prepared" && !committed) {
    for (const { target, existed } of journal.entries) {
      if (existed) {
        const backup = staging(target, journal.id, "previous")
        await move(backup, target).catch(async (error) => {
          if (!missing(error)) throw error
          // 之前的恢复已经消费了同目录副本。
          await stat(target)
        })
      } else {
        await remove(target)
      }
    }
    await syncDirectories(journal.entries.map(({ target }) => target))
    // 已开始的读取可能见过临时地址。回滚数据持久化后也要改变版本，令跨越回滚的读取重来。
    const revision = revisionPath()
    await move(staging(revision, journal.id, "new"), revision).catch(async (error) => {
      if (!missing(error)) throw error
      // 兼容旧版本已完成回滚、移除暂存版本号后中断清理的记录。
      await Filesystem.write(revision, journal.id, 0o600, true)
    })
    await syncDirectories([revision])
  }
  await clean(journal)
}

export async function withProviderConfigState<T>(work: () => Promise<T>, signal?: AbortSignal) {
  return Flock.withLock(providerStateLock(), async () => {
    await recoverProviderConfig()
    return work()
  }, { ...providerLockOptions, signal })
}

export function providerLockError(error: unknown) {
  return error instanceof Flock.TimeoutError ? new ProviderStateError("PROVIDER_CONFIG_LOCK_TIMEOUT") : error
}

export async function providerConfigRevision(signal?: AbortSignal) {
  if (!(await read(journalPath()))) return (await read(revisionPath())) ?? ""
  try {
    return await withProviderConfigState(async () => (await read(revisionPath())) ?? "", signal)
  } catch (error) {
    throw providerLockError(error)
  }
}

/** 在读取期间若提交了新版本，丢弃这次组合出来的快照。 */
export function readConsistentProviderState<A, E, R>(work: Effect.Effect<A, E, R>) {
  return Effect.gen(function* () {
    for (;;) {
      const revision = yield* Effect.promise(providerConfigRevision)
      const result = yield* Effect.exit(work)
      if (revision === (yield* Effect.promise(providerConfigRevision))) return yield* result
    }
  })
}

async function prepareFiles(changes: FileChange[]) {
  const entries = new Map<string, Entry & { content: string; mode: number }>()
  for (const { file, content, mode } of changes) {
    const entry = await lstat(file).catch(tolerateMissing)
    const target = entry?.isSymbolicLink() ? await realpath(file) : path.resolve(file)
    const details = entry?.isSymbolicLink() ? await stat(target) : entry
    if (details && !details.isFile()) throw new Error("提供商保存目标不是普通文件")
    if (entries.has(target)) throw new Error("提供商保存目标重复")
    entries.set(target, { target, existed: !!details, content, mode: mode ?? ((details?.mode ?? 0o600) & 0o777) })
  }
  return [...entries.values()]
}

/** 发布新版本前同步每个分片和旧副本，修订号改名是唯一提交点。 */
export async function commitProviderConfig(changes: FileChange[], afterReplace?: (count: number) => Promise<void>) {
  if (!changes.length) return
  await recoverProviderConfig()
  const files = await prepareFiles(changes)
  const id = randomUUID()
  const journal: Journal = {
    id, phase: "preparing", entries: files.map(({ target, existed }) => ({ target, existed })),
  }
  const revision = revisionPath()
  const revisionStage = staging(revision, id, "new")
  await mkdir(path.dirname(revision), { recursive: true })
  await Filesystem.write(journalPath(), JSON.stringify(journal), 0o600, true)
  await syncDirectories([journalPath()])
  try {
    for (const { target, content, mode, existed } of files) {
      await mkdir(path.dirname(target), { recursive: true })
      if (existed) {
        await stage(staging(target, id, "previous"), await readFile(target), mode)
      }
      await stage(staging(target, id, "new"), content, mode)
    }
    await stage(revisionStage, id, 0o600)
    await syncDirectories([...files.map(({ target }) => target), revision])
    journal.phase = "prepared"
    await Filesystem.write(journalPath(), JSON.stringify(journal), 0o600, true)
    await syncDirectories([journalPath()])
    for (const [index, { target }] of files.entries()) {
      await move(staging(target, id, "new"), target)
      await afterReplace?.(index + 1)
    }
    await syncDirectories(files.map(({ target }) => target))
    await move(revisionStage, revision)
  } catch (error) {
    await recoverProviderConfig()
    throw error
  }
  // 提交完成。清理失败留下恢复记录供下一位读写者处理。
  try {
    await syncDirectories([revision])
    await clean(journal)
  } catch {
    console.warn("提供商保存已经提交，恢复记录留待下次清理")
  }
}
