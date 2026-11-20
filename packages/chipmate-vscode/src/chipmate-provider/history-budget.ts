/** 同一扩展宿主的所有聊天面板共享正文缓存额度。仅传递额度，不接收正文。 */
export class WindowHistoryBudget {
  private readonly consumers = new Set<(bytes: number) => void>()

  constructor(private readonly bytes = 64 * 1024 * 1024) {}

  register(consume: (bytes: number) => void) {
    this.consumers.add(consume)
    this.publish()
    return { dispose: () => { if (this.consumers.delete(consume)) this.publish() } }
  }

  private publish() {
    const bytes = Math.floor(this.bytes / Math.max(1, this.consumers.size))
    for (const consume of this.consumers) consume(bytes)
  }
}

export const windowHistoryBudget = new WindowHistoryBudget()
