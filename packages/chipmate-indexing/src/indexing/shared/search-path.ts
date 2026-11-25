import path from "node:path"

export function searchPath(value?: string): string | undefined {
  if (!value) return undefined
  const normalized = path.posix.normalize(value.replaceAll("\\", "/")).replace(/\/+$/, "")
  if (normalized === ".") return undefined
  if (!normalized || path.win32.isAbsolute(value) || normalized === ".." || normalized.startsWith("../")) {
    throw new Error("搜索路径必须位于当前工作区")
  }
  return normalized
}

export function withinSearchPath(file: string, scope?: string): boolean {
  if (!scope) return true
  const normalized = file.replaceAll("\\", "/")
  return normalized === scope || normalized.startsWith(scope + "/")
}
