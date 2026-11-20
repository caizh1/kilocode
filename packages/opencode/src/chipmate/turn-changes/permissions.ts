import * as fs from "node:fs/promises"
import path from "node:path"
import { promisify } from "node:util"
import { gzip, gunzip } from "node:zlib"
import { atomic, hash } from "./files"

const pack = promisify(gzip)
const unpack = promisify(gunzip)

function location(dir: string, digest: string) {
  if (!/^[a-f0-9]{64}$/.test(digest)) throw new Error("权限基线标识无效")
  return path.join(dir, digest + ".json.gz")
}

async function directory(storage: string, create = false) {
  const dir = path.join(storage, "permissions")
  if (create) await fs.mkdir(dir, { recursive: true, mode: 0o700 })
  if (!(await fs.lstat(dir)).isDirectory()) throw new Error("权限基线路径不是普通目录")
  return dir
}

export async function save(storage: string, modes: Map<string, number>) {
  if (!modes.size) return undefined
  // 并行 lstat 的完成顺序不稳定，相同权限集必须始终引用同一份内容。
  const json = JSON.stringify(Object.fromEntries([...modes.keys()].sort().map((file) => [file, modes.get(file)!])))
  const digest = hash(json)
  const file = location(await directory(storage, true), digest)
  const bytes = await pack(json)
  const existing = await fs.readFile(file).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined
    throw error
  })
  // 用已知的原始权限修复损坏文件，确认新副本可用后才允许旧轮次切换引用。
  if (!existing?.equals(bytes)) await atomic(file, bytes)
  return digest
}

export async function read(storage: string, digest: string): Promise<Record<string, number>> {
  const json = await unpack(await fs.readFile(location(await directory(storage), digest)))
  if (hash(json) !== digest) throw new Error("权限基线校验失败，无法安全结算本轮修改")
  return JSON.parse(json.toString("utf8"))
}

export async function prune(storage: string, referenced: Set<string>) {
  const dir = path.join(storage, "permissions")
  const root = await fs.lstat(dir).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined
    throw error
  })
  if (!root?.isDirectory()) return
  for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
    const match = /^([a-f0-9]{64})\.json\.gz$/.exec(entry.name)
    if (entry.isFile() && match && !referenced.has(match[1])) await fs.unlink(path.join(dir, entry.name))
  }
}
