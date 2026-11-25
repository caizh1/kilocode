import { randomUUID } from "node:crypto"
import * as fs from "node:fs/promises"
import path from "node:path"
import { Flock } from "@opencode-ai/core/util/flock"

const pending = new Map<string, Promise<unknown>>()
const versionFile = (directory: string) => path.join(directory, ".references")

async function locked<T>(directory: string, work: () => Promise<T>): Promise<T> {
  const before = pending.get(directory) ?? Promise.resolve()
  const next = before.catch(() => undefined).then(() =>
    Flock.withLock("draft-references", work, {
      dir: path.join(directory, ".locks"), signal: AbortSignal.timeout(3500),
      baseDelayMs: 10, maxDelayMs: 100, checkLocalOwner: true,
    }),
  )
  pending.set(directory, next)
  try {
    return await next
  } finally {
    if (pending.get(directory) === next) pending.delete(directory)
  }
}

// 在该目录添加引用之前先更新版本。持锁发布附件和引用，清理只使用同一版本的扫描。
export function withDraftStorage<T>(directory: string, work: () => Promise<T>): Promise<T> {
  return locked(directory, async () => {
    await writeDraftFile(versionFile(directory), randomUUID())
    return work()
  })
}

export const draftStorageVersion = (directory: string) => fs.readFile(versionFile(directory), "utf8")

export function withDraftCleanup(directory: string, version: string, remove: () => Promise<void>) {
  return locked(directory, async () => {
    if (await draftStorageVersion(directory) !== version) return false
    await remove()
    return true
  })
}

export async function writeDraftFile(file: string, data: string | Buffer, verify?: (saved: Buffer) => boolean) {
  const temporary = `${file}.${randomUUID()}.tmp`
  try {
    await fs.writeFile(temporary, data, { mode: 0o600, flush: true })
    if (verify && !verify(await fs.readFile(temporary))) throw new Error("草稿写入校验失败")
    await fs.rename(temporary, file)
  } finally {
    await fs.unlink(temporary).catch((error) => {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error
    })
  }
}
