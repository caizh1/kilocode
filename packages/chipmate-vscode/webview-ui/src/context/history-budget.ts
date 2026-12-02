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
      const current = input.current()
      if (!visible) {
        // 保留当前会话的已加载页，让虚拟列表在侧栏恢复时保持阅读位置。
        for (const id of input.sessions()) {
          if (id !== current) input.release(id)
        }
      } else if (!previous && current) {
        input.select(current)
      }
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
  return selectWindow(messages, budget, older, protectedIDs, message => historyBytes(message) + historyBytes(parts(message.id)))
}

function selectWindow(messages: Message[], budget: number, older: boolean, protectedIDs: Set<string>, measure: (message: Message) => number) {
  let bytes = 0
  const selected: Message[] = []
  const candidates = older ? messages : [...messages].reverse()
  // 优先缓存待提交/排队项。提交原文由扩展持有并在失败时回传，队列与审批标识
  // 独立保存；缓存缩额只移除显示副本，不能让保护标识绕过窗口硬上限。
  const ordered = [...candidates.filter((message) => protectedIDs.has(message.id)), ...candidates.filter((message) => !protectedIDs.has(message.id))]
  for (const message of ordered) {
    const size = measure(message)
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
  return selectOrphans(Object.keys(parts), id => known.has(id) ? undefined : historyBytes(parts[id]), budget)
}

function selectOrphans(ids: string[], measure: (id: string) => number | undefined, budget: number) {
  const removed: string[] = []
  let bytes = 0
  for (const id of ids.reverse()) {
    const size = measure(id)
    if (size === undefined) continue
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

type HistoryChange = { part: string } | { session: string; message: Message } | { session: string; removed: string } | { session: string; older?: boolean }
type HistoryUsage = { bytes: number; rows: Map<string, HistoryRow> }
type HistoryRow = { message: Message; bytes: number; group: HistoryUsage }

/** 分页按会话重建成员表，流式更新只重新计量有变化的消息。 */
export function createHistoryBudget(input: {
  messages: () => Record<string, Message[]>
  parts: (id: string) => Part[]
  protected: (id: string) => Set<string>
  budget?: () => number
  orphans: () => Record<string, Part[]>
  removeOrphans: (ids: string[]) => void
  trim: (id: string, messages: Message[], removed: string[], page: { windowed: boolean; before?: string; hasMore?: boolean }) => void
}) {
  const groups = new Map<string, HistoryUsage>()
  const owners = new Map<string, HistoryRow[]>()
  const orphans = new Map<string, number>()
  const pages = new Set<string>()
  const changed = new Set<string>()
  let orphanBytes = 0
  let initial = true
  let earlier: string | undefined
  let queued = false
  let disposed = false
  onCleanup(() => { disposed = true })

  function register(scope: string, message: Message) {
    let group = groups.get(scope)
    if (!group) {
      group = { bytes: 0, rows: new Map() }
      groups.set(scope, group)
    }
    const previous = group.rows.get(message.id)
    if (previous) previous.message = message
    else {
      const row = { message, bytes: 0, group }
      group.rows.set(message.id, row)
      const existing = owners.get(message.id)
      if (existing) existing.push(row)
      else owners.set(message.id, [row])
    }
    changed.add(message.id)
  }

  function forget(group: HistoryUsage, id: string) {
    const entries = owners.get(id)!
    if (entries.length === 1) owners.delete(id)
    else entries.splice(entries.indexOf(group.rows.get(id)!), 1)
    group.rows.delete(id)
  }

  function refreshPage(scope: string) {
    const group = groups.get(scope)
    if (group) {
      for (const id of group.rows.keys()) {
        forget(group, id)
        changed.add(id)
      }
      group.bytes = 0
    }
    const list = input.messages()[scope]
    if (!list?.length) groups.delete(scope)
    else for (const message of list) register(scope, message)
  }

  function account(id: string) {
    const entries = owners.get(id)
    // 云预览和本地缓存可同时引用同一消息，各自承担其显示副本的额度。
    if (entries) {
      const body = historyBytes(input.parts(id))
      for (const row of entries) {
        const size = historyBytes(row.message) + body
        row.group.bytes += size - row.bytes
        row.bytes = size
      }
    }
    const parts = entries ? undefined : input.orphans()[id]
    const size = parts ? historyBytes(parts) : 0
    orphanBytes += size - (orphans.get(id) ?? 0)
    if (size) orphans.set(id, size)
    else orphans.delete(id)
  }

  function enforce() {
    if (initial) {
      for (const id of Object.keys(input.messages())) pages.add(id)
      for (const id of Object.keys(input.orphans())) changed.add(id)
      initial = false
    }
    for (const scope of pages) refreshPage(scope)
    pages.clear()
    for (const id of changed) account(id)
    changed.clear()
    const quota = input.budget?.() ?? WINDOW_BODY_BUDGET
    const limit = Math.min(1024 * 1024, Math.floor(quota / 16))
    if (orphanBytes > limit) {
      // 保持片段在原始存储中的到达次序，包括从已知消息转为孤立片段的情况。
      const result = selectOrphans(Object.keys(input.orphans()), id => orphans.get(id), limit)
      input.removeOrphans(result.removed)
      for (const id of result.removed) orphans.delete(id)
      orphanBytes = result.bytes
    }
    const share = Math.min(SESSION_BODY_BUDGET, Math.floor((quota - orphanBytes) / Math.max(1, groups.size)))
    const older = earlier
    earlier = undefined
    for (const [scope, group] of groups) {
      if (group.bytes <= share) continue
      const list = input.messages()[scope]!
      const result = selectWindow(list, share, scope === older, input.protected(scope), message => group.rows.get(message.id)!.bytes)
      const kept = new Set(result.messages.map(message => message.id))
      const removed = list.filter(message => !kept.has(message.id)).map(message => message.id)
      const first = result.messages[0]
      const before = first ? btoa(JSON.stringify({ id: first.id, time: Date.parse(first.createdAt) })).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "") : undefined
      input.trim(scope, result.messages, removed, { windowed: true, ...(scope === older ? {} : { before, hasMore: true }) })
      for (const id of removed) forget(group, id)
      group.bytes = result.bytes
      if (!group.rows.size) groups.delete(scope)
      for (const id of removed) account(id)
    }
  }

  return (change?: HistoryChange) => {
    if (disposed) return
    if (change) {
      if ("part" in change) changed.add(change.part)
      else if ("message" in change) register(change.session, change.message)
      else if ("removed" in change) {
        const group = groups.get(change.session)
        const row = group?.rows.get(change.removed)
        if (group && row) {
          group.bytes -= row.bytes
          forget(group, change.removed)
          if (!group.rows.size) groups.delete(change.session)
        }
        changed.add(change.removed)
      } else {
        pages.add(change.session)
        if (change.older) earlier = change.session
      }
    }
    if (queued) return
    queued = true
    queueMicrotask(() => {
      queued = false
      if (!disposed) untrack(() => batch(enforce))
    })
  }
}
