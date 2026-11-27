import * as fs from "node:fs/promises"
import * as path from "node:path"
import { compareVersions, parseVersion } from "./version"

export type UpdateIdentity = { publisher: string; name: string; version: string }
export type VerifiedCandidate = { version: string; pending?: string }

export function packageName(item: UpdateIdentity): string {
  return `${prefix(item)}${safe(item.version)}.vsix`
}

function safe(value: string): string {
  return value.replace(/[^A-Za-z0-9._-]/g, "_")
}

function prefix(item: UpdateIdentity): string {
  return `${safe(item.publisher)}.${safe(item.name)}-`
}

function exited(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0 || pid > 0x7fffffff) return false
  try {
    process.kill(pid, 0)
    return false
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ESRCH"
  }
}

function removable(name: string, active: UpdateIdentity, cutoff: number, candidate?: VerifiedCandidate) {
  const owner = prefix(active)
  if (!name.startsWith(owner)) return
  const suffix = name.slice(owner.length)
  const match = /^([A-Za-z0-9_.-]+)\.vsix(?:\.([1-9]\d*)\.([1-9]\d*)\.tmp)?$/.exec(suffix)
  if (!match || match[0] !== suffix) return
  // 文件名中的下划线对应写入包名时转义的 SemVer 构建元数据分隔符。
  const version = match[1].replace("_", "+")
  if (!parseVersion(version)) return
  if (match[2]) return Number(match[3]) <= cutoff && exited(Number(match[2])) ? "partial" : undefined
  if (candidate && version === candidate.pending) return
  if (version === active.version || compareVersions(version, active.version) < 0) return "package"
  if (candidate && compareVersions(version, active.version) > 0 && compareVersions(version, candidate.version) < 0)
    return "package"
}

export async function pruneUpdateCache(
  dir: string,
  active: UpdateIdentity,
  now: number,
  warn: (message: string) => void,
  candidate?: VerifiedCandidate,
) {
  if (!active.publisher || !active.name || !parseVersion(active.version)) return
  const root = await fs.lstat(dir)
  if (!root.isDirectory() || root.isSymbolicLink()) return
  const cutoff = now - 86400_000
  let files = 0
  let bytes = 0
  for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
    if (!entry.isFile()) continue
    const kind = removable(entry.name, active, cutoff, candidate)
    if (!kind) continue
    const file = path.join(dir, entry.name)
    try {
      const stat = await fs.lstat(file)
      if (!stat.isFile() || (kind === "partial" && stat.mtimeMs > cutoff)) continue
      await fs.unlink(file)
      files++
      bytes += stat.size
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT")
        warn(`更新缓存未清理，将于后续启动重试：${entry.name}（${String(error)}）`)
    }
  }
  return { files, bytes }
}
