import { createHash, randomUUID } from "node:crypto"
import { mkdir, readFile, rename, writeFile, rm } from "node:fs/promises"
import { isAbsolute, join } from "node:path"
import { tmpdir } from "node:os"

/** 只保存摘要与到期时间，防止跨扩展宿主的 SecretStorage 缓存重放旧令牌。 */
export type RefreshCheckpoint = {
  access: string
  refresh: string
  expiresAt: number
  pending?: boolean
  pendingUntil?: number
  operationId?: string
}

export function fingerprint(value: string) {
  return createHash("sha256").update(value).digest("hex")
}

function file(scope: string, origin: string) {
  const root = isAbsolute(scope) ? scope : tmpdir()
  return join(root, "ldap-renewal", fingerprint(scope + "\0" + origin), "checkpoint.json")
}

export async function readCheckpoint(scope: string, origin: string): Promise<RefreshCheckpoint | undefined> {
  const text = await readFile(file(scope, origin), "utf8").catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined
    throw error
  })
  if (!text) return undefined
  const value = JSON.parse(text) as RefreshCheckpoint
  if (!/^[a-f0-9]{64}$/.test(value.access) || !/^[a-f0-9]{64}$/.test(value.refresh) || !Number.isFinite(value.expiresAt))
    throw new Error("LDAP 续期摘要无效，请重新登录")
  return value
}

export async function writeCheckpoint(scope: string, origin: string, value: RefreshCheckpoint) {
  const target = file(scope, origin)
  const directory = target.slice(0, -"checkpoint.json".length)
  await mkdir(directory, { recursive: true, mode: 0o700 })
  const temporary = target + "." + randomUUID() + ".tmp"
  try {
    await writeFile(temporary, JSON.stringify(value), { mode: 0o600 })
    await rename(temporary, target)
  } finally {
    await rm(temporary, { force: true })
  }
}
