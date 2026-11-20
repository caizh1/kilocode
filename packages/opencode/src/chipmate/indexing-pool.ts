/** 固定数量的进程槽。只有没有调用、扫描或监听批次的实例才可被回收。 */
export class IndexingPool {
  private readonly entries = new Map<object, { busy: () => boolean; close: () => Promise<void>; used: number; idle?: number; closing?: Promise<void> }>()
  private readonly queue: Array<{ key: object; busy: () => boolean; open: () => Promise<void>; close: () => Promise<void>; signal: AbortSignal; resolve: () => void; reject: (error: unknown) => void; abort: () => void }> = []
  private pumping = false
  private sequence = 0
  private timer?: ReturnType<typeof setTimeout>
  constructor(private readonly limit = 2, private readonly idleMs = 30_000) {
    if (!Number.isInteger(limit) || limit < 1) throw new Error("索引进程上限必须为正整数")
  }
  async acquire(key: object, lifecycle: { busy: () => boolean; open: () => Promise<void>; close: () => Promise<void> }, signal: AbortSignal): Promise<void> {
    signal.throwIfAborted()
    const existing = this.entries.get(key)
    if (existing?.closing) { await existing.closing; return this.acquire(key, lifecycle, signal) }
    if (existing) { existing.used = ++this.sequence; existing.idle = undefined; return }
    await new Promise<void>((resolve, reject) => {
      const item = { key, ...lifecycle, signal, resolve, reject, abort: () => {
        const index = this.queue.indexOf(item)
        if (index < 0) return
        this.queue.splice(index, 1)
        reject(signal.reason)
        this.changed()
      } }
      this.queue.push(item)
      signal.addEventListener("abort", item.abort, { once: true })
      this.changed()
    })
  }
  changed() { void this.pump(); this.scheduleIdle() }
  private scheduleIdle() {
    if (this.timer) clearTimeout(this.timer)
    this.timer = undefined
    let next = Infinity
    for (const entry of this.entries.values()) {
      if (entry.closing) continue
      if (entry.busy()) { entry.idle = undefined; continue }
      entry.idle ??= Date.now()
      next = Math.min(next, entry.idle + this.idleMs)
    }
    if (!Number.isFinite(next)) return
    this.timer = setTimeout(() => {
      this.timer = undefined
      const expired = [...this.entries].filter(([, entry]) => !entry.closing && !entry.busy() && entry.idle !== undefined && Date.now() - entry.idle >= this.idleMs)
      void Promise.all(expired.map(([key]) => this.remove(key).catch((error) => {
        console.warn("索引空闲进程退出失败，保留槽位防止超额启动", error)
      }))).finally(() => this.scheduleIdle())
    }, Math.max(1, next - Date.now()))
    this.timer.unref?.()
  }
  async remove(key: object) {
    const entry = this.entries.get(key)
    if (!entry) return
    // 退出成功前继续占槽，不能在旧进程仍存活时启动替代进程。
    entry.closing ??= entry.close()
    await entry.closing
    if (this.entries.get(key) === entry) this.entries.delete(key)
    this.changed()
  }
  private async pump() {
    if (this.pumping) return
    this.pumping = true
    try {
      while (this.queue.length) {
        const item = this.queue[0]!
        const existing = this.entries.get(item.key)
        if (!existing && this.entries.size >= this.limit) {
          const victim = [...this.entries].filter(([, entry]) => !entry.busy()).sort((a, b) => a[1].used - b[1].used)[0]
          if (!victim) return
          try { await this.remove(victim[0]) } catch (error) {
            const index = this.queue.indexOf(item)
            if (index >= 0) this.queue.splice(index, 1)
            item.signal.removeEventListener("abort", item.abort)
            item.reject(error)
            continue
          }
          // 关闭期间队首可能已取消。
          continue
        }
        this.queue.shift()
        item.signal.removeEventListener("abort", item.abort)
        try {
          item.signal.throwIfAborted()
          if (!existing) {
            const entry = { busy: item.busy, close: item.close, used: ++this.sequence }
            this.entries.set(item.key, entry)
            try { await item.open() } catch (error) {
              // 启动失败也必须先确认进程清理成功，否则保留槽位阻止超额启动。
              await item.close()
              this.entries.delete(item.key)
              throw error
            }
          }
          item.signal.throwIfAborted()
          item.resolve()
        } catch (error) { item.reject(error) }
      }
    } finally { this.pumping = false; this.scheduleIdle() }
  }
}
