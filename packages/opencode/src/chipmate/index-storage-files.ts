import path from "node:path"
import { createHash } from "node:crypto"
import { createReadStream, createWriteStream } from "node:fs"
import { appendFile, lstat, mkdir, open, readFile, readdir, realpath, rm, rmdir, statfs } from "node:fs/promises"
import { pipeline } from "node:stream/promises"
import { Transform } from "node:stream"
import { setTimeout } from "node:timers/promises"
import { workspaceIndexEntries, workspaceIndexLayout } from "@chipmate/chipmate-indexing/engine"
import {
  LANCEDB_WINDOWS_PATH_BUDGET,
  assertLanceDbPathFitsWindowsBudget,
  compactSafeGenerationRoot,
} from "@chipmate/chipmate-indexing/lancedb-paths"
import { Process } from "@/util/process"
import { Flock } from "@opencode-ai/core/util/flock"

export const digest = (value: string) => createHash("sha256").update(value).digest("hex")

export async function stat(file: string) {
  try {
    return await lstat(file)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error
  }
}

/** 校验每一级目录，避免把工作区内的链接当作索引存储。 */
async function directory(file: string, create = false): Promise<boolean> {
  const info = await stat(file)
  const parent = path.dirname(file)
  if (parent !== file && !(await directory(parent, create))) return false
  if (!info && create) {
    await mkdir(file, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "EEXIST") throw error
    })
    return directory(file)
  }
  if (!info) return false
  if (!info.isDirectory() || info.isSymbolicLink()) throw new Error(`索引路径包含链接或非目录：${file}`)
  return true
}

export async function ignoreGit(workspace: string, target: string, locks: string) {
  const base = await Process.run(["git", "rev-parse", "--show-toplevel"], { cwd: workspace, nothrow: true })
  if (base.code !== 0) return
  const checkout = base.stdout.toString().replace(/\r?\n$/, "")
  const relative = path.relative(checkout, target)
  if (!relative || relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) return
  const git = (args: string[]) => Process.run(["git", ...args], { cwd: checkout, nothrow: true })
  const exclude = await git(["rev-parse", "--git-path", "info/exclude"])
  if (exclude.code !== 0) throw new Error("无法定位项目的 Git 排除文件")
  const file = path.resolve(checkout, exclude.stdout.toString().replace(/\r?\n$/, ""))
  const gitPath = relative.split(path.sep).join("/")
  const pattern = `/${gitPath.replace(/[\\*?\[\] ]/g, "\\$&")}/`
  await Flock.withLock(
    file,
    async () => {
      const existing = await readFile(file, "utf8").catch((error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return ""
        throw error
      })
      if (!existing.split(/\r?\n/).includes(pattern)) {
        await mkdir(path.dirname(file), { recursive: true })
        await appendFile(file, `${existing && !existing.endsWith("\n") ? "\n" : ""}${pattern}\n`)
      }
    },
    { dir: locks },
  )
  const tracked = await git(["--literal-pathspecs", "ls-files", "--", gitPath])
  const ignored = await git(["check-ignore", "--no-index", "--", `${gitPath}/probe`])
  if (tracked.code !== 0 || tracked.stdout.length || ignored.code !== 0) {
    throw new Error("Git 未排除索引目录，或该目录已有跟踪文件，请调整排除规则或选择其他目录")
  }
}

