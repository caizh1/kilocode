import { Database } from "bun:sqlite"
import { mkdir } from "node:fs/promises"
import path from "node:path"

/** SQLite 原生锁随进程退出释放，避免时间戳锁在休眠和 PID 复用时被错误抢占。 */
export async function usingStorageLease<T>(file: string, run: () => Promise<T>) {
  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 })
  const db = new Database(file)
  try {
    db.exec("PRAGMA busy_timeout=1000")
    for (;;) {
      try {
        db.exec("BEGIN EXCLUSIVE")
        break
      } catch (error) {
        if (!/locked|busy/i.test(String(error))) throw error
        await Bun.sleep(100)
      }
    }
    return await run()
  } finally {
    db.close()
  }
}
