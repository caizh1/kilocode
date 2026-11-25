import { createHash } from "node:crypto"
import { createReadStream } from "node:fs"
import { chmod, copyFile, lstat, mkdir, open, opendir, readlink, symlink, utimes } from "node:fs/promises"
import path from "node:path"
import { createInterface } from "node:readline"
import { relocatedPath } from "./location"
import { copyDarwin, copyLinuxAttributes, renameWindows, windowsLinkDirectory } from "./native-copy"

export type Entry = {
  name: string
  kind: "directory" | "file" | "link"
  bytes: number
  mode: number
  modified: number
  hash?: string
  link?: string
  linkDirectory?: boolean
}

function linkKind(entry: Entry, target: string) {
  if (process.platform !== "win32") return undefined
  if (!entry.linkDirectory) return "file" as const
  return path.isAbsolute(target) ? ("junction" as const) : ("dir" as const)
}

function mappedLink(entry: Entry, source: string, target: string) {
  const link = entry.link!
  if (path.isAbsolute(link)) return relocatedPath(link, source, target)
  const original = path.resolve(source, path.dirname(entry.name), link)
  const current = relocatedPath(original, source, target)
  if (current !== original) return link
  return path.relative(path.join(target, path.dirname(entry.name)), original) || "."
}

export async function* walk(root: string, relative = ""): AsyncGenerator<Entry> {
  const directory = await opendir(path.join(root, relative))
  for await (const item of directory) {
    const name = path.join(relative, item.name)
    const file = path.join(root, name)
    const stat = await lstat(file)
    const common = { name, bytes: stat.size, mode: stat.mode & 0o7777, modified: stat.mtimeMs }
    if (stat.isSymbolicLink()) {
      const link = await readlink(file)
      const directory = process.platform === "win32" ? await windowsLinkDirectory(file) : undefined
      yield { ...common, kind: "link", link, linkDirectory: directory }
      continue
    }
    if (stat.isDirectory()) {
      yield { ...common, kind: "directory" }
      yield* walk(root, name)
      continue
    }
    if (!stat.isFile()) throw new Error(`无法等价迁移特殊文件：${name}`)
    if (stat.nlink > 1) throw new Error(`检测到硬链接，需保留链接语义后才能迁移：${name}`)
    yield { ...common, kind: "file" }
  }
}

export async function hash(file: string): Promise<string> {
  const digest = createHash("sha256")
  for await (const chunk of createReadStream(file)) digest.update(chunk)
  return digest.digest("hex")
}

export async function verifyInventory(root: string, inventory: string, links?: { source: string; target: string }) {
  let expected = 0
  for await (const line of createInterface({ input: createReadStream(inventory) })) {
    const entry = JSON.parse(line) as Entry
    const file = path.join(root, entry.name)
    const stat = await lstat(file)
    if (entry.kind === "directory" && (!stat.isDirectory() || stat.isSymbolicLink())) {
      throw new Error("冻结后的目录类型发生变化，已停止切换")
    }
    if (entry.kind === "file" && (!stat.isFile() || stat.size !== entry.bytes || (await hash(file)) !== entry.hash)) {
      throw new Error("冻结后的源文件发生变化，已停止切换")
    }
    const expectedLink = links && entry.kind === "link" ? mappedLink(entry, links.source, links.target) : entry.link
    if (entry.kind === "link" && (!stat.isSymbolicLink() || (await readlink(file)) !== expectedLink))
      throw new Error("冻结后的源链接发生变化")
    expected++
  }
  let actual = 0
  for await (const _ of walk(root)) actual++
  if (actual !== expected) throw new Error("冻结后的源目录发生变化")
}

export async function exists(file: string): Promise<boolean> {
  try {
    await lstat(file)
    return true
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false
    throw error
  }
}

export async function durable(file: string, value: unknown) {
  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 })
  const temporary = `${file}.${process.pid}.tmp`
  const handle = await open(temporary, "w", 0o600)
  try {
    await handle.writeFile(`${JSON.stringify(value)}\n`)
    await handle.sync()
  } finally {
    await handle.close()
  }
  await renameDurable(temporary, file)
  // Windows 不支持目录 fsync；其他平台必须保证目录项持久化。
  if (process.platform !== "win32") {
    const directory = await open(path.dirname(file), "r")
    try {
      await directory.sync()
    } finally {
      await directory.close()
    }
  }
}

export async function renameDurable(source: string, target: string) {
  if (process.platform === "win32" && process.versions.bun) return renameWindows(source, target)
  const { rename } = await import("node:fs/promises")
  await rename(source, target)
  if (process.platform === "win32") return
  for (const directory of new Set([path.dirname(source), path.dirname(target)])) {
    const handle = await open(directory, "r")
    try {
      await handle.sync()
    } finally {
      await handle.close()
    }
  }
}