export async function privateDirectory(file: string) {
  const existed = await directory(file)
  if (!existed) await directory(file, true)
  const info = await lstat(file)
  if (process.platform !== "win32") {
    if (info.uid !== process.getuid?.() || (info.mode & 0o077) !== 0)
      throw new Error("索引目录必须由当前用户独占读写，请选择私有本地目录")
    return
  }
  // 使用 SID 及安全描述符，避免 Windows 账户名和路径因代码页不同而被误判。
  const powershell = path.join(
    process.env.SystemRoot ?? "C:\\Windows",
    "System32",
    "WindowsPowerShell",
    "v1.0",
    "powershell.exe",
  )
  await Process.run(
    [
      powershell,
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      `$ErrorActionPreference='Stop'
      $dir=$env:CHIPMATE_INDEX_ACL_PATH
      $type=[System.Security.Principal.SecurityIdentifier]
      $sid=[System.Security.Principal.WindowsIdentity]::GetCurrent().User
      if ($env:CHIPMATE_INDEX_ACL_INIT -eq '1') {
        $acl=[System.Security.AccessControl.DirectorySecurity]::new()
        $acl.SetOwner($sid)
        $acl.SetAccessRuleProtection($true,$false)
        $rule=[System.Security.AccessControl.FileSystemAccessRule]::new($sid,'FullControl','ContainerInherit,ObjectInherit','None','Allow')
        $acl.AddAccessRule($rule)
        Set-Acl -LiteralPath $dir -AclObject $acl
      }
      $acl=Get-Acl -LiteralPath $dir
      $rules=$acl.GetAccessRules($true,$true,$type)
      if (!$acl.AreAccessRulesProtected -or $acl.GetOwner($type).Value -ne $sid.Value -or
          $rules.Count -ne 1 -or $rules[0].IdentityReference.Value -ne $sid.Value -or
          $rules[0].AccessControlType -ne 'Allow') { exit 2 }`,
    ],
    {
      env: { ...process.env, CHIPMATE_INDEX_ACL_PATH: file, CHIPMATE_INDEX_ACL_INIT: existed ? "0" : "1" },
      timeout: 10_000,
    },
  ).catch((error) => {
    throw new Error("无法确认 Windows 索引目录的私有访问权限", { cause: error })
  })
}

type File = { name: string; target?: string; bytes: number; allocated: number; stamp: number }

