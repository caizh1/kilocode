import { lstat, mkdir, readFile, rmdir } from "node:fs/promises"
import path from "node:path"
import { setTimeout } from "node:timers/promises"
import { isSkillId } from "./skill-identity"
import { Flock } from "../util/flock"

export const windowsSkillTransactions = ".skill-install-transactions"
export const windowsSkillTakeoverFlag = "CHIPMATE_WINDOWS_LEGACY_SKILL_RECOVERY"
export const windowsSkillTakeoverPrefix = "chipmate-recovery-"
export const windowsLegacyUpgradePhases = ["prepared", "backup-ready", "manifest-hidden", "copying", "committed"]

export class WindowsSkillRecoveryError extends Error {
  constructor() {
    super("该 Skill 仍有旧版 Windows 写锁，请在旧版窗口完成恢复后重试")
  }
}

// 调用方已持有新版跨进程锁。旧窗口只认识下面的路径。
export async function lockWindowsSkill(base: string, id: string, timeout = 10_000) {
  if (!isSkillId(id)) throw new Error("无效的 Skill ID")
  const dir = path.join(path.dirname(base), windowsSkillTransactions, ".locks")
  await mkdir(dir, { recursive: true })
  const file = path.join(dir, id + ".lock")
  const stop = performance.now() + timeout
  let reclaim = true
  while (true) {
    try {
      // mkdir 原子占用旧锁路径，不依赖硬链接。旧窗口的非递归删除无法移走目录。
      await mkdir(file)
      return () => removeDirectory(file)
    } catch (error) {
      if (code(error) !== "EEXIST") throw error
    }
    const entry = await lstat(file).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error
    })
    if (reclaim && entry?.isDirectory()) {
      reclaim = false
      // 只有持新版锁的进程会创建此目录。因此可以回收上一次留下的空目录。
      await removeDirectory(file)
      continue
    }
    // 旧进程可能同时回收常规文件并取得新锁。留给旧协议处理，避免删除新持有者的锁。
    if (entry?.isFile() && entry.size <= 4096 && (await windowsLegacyLockOwner(file)) === "exited") {
      throw new WindowsSkillRecoveryError()
    }
    if (performance.now() >= stop) throw new Flock.TimeoutError("该 Skill 正在被旧版 Windows 窗口更新")
    await setTimeout(50)
  }
}

// 只用于调度。真正的接管在独占打开文件后再次读取。
export async function windowsLegacyLockOwner(file: string) {
  const content = await readFile(file, "utf8").catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error
  })
  if (!content) return "unknown"
  let owner: unknown
  try {
    owner = JSON.parse(content)
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error
  }
  if (!owner || typeof owner !== "object" || !("pid" in owner)) return "unknown"
  const pid = owner.pid
  if (typeof pid !== "number" || !Number.isSafeInteger(pid) || pid < 1 || pid > 0x7fffffff) return "unknown"
  try {
    process.kill(pid, 0)
    return "active"
  } catch (error) {
    return code(error) === "ESRCH" ? "exited" : "unknown"
  }
}

function code(error: unknown) {
  return error && typeof error === "object" && "code" in error ? error.code : undefined
}

function removeDirectory(file: string) {
  return rmdir(file).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error
  })
}
