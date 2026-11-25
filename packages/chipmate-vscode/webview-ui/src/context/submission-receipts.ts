import type { ConversationTrace } from "../../../src/shared/conversation-trace"

export function submissionReceipts(record: (event: ConversationTrace) => void) {
  type Entry = {
    requestId: string
    operationId: string
    messageID?: string
    started: number
    received: boolean
    settled: boolean
    timer: ReturnType<typeof setTimeout>
  }
  const pending = new Map<string, Entry>()
  function remove(id: string, entry: Entry) {
    clearTimeout(entry.timer)
    pending.delete(id)
  }
  function observe(stage: ConversationTrace["stage"], entry: Entry) {
    record({ stage, requestId: entry.requestId, operationId: entry.operationId, messageID: entry.messageID, elapsed: performance.now() - entry.started })
  }
  return {
    start(operationId: string, messageID?: string, ordinary = false) {
      const id = crypto.randomUUID()
      const oldest = pending.entries().next().value
      if (pending.size >= 256 && oldest) remove(...oldest)
      const entry: Entry = {
        requestId: id, operationId, messageID, started: performance.now(), received: false, settled: false,
        timer: setTimeout(() => {
          if (!entry.received) observe("send-pending", entry)
          if (ordinary && !entry.settled) observe("send-outcome-wait", entry)
          entry.timer = setTimeout(() => remove(id, entry), 60_000)
        }, 1000),
      }
      pending.set(id, entry)
      return id
    },
    receive(id: string) {
      const entry = pending.get(id)
      if (!entry || entry.received) return
      observe("send-receipt", entry)
      entry.received = true
      if (entry.settled) remove(id, entry)
    },
    settle(messageID: string) {
      for (const [id, entry] of pending) {
        if (entry.messageID !== messageID || entry.settled) continue
        observe("send-outcome", entry)
        entry.settled = true
        if (entry.received) remove(id, entry)
      }
    },
    dispose() {
      for (const [id, entry] of pending) remove(id, entry)
    },
  }
}