export async function inventory(root: string, workspace: string, signal?: AbortSignal, compact = false) {
  const files: File[] = []
  async function collect(name: string, target: string) {
    signal?.throwIfAborted()
    const file = path.join(root, name)
    const info = await stat(file)
    if (!info) return
    if (info.isDirectory()) {
      for (const item of await readdir(file)) await collect(path.join(name, item), path.join(target, item))
      return
    }
    if (!info.isFile()) throw new Error(`索引目录含链接或特殊文件：${name}`)
    // LanceDB 用硬链接发布版本清单；复制内容即可，空间统计不重复计入共享块。
    const lanceManifest =
      name.split(path.sep).some((part) => part.endsWith(".lance")) &&
      /^\d+\.manifest(?:#\d+)?$/.test(path.basename(name))
    if (info.nlink > 1 && !lanceManifest) throw new Error(`索引文件包含未知硬链接：${name}`)
    const allocated = info.nlink > 1 ? 0 : info.blocks > 0 ? info.blocks * 512 : info.size
    files.push({ name, ...(name !== target && { target }), bytes: info.size, allocated, stamp: info.mtimeMs })
  }
  if (!(await directory(root))) return files
  for (const [entry, target] of workspaceIndexLayout(root, workspace, compact)) {
    if (await directory(path.dirname(path.join(root, entry)))) await collect(entry, target)
  }
  return files.sort((a, b) => a.name.localeCompare(b.name))
}

export async function availableSpace(directory: string) {
  try {
    const space = await statfs(directory)
    return space.bavail * space.bsize
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error
  }
}

export function assertWindowsIndexPaths(root: string, stage: string, workspace: string, files: File[]) {
  const win = path.win32
  for (const location of [root, stage]) {
    for (const lane of ["c", "d"])
      assertLanceDbPathFitsWindowsBudget(
        win.join(compactSafeGenerationRoot(workspace, win.join(location, lane)), "00000000"),
      )
    for (const file of files) {
      const name = win.normalize(file.target ?? file.name)
      const relative = name.split(win.sep)
      const table = relative.findIndex((part) => part.endsWith(".lance"))
      if (table >= 0) assertLanceDbPathFitsWindowsBudget(win.join(location, ...relative.slice(0, table)))
      const destination = win.join(location, name)
      if (destination.length > LANCEDB_WINDOWS_PATH_BUDGET)
        throw new Error(
          `项目索引文件路径超过 Windows 写入预算（${destination.length}/${LANCEDB_WINDOWS_PATH_BUDGET}）：${destination}`,
        )
    }
  }
}

export async function preflight(root: string, stage: string, workspace: string, files: File[]) {
  if (process.platform === "win32") assertWindowsIndexPaths(root, stage, workspace, files)
  const space = await statfs(path.dirname(root))
  const bytes = files.reduce((total, file) => total + Math.ceil(file.bytes / space.bsize) * space.bsize, 0)
  const required = bytes + Math.max(64 * 1024 * 1024, Math.ceil(bytes * 0.1))
  const available = space.bavail * space.bsize
  if (available < required) throw new Error(`磁盘空间不足，目标 ${root} 需要 ${required} 字节，可用 ${available} 字节`)
}

async function hash(file: string, signal: AbortSignal) {
  const digest = createHash("sha256")
  for await (const chunk of createReadStream(file, { signal })) digest.update(chunk)
  return digest.digest("hex")
}

export async function copyIndex(
  source: string,
  target: string,
  files: File[],
  signal: AbortSignal,
  progress: (bytes: number) => Promise<void>,
) {
  const started = performance.now()
  let bytes = 0
  let reported = started
  for (const file of files) {
    signal.throwIfAborted()
    const from = path.join(source, file.name)
    const to = path.join(target, file.target ?? file.name)
    const checksum = createHash("sha256")
    if (!(await directory(path.dirname(from))) || !(await stat(from))?.isFile())
      throw new Error(`索引源文件已变化：${file.name}`)
    await mkdir(path.dirname(to), { recursive: true, mode: 0o700 })
    await pipeline(
      createReadStream(from, { highWaterMark: 256 * 1024 }),
      new Transform({
        transform(chunk: Buffer, _encoding, done) {
          checksum.update(chunk)
          bytes += chunk.length
          const wait = (bytes / (32 * 1024 * 1024)) * 1000 - (performance.now() - started)
          void setTimeout(Math.max(0, wait), undefined, { signal }).then(() => done(null, chunk), done)
        },
      }),
      createWriteStream(to, { flags: "wx", mode: 0o600 }),
      { signal },
    )
    const handle = await open(to, "r+")
    try {
      await handle.sync()
    } finally {
      await handle.close()
    }
    const fingerprint = checksum.digest("hex")
    if ((await hash(to, signal)) !== fingerprint || (await hash(from, signal)) !== fingerprint) {
      throw new Error("复制后的索引校验失败，或旧索引在迁移期间被修改")
    }
    if (performance.now() - reported >= 500) {
      await progress(bytes)
      reported = performance.now()
    }
  }
  await progress(bytes)
}

export async function removeIndex(
  root: string,
  workspace: string,
  expected?: Awaited<ReturnType<typeof inventory>>,
  compact = false,
) {
  const files = await inventory(root, workspace, undefined, compact)
  if (expected) {
    const known = new Map(expected.map((file) => [file.name, file]))
    for (const file of files) {
      const original = known.get(file.name)
      if (!original || original.bytes !== file.bytes || original.stamp !== file.stamp) {
        throw new Error("旧索引在切换后发生变化，已保留原目录")
      }
    }
  }
  for (const name of workspaceIndexEntries(root, workspace, compact)) {
    const file = path.join(root, name)
    if (!(await directory(path.dirname(file)))) continue
    await rm(file, { recursive: true, force: true })
  }
  return files.reduce((sum, file) => sum + file.allocated, 0)
}

/** 已退休的专用目录只回收空目录和 ChipMate 的所有权记录。 */
export async function removeEmptyIndex(root: string) {
  if (!(await directory(root))) return
  async function clear(dir: string): Promise<boolean> {
    for (const item of await readdir(dir, { withFileTypes: true })) {
      const file = path.join(dir, item.name)
      if (item.isDirectory()) {
        if (!(await clear(file))) return false
        continue
      }
      if (dir === root && item.name === ".owner" && item.isFile()) continue
      return false
    }
    if (dir === root) await rm(path.join(root, ".owner"), { force: true })
    await rmdir(dir)
    return true
  }
  await clear(root)
}

export async function canonical(directory: string) {
  const value = await realpath(directory)
  return process.platform === "win32" ? path.normalize(value) : value
}

export async function removeStage(stage: string, owner: string, allowEmpty = false) {
  if (!(await directory(stage))) return
  const marker = await readFile(path.join(stage, ".owner"), "utf8").catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error
  })
  if (!marker && allowEmpty && !(await readdir(stage)).length) {
    await rmdir(stage)
    return
  }
  if (marker !== owner) throw new Error("无法确认临时索引目录归属，已保留目录")
  await rm(stage, { recursive: true, force: true })
}

export const measurements = (files: File[]) => {
  let code = 0
  let documents = 0
  for (const file of files) {
    if (
      file.name.startsWith(`d${path.sep}`) ||
      file.name.startsWith("document-") ||
      file.name.startsWith("lancedb-documents")
    )
      documents += file.allocated
    else code += file.allocated
  }
  return { code, documents }
}
