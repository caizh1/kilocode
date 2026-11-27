import { createHash } from "node:crypto"
import os from "node:os"
import path from "node:path"
import { readFile, realpath } from "node:fs/promises"
import { realpathSync } from "node:fs"
import { StorageStartupError } from "./startup-error"

export type StorageLocation = {
  schema: 1
  id: string
  source: string
  directory: string
  control: string
  generation: number
}

export function storageLocator(value: StorageLocation) {
  return { value, sha256: createHash("sha256").update(JSON.stringify(value)).digest("hex") }
}

export function sameStoragePath(first: string, second: string, platform = process.platform) {
  const api = platform === "win32" ? path.win32 : path.posix
  const identity = (value: string) => {
    const resolved = api.resolve(value)
    return platform === "win32" ? resolved.replace(/^[a-z]:/i, (drive) => drive.toLowerCase()) : resolved
  }
  return identity(first) === identity(second)
}

export function storageLocation(
  source: string,
  options: {
    platform?: NodeJS.Platform
    home?: string
    host?: string
    env?: NodeJS.ProcessEnv
  } = {},
): StorageLocation {
  const platform = options.platform ?? process.platform
  const api = platform === "win32" ? path.win32 : path.posix
  const home = options.home ?? os.homedir()
  const env = options.env ?? process.env
  const original = api.resolve(source)
  const identity = platform === "win32" ? original.toLowerCase() : original
  const id = createHash("sha256")
    .update(JSON.stringify([options.host ?? os.hostname(), identity]))
    .digest("hex")
    .slice(0, 20)
  const base =
    platform === "win32"
      ? api.join(env.LOCALAPPDATA || api.join(home, "AppData", "Local"), "ChipMate")
      : platform === "darwin"
        ? api.join(home, "Library", "Application Support", "ChipMate")
        : api.join(env.XDG_DATA_HOME || api.join(home, ".local", "share"), "chipmate-vscode")
  const root = api.join(base, id)
  const relative = api.relative(original, root)
  if (!relative || (!relative.startsWith(`..${api.sep}`) && relative !== ".." && !api.isAbsolute(relative))) {
    throw new Error("独立数据目录不能位于待迁移目录内部")
  }
  return {
    schema: 1,
    id,
    source: original,
    directory: api.join(root, "data"),
    control: api.join(root, "control"),
    generation: 1,
  }
}

const aliases = new Map<string, string>()
function physicalSource(source: string) {
  const cached = aliases.get(source)
  if (cached) return cached
  let current = source
  const suffix: string[] = []
  for (;;) {
    try {
      const resolved = path.join(realpathSync.native(current), ...suffix)
      aliases.set(source, resolved)
      return resolved
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT" || path.dirname(current) === current) return source
      suffix.unshift(path.basename(current))
      current = path.dirname(current)
    }
  }
}

export function relocatedPath(value: string, source: string, target: string): string {
  const api = /^[a-z]:[\\/]/i.test(source) || source.startsWith("\\\\") ? path.win32 : path.posix
  if (!api.isAbsolute(value)) return value
  const physical = (api === path.win32) !== (process.platform === "win32") ? source : physicalSource(source)
  for (const prefix of source === physical ? [source] : [source, physical]) {
    const relative = api.relative(prefix, value)
    if (relative === ".." || relative.startsWith(`..${api.sep}`) || api.isAbsolute(relative)) continue
    return api.join(target, relative)
  }
  return value
}

async function canonicalPath(value: string): Promise<string> {
  try {
    return await realpath(value)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error
    const parent = path.dirname(value)
    if (parent === value) throw error
    return path.join(await canonicalPath(parent), path.basename(value))
  }
}

export async function resolveStorageLocation(
  source: string,
  options: Parameters<typeof storageLocation>[1] = {},
): Promise<StorageLocation> {
  const original = path.resolve(source)
  const expected = { ...storageLocation(await canonicalPath(original), options), source: original }
  let stored: StorageLocation
  try {
    const envelope = JSON.parse(await readFile(path.join(expected.source, ".chipmate-storage.json"), "utf8"))
    stored = envelope?.value
    if (!stored || storageLocator(stored).sha256 !== envelope.sha256) throw new StorageStartupError("locator_invalid")
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return expected
    if (error instanceof StorageStartupError) throw error
    throw new StorageStartupError(error instanceof SyntaxError ? "locator_invalid" : "locator_unreadable", { cause: error })
  }
  const normalize = (value: string) => (process.platform === "win32" ? value.toLowerCase() : value)
  const sameSource =
    typeof stored.source === "string" &&
    (normalize(stored.source) === normalize(expected.source) ||
      normalize(physicalSource(stored.source)) === normalize(physicalSource(expected.source)))
  if (
    stored.schema !== 1 ||
    !/^[a-f0-9]{20}$/.test(stored.id) ||
    !sameSource ||
    typeof stored.directory !== "string" ||
    !path.isAbsolute(stored.directory) ||
    path.basename(stored.directory) !== "data" ||
    stored.control !== path.join(path.dirname(stored.directory), "control") ||
    path.basename(path.dirname(stored.directory)) !== stored.id ||
    stored.generation !== 1
  ) {
    throw new StorageStartupError("locator_invalid")
  }
  return stored
}
