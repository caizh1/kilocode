import path from "node:path"
import { open } from "node:fs/promises"

export function hasStoragePaths(file: string) {
  return /^(?:chipmate|opencode|kilo)(?:-.+)?\.db$/.test(path.basename(file))
}

export async function isSqliteFile(file: string) {
  if (!/\.(db|sqlite|sqlite3)$/.test(file)) return false
  const handle = await open(file, "r")
  const header = Buffer.alloc(16)
  try {
    await handle.read(header, 0, 16, 0)
  } finally {
    await handle.close()
  }
  if (header.toString() === "SQLite format 3\u0000") return true
  if (hasStoragePaths(file) || path.basename(file) === "session-export.db") {
    throw new Error("发现无法识别的业务数据库，已停止迁移")
  }
  return false
}