export async function copyTree(
  source: string,
  target: string,
  report: (bytes: number) => void = () => {},
  resume = false,
) {
  await mkdir(target, { recursive: true, mode: 0o700 })
  const batch: Entry[] = []
  const flush = async () => {
    const settled = await Promise.allSettled(
      batch.map(async (entry) => {
        const from = path.join(source, entry.name)
        const to = path.join(target, entry.name)
        let retained = false
        // 跨盘备份中断后，已经完整写入的只读文件不能再次覆盖。
        // 未完成的副本只在调用者明确拥有的备份目录中移除，原始文件始终保留。
        if (resume && (await exists(to))) {
          const current = await lstat(to)
          if (!current.isFile() || current.nlink > 1) throw new Error(`备份文件类型冲突：${entry.name}`)
          retained = current.size === entry.bytes && (await hash(from)) === (await hash(to))
          if (!retained) {
            const { unlink } = await import("node:fs/promises")
            if (process.platform === "win32") await chmod(to, 0o600)
            await unlink(to)
          }
        }
        if (!retained) {
          if (process.platform === "darwin") await copyDarwin(from, to)
          else await copyFile(from, to)
        }
        if (retained && process.platform === "darwin") await copyDarwin(from, to, true)
        if (process.platform === "linux") await copyLinuxAttributes(from, to)
        const windows = process.platform === "win32"
        // Windows 刷盘需要可写句柄。只临时放开副本权限，源文件始终只读。
        const mode = windows ? entry.mode | 0o200 : entry.mode
        await chmod(to, mode)
        try {
          await utimes(to, entry.modified / 1000, entry.modified / 1000)
          const file = await open(to, windows ? "r+" : "r")
          try {
            await file.sync()
          } finally {
            await file.close()
          }
        } finally {
          if (mode !== entry.mode) await chmod(to, entry.mode)
        }
        report(entry.bytes)
      }),
    )
    batch.length = 0
    const failure = settled.find((result) => result.status === "rejected")
    if (failure?.status === "rejected") throw failure.reason
  }
  for await (const entry of walk(source)) {
    const to = path.join(target, entry.name)
    if (entry.kind === "directory") {
      await mkdir(to, { recursive: true, mode: 0o700 })
      continue
    }
    if (entry.kind === "link") {
      if (await exists(to)) {
        if (!(await lstat(to)).isSymbolicLink() || (await readlink(to)) !== entry.link)
          throw new Error(`目标链接冲突：${entry.name}`)
      } else await symlink(entry.link!, to, linkKind(entry, entry.link!))
      continue
    }
    batch.push(entry)
    if (batch.length === 4) await flush()
  }
  await flush()
  await copyDirectoryMetadata(source, target)
}

async function copyDirectoryMetadata(source: string, target: string) {
  for await (const item of await opendir(source)) {
    if (item.isDirectory()) await copyDirectoryMetadata(path.join(source, item.name), path.join(target, item.name))
  }
  const stat = await lstat(source)
  if (process.platform === "darwin") await copyDarwin(source, target, true)
  if (process.platform === "linux") await copyLinuxAttributes(source, target)
  await chmod(target, stat.mode & 0o7777)
  await utimes(target, stat.atime, stat.mtime)
  if (process.platform !== "win32") {
    const handle = await open(target, "r")
    try {
      await handle.sync()
    } finally {
      await handle.close()
    }
  }
}

export async function verifyTree(source: string, target: string, inventory?: string) {
  const output = inventory ? await open(inventory, "w", 0o600) : undefined
  let count = 0
  let bytes = 0
  try {
    for await (const entry of walk(source)) {
      const other = path.join(target, entry.name)
      const stat = await lstat(other)
      if (entry.kind === "directory" && !stat.isDirectory()) throw new Error(`目录类型不一致：${entry.name}`)
      if (entry.kind === "link" && (!stat.isSymbolicLink() || (await readlink(other)) !== entry.link))
        throw new Error(`链接不一致：${entry.name}`)
      if (entry.kind === "file") {
        if (!stat.isFile() || stat.size !== entry.bytes) throw new Error(`文件大小不一致：${entry.name}`)
        entry.hash = await hash(path.join(source, entry.name))
        if (entry.hash !== (await hash(other))) throw new Error(`文件校验不一致：${entry.name}`)
        bytes += entry.bytes
      }
      if (process.platform !== "win32" && entry.kind === "file" && (stat.mode & 0o7777) !== entry.mode)
        throw new Error(`权限不一致：${entry.name}`)
      await output?.write(`${JSON.stringify(entry)}\n`)
      count++
    }
    let targetCount = 0
    for await (const entry of walk(target)) {
      void entry
      targetCount++
    }
    if (count !== targetCount) throw new Error("目标目录含有未解释的额外文件")
    await output?.sync()
    return { count, bytes }
  } finally {
    await output?.close()
  }
}

export async function rebaseLinks(
  root: string,
  source: string,
  target: string,
  inventory: string,
  transaction: string,
) {
  for await (const line of createInterface({ input: createReadStream(inventory) })) {
    const entry = JSON.parse(line) as Entry
    if (entry.kind !== "link") continue
    const next = mappedLink(entry, source, target)
    if (next === entry.link) continue
    const file = path.join(root, entry.name)
    if ((await readlink(file)) === next) continue
    if ((await readlink(file)) !== entry.link) throw new Error("迁移中的链接目标发生变化")
    const temporary = `${file}.chipmate-link-${transaction}`
    if (await exists(temporary)) {
      if ((await readlink(temporary)) !== next) throw new Error("迁移中的临时链接目标不一致")
    } else await symlink(next, temporary, linkKind(entry, next))
    await renameDurable(temporary, file)
  }
}
