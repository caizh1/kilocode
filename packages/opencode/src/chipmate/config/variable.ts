import fs from "node:fs/promises"
import { constants } from "node:fs"
import { realpathSync, statSync } from "node:fs"
import path from "node:path"
import { resolveStoredPath } from "../storage/resource"

export namespace ConfigVariableGuard {
  export type FileScope = {
    root: string
    source: string
  }

  // A deliberate security block (out-of-scope, swapped, or /proc) — distinct from a plain missing/IO error so
  // callers using missing:"empty" still surface the block instead of silently emptying it.
  export class BlockedError extends Error {
    readonly blocked = true as const
  }

  export function isBlocked(err: unknown): err is BlockedError {
    return err instanceof BlockedError || (typeof err === "object" && err !== null && (err as any).blocked === true)
  }

  const secret = new Set(["CHIPMATE_SERVER_PASSWORD", "CHIPMATE_SERVER_USERNAME"])

  export function env(name: string) {
    return !secret.has(name.toUpperCase())
  }

  function inside(root: string, file: string) {
    const rel = path.relative(root, file)
    return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel))
  }

  function check(file: string, token: string, scope?: FileScope) {
    if (!scope) return
    const root = realpathSync.native(resolveStoredPath(scope.root))
    if (inside(root, file)) return
    throw new BlockedError(`blocked file reference outside project config scope: "${token}"`)
  }

  export async function read(filePath: string, scope?: FileScope & { token?: string; stable?: boolean }) {
    const filename = resolveStoredPath(filePath)
    const file = await fs.open(filename, scope?.stable ? constants.O_RDONLY | constants.O_NONBLOCK : "r")
    try {
      // Resolve the file the fd actually points at, then validate the scope and read through the same fd
      // (file.readFile) so the validated inode is exactly the one we read.
      //
      // On Linux /proc/self/fd/<fd> is the kernel's canonical path for the open fd, so realpath + read both
      // follow the fd — no path is re-resolved after open. On other platforms we cannot name the fd directly,
      // so we realpath the caller's path and then confirm, via fstat vs. stat on that resolved path, that it
      // still refers to the same inode as the open fd. If an attacker swapped the path between open and check,
      // the inodes differ and we reject rather than validating one inode while reading another.
      const target = process.platform === "linux" ? `/proc/self/fd/${file.fd}` : filename
      const resolved = realpathSync.native(target)
      if (process.platform !== "linux" && scope) {
        const opened = await file.stat()
        const seen = statSync(resolved)
        if (opened.dev !== seen.dev || opened.ino !== seen.ino) {
          throw new BlockedError(`blocked file reference changed during read: "${scope.token ?? "{file:...}"}"`)
        }
      }
      check(resolved, scope?.token ?? "{file:...}", scope)
      if (/^\/proc\/.*\/environ$/.test(resolved)) throw new BlockedError("blocked process environment reference")
      if (!scope?.stable) return await file.readFile("utf-8")
      const before = await file.stat({ bigint: true })
      if (!before.isFile()) throw new BlockedError("Skill 引用必须是普通文件")
      const content = await file.readFile("utf-8")
      const after = await fs.stat(filename, { bigint: true })
      if (before.dev !== after.dev || before.ino !== after.ino ||
          before.size !== after.size || before.mtimeNs !== after.mtimeNs || before.ctimeNs !== after.ctimeNs) {
        throw new BlockedError("Skill 引用在读取时发生变化")
      }
      return content
    } finally {
      await file.close()
    }
  }
}
