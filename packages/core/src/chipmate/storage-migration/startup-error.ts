const messages = {
  locator_unreadable: "无法读取数据定位记录，已停止后端写入",
  locator_invalid: "数据定位记录校验失败，已停止后端写入",
  directory_mismatch: "后端数据目录与迁移记录不一致，已停止旧位置写入",
  generation_mismatch: "后端迁移代次与迁移记录不一致，已停止后端写入",
  migration_incomplete: "本地数据正在恢复目录切换，请完成恢复后再启动写入",
} as const

const prefix = "CHIPMATE_STORAGE_STARTUP "
const reasons = new Map(Object.entries(messages))

export class StorageStartupError extends Error {
  constructor(readonly code: keyof typeof messages, options?: ErrorOptions) {
    super(messages[code], options)
    this.name = "StorageStartupError"
  }

  logLine() {
    return prefix + this.code
  }
}

export function storageStartupReason(log: string) {
  for (const line of log.split(/\r?\n/)) {
    if (!line.startsWith(prefix)) continue
    const reason = reasons.get(line.slice(prefix.length))
    if (reason) return reason
  }
  return undefined
}
