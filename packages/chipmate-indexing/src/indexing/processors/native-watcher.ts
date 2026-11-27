import { watch } from "node:fs"
import { lstat } from "node:fs/promises"
import { EventEmitter } from "node:events"
import path from "node:path"

type ReconciliationReason = "missing-name" | "queue-overflow" | "directory-rename"

/** macOS/Windows 的递归目录监听只占一个监听对象，不为每个历史文件创建订阅。 */
export class NativeWatcher extends EventEmitter {
  private readonly watcher: ReturnType<typeof watch>
  private readonly pending = new Map<string, string>()
  private task?: Promise<void>
  private closed = false
  constructor(private readonly root: string, private readonly input: {
    ignored(file: string): boolean
    event(file: string, type: "create" | "change" | "delete"): void
    reconcile(reason: ReconciliationReason): void
    error(error: Error): void
  }) {
    super()
    this.on("error", input.error)
    this.watcher = watch(root, { recursive: true }, (type, name) => {
      if (this.closed) return
      if (!name) { input.reconcile("missing-name"); return }
      const file = path.resolve(root, String(name))
      const relative = path.relative(root, file)
      if (!relative || relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative) || input.ignored(file)) return
      if (!this.pending.has(file) && this.pending.size >= 1000) { input.reconcile("queue-overflow"); return }
      this.pending.set(file, type)
      this.pump()
    })
    this.watcher.on("error", error => this.emit("error", error))
  }
  private pump() {
    if (this.task || this.closed) return
    const task = this.drain().catch(error => { this.emit("error", error) }).finally(() => {
      if (this.task === task) this.task = undefined
      if (this.pending.size) this.pump()
    })
    this.task = task
  }
  private async drain() {
    while (!this.closed && this.pending.size) {
      const [file, type] = this.pending.entries().next().value!
      this.pending.delete(file)
      const entry = await lstat(file).catch((error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT" || error.code === "ENOTDIR") return undefined
        throw error
      })
      if (this.closed) return
      if (entry?.isSymbolicLink()) continue
      if (entry?.isDirectory()) { if (type === "rename") this.input.reconcile("directory-rename"); continue }
      if (!entry) {
        this.input.event(file, "delete")
        // 删除目录不会逐个返回其旧子文件，交给现有扫描校验消除残留。
        if (type === "rename") this.input.reconcile("directory-rename")
        continue
      }
      if (entry.isFile()) this.input.event(file, type === "rename" ? "create" : "change")
    }
  }
  async close() {
    this.closed = true
    this.pending.clear()
    this.watcher.close()
    await this.task
  }
}
