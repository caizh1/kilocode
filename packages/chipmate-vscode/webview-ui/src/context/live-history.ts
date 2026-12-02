import type { Message, Part } from "../types/messages"
import { mergeParts } from "./session-parts"

type Queue = { queued: string[]; active?: string }

function generating(message: Message) {
  return message.role === "assistant" && !!message.parentID && !message.time?.completed && !message.error && !message.summary
}

/** 跟踪正在生成的一轮，目录跳转或历史缓存缩减时仍能找到其用户输入和助手回复。 */
export function createLiveHistory(queue: (id: string) => Queue | undefined, optimistic: (id: string) => Set<string> | undefined) {
  const turns = new Map<string, { user: string; assistant: string }>()
  function remember(message: Message) {
    if (generating(message)) turns.set(message.sessionID, { user: message.parentID!, assistant: message.id })
  }
  function protectedIDs(id: string) {
    const pending = queue(id)
    const ids = new Set([...(optimistic(id) ?? []), ...(pending?.queued ?? [])])
    if (pending?.active) ids.add(pending.active)
    const live = turns.get(id)
    if (live) { ids.add(live.user); ids.add(live.assistant) }
    return ids
  }
  return {
    remember,
    forget: (id: string) => turns.delete(id),
    recover(id: string, messages: Message[], busy: boolean) {
      if (!busy || turns.has(id)) return
      const assistant = messages.findLast(generating)
      if (assistant) remember(assistant)
    },
    protected: protectedIDs,
    include(id: string, page: Message[], current: Message[]) {
      const pending = protectedIDs(id)
      if (!pending.size) return page
      const ids = new Set(page.map(message => message.id))
      return [...page, ...current.filter(message => pending.has(message.id) && !ids.has(message.id))]
    },
    // 活跃回复的快照可能只有消息头，或只有上一次持久化的推理前缀。
    parts(message: Message, stored: (id: string) => Part[] | undefined) {
      if (turns.get(message.sessionID)?.assistant !== message.id) return
      const local = stored(message.id)
      if (!local) return
      return message.parts?.length ? mergeParts(local, message.parts, 0) : local
    },
  }
}
