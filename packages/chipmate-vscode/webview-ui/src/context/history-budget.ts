import { batch, onCleanup, untrack } from "solid-js"
import type { ExtensionMessage, Message, Part } from "../types/messages"

export const SESSION_BODY_BUDGET = 16 * 1024 * 1024
export const WINDOW_BODY_BUDGET = 64 * 1024 * 1024

export function createHistorySurface(input: { current: () => string | undefined; sessions: () => string[]; release: (id: string) => void; select: (id: string) => void; enforce: () => void }) {
  let visible = true
  let bytes = WINDOW_BODY_BUDGET
  return {
    visible: () => visible,
    budget: () => bytes,
    handle(message: ExtensionMessage) {
      if (message.type !== "historyBudget") return false
      const previous = visible
      visible = message.visible
      bytes = Math.max(0, Math.min(WINDOW_BODY_BUDGET, message.bytes))
      if (!visible) for (const id of input.sessions()) input.release(id)
      else if (!previous && input.current()) input.select(input.current()!)
      input.enforce()
      return true
    },
  }
}

/** 保守估算 JS 字符串与容器开销；不创建第二份大型 JSON 字符串。 */
export function historyBytes(value: unknown, seen = new Set<object>()): number {
  if (typeof value === "string") return value.length * 2 + 32
  if (value === null || typeof value !== "object") return 16
  if (seen.has(value)) return 0
  seen.add(value)
  let size = 64
  for (const [key, child] of Object.entries(value)) size += key.length * 2 + 16 + historyBytes(child, seen)
  return size
}

export function historyWindow(messages: Message[], parts: (id: string) => Part[], budget: number, older = false, protectedIDs = new Set<string>()) {
  let bytes = 0
  const selected: Message[] = []
  const candidates = older ? messages : [...messages].reverse()
  // 优先缓存待提交/排队项。提交原文由扩展持有并在失败时回传，队列与审批标识
  // 独立保存；缓存缩额只移除显示副本，不能让保护标识绕过窗口硬上限。
  const ordered = [...candidates.filter((message) => protectedIDs.has(message.id)), ...candidates.filter((message) => !protectedIDs.has(message.id))]
  for (const message of ordered) {
    const size = historyBytes(message) + historyBytes(parts(message.id))
    if (bytes + size > budget) continue
    selected.push(message)
    bytes += size
  }
  const ids = new Set(selected.map((message) => message.id))
  return { messages: messages.filter((message) => ids.has(message.id)), bytes }
}

export function foldHistoryPart(part: Part, limit = 32768): Part {
  if (historyBytes(part) <= limit * 2) return part
  // 这里只折叠缓存，完整正文始终由持久化接口按需读取。
  return { id: part.id, messageID: part.messageID, sessionID: part.sessionID, type: "text", text: "较大内容已折叠，可按页查看完整内容。", metadata: { chipmateBody: { type: part.type } } }
}

export function foldHistoryParts(parts: Part[]): Part[] {
  const head = parts[0]
  if (!head) return parts
  if (isHistoryMessage(head)) return [head]
  if (parts.length <= 64 && historyBytes(parts) <= 512 * 1024) return parts.map((part) => foldHistoryPart(part))
  return [{ id: head.id, messageID: head.messageID, sessionID: head.sessionID, type: "text", text: "此消息内容较多，可按页查看完整片段。", metadata: { chipmateBody: { type: "message", parts: parts.length } } }]
}

export function isHistoryMessage(part: Part): boolean {
  const body = part.type === "text" ? part.metadata?.chipmateBody : undefined
  return !!body && typeof body === "object" && "type" in body && body.type === "message"
}

/** SSE 片段可能先于消息到达；暂存也计入额度，不能成为不受限的旁路。 */
export function orphanHistory(messages: Record<string, Message[]>, parts: Record<string, Part[]>, budget: number) {
  const known = new Set(Object.values(messages).flatMap((items) => items.map((item) => item.id)))
  const removed: string[] = []
  let bytes = 0
  for (const [id, value] of Object.entries(parts).reverse()) {
    if (known.has(id)) continue
    const size = historyBytes(value)
    if (bytes + size > budget) removed.push(id)
    else bytes += size
  }
  return { bytes, removed }
}

export function historySubmissionFits(input: { payload: unknown; scope?: string; messages: Record<string, Message[]>; parts: (id: string) => Part[]; protected: (id: string) => Set<string>; budget?: () => number; pending?: Iterable<{ scope: string; bytes: number }> }): boolean {
  const reserved = historyBytes(input.payload) + 64 * 1024
  let sessionBytes = reserved
  let windowBytes = reserved
  if (input.pending) for (const item of input.pending) {
    windowBytes += item.bytes
    if (item.scope === input.scope) sessionBytes += item.bytes
  }
  for (const [id, messages] of Object.entries(input.pending ? {} : input.messages)) {
    const protectedIDs = input.protected(id)
    for (const message of messages) {
      if (!protectedIDs.has(message.id)) continue
      const bytes = historyBytes(message) + historyBytes(input.parts(message.id))
      windowBytes += bytes
      if (id === input.scope) sessionBytes += bytes
    }
  }
  return sessionBytes <= SESSION_BODY_BUDGET && windowBytes <= (input.budget?.() ?? WINDOW_BODY_BUDGET)
}

/** 合并同一消息批次的预算检查；销毁后不再更新响应式状态。 */
export function createHistoryBudget(input: {
  messages: () => Record<string, Message[]>
  parts: (id: string) => Part[]
  protected: (id: string) => Set<string>
  budget?: () => number
  orphans: () => Record<string, Part[]>
  removeOrphans: (ids: string[]) => void
  trim: (id: string, messages: Message[], removed: string[], page: { windowed: boolean; before?: string; hasMore?: boolean }) => void
}) {
  let queued = false
  let earlier: string | undefined
  let disposed = false
  onCleanup(() => { disposed = true })
  return (older?: string) => {
    if (older) earlier = older
    if (queued) return
    queued = true
    queueMicrotask(() => untrack(() => {
      queued = false
      if (disposed) return
      const quota = input.budget?.() ?? WINDOW_BODY_BUDGET
      const orphans = orphanHistory(input.messages(), input.orphans(), Math.min(1024 * 1024, Math.floor(quota / 16)))
      input.removeOrphans(orphans.removed)
      const ids = Object.keys(input.messages()).filter((id) => input.messages()[id]?.length)
      const budget = Math.min(SESSION_BODY_BUDGET, Math.floor((quota - orphans.bytes) / Math.max(1, ids.length)))
      batch(() => {
        for (const id of ids) {
          const current = input.messages()[id] ?? []
          const result = historyWindow(current, input.parts, budget, id === earlier, input.protected(id))
          if (result.messages.length === current.length) continue
          const kept = new Set(result.messages.map((message) => message.id))
          const removed = current.filter((message) => !kept.has(message.id)).map((message) => message.id)
          const first = result.messages[0]
          const before = first ? btoa(JSON.stringify({ id: first.id, time: Date.parse(first.createdAt) })).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "") : undefined
          input.trim(id, result.messages, removed, { windowed: true, ...(id === earlier ? {} : { before, hasMore: true }) })
        }
      })
      earlier = undefined
    }))
  }
}
