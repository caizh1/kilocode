export namespace ChipMateShutdown {
  const tasks = new Set<() => void | Promise<void>>()
  // 给多个工作区的索引清理以及随后的会话导出和统计落盘留足时间。
  const SHARED_EDITOR_STALL_MS = 180_000
  let sharedEditorDeadline: ReturnType<typeof setTimeout> | undefined
  let stage = "项目实例清理及服务关闭"

  export function sharedEditorStopping() {
    return sharedEditorDeadline !== undefined
  }

  export function stopSharedEditor() {
    if (sharedEditorStopping()) return
    sharedEditorDeadline = setTimeout(() => {
      console.error(`[ChipMate] 共享编辑器后端退出无进展（${stage}），结束当前 CLI 进程`)
      process.exit(1)
    }, SHARED_EDITOR_STALL_MS)
    sharedEditorDeadline.unref()
    process.kill(process.pid, "SIGTERM")
  }

  export function sharedEditorProgress(next?: string) {
    if (!sharedEditorDeadline) return
    if (next) stage = next
    sharedEditorDeadline.refresh()
  }

  export function register(task: () => void | Promise<void>) {
    tasks.add(task)
    return () => tasks.delete(task)
  }

  export async function run() {
    const pending = Array.from(tasks)
    tasks.clear()
    if (sharedEditorStopping()) {
      // 一个清理任务失败时，其他任务可能正在写盘，仍需等它们收尾。
      const results = await Promise.allSettled(pending.map(async (task) => task()))
      const errors = results.flatMap((result) => result.status === "rejected" ? [result.reason] : [])
      if (errors.length) throw new AggregateError(errors, "共享编辑器后端清理失败")
      return
    }
    await Promise.all(pending.map((task) => task()))
  }
}
