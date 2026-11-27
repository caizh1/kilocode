import type { Message, MessageLoadMode, Part } from "../types/messages"
import { sameParts } from "./session-parts"

export function mergeMessages(current: Message[], incoming: Message[], mode: Exclude<MessageLoadMode, "focus">) {
  if (mode === "reconcile") {
    // 服务端快照覆盖同标识的条目，保留快照读取之后新增的本地待提交消息。
    const byId = new Map<string, Message>()
    for (const message of current) byId.set(message.id, message)
    for (const message of incoming) byId.set(message.id, message)
    return [...byId.values()].sort((a, b) => new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime())
  }
  const seen = new Set<string>()
  const source = mode === "prepend" ? [...incoming, ...current] : incoming
  return source.filter((message) => {
    if (seen.has(message.id)) return false
    seen.add(message.id)
    return true
  })
}

function sameJSON(current: unknown, incoming: unknown): boolean {
  return JSON.stringify(current) === JSON.stringify(incoming)
}

function messageState(message: Message) {
  return {
    id: message.id,
    sessionID: message.sessionID,
    role: message.role,
    content: message.content,
    createdAt: message.createdAt,
    time: message.time,
    agent: message.agent,
    model: message.model,
    providerID: message.providerID,
    modelID: message.modelID,
    mode: message.mode,
    parentID: message.parentID,
    path: message.path,
    error: message.error,
    summary: message.summary,
    cost: message.cost,
    tokens: message.tokens,
    finish: message.finish,
  }
}

function sameMessageState(current: Message, incoming: Message): boolean {
  return sameJSON(messageState(current), messageState(incoming))
}

/**
 * Returns true only when a reconcile snapshot cannot visibly change the
 * current tail. SSE may have delivered text parts while missing a terminal
 * message update, so message metadata is compared alongside hydrated parts.
 */
export function sameReconcileShape(
  current: Message[],
  incoming: Message[],
  partsFor: (message: Message) => Part[] | undefined,
): boolean {
  if (current.length !== incoming.length) return false
  for (const [index, snapshot] of incoming.entries()) {
    const hydrated = current[index]!
    if (!sameMessageState(hydrated, snapshot)) return false
    if (!sameParts(partsFor(hydrated), snapshot.parts)) return false
  }
  return true
}
