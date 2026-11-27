import type { ExtensionMessage } from "../types/messages"

type Prompt = { id: string; sessionID: string }

export function reconcilePendingPrompts(input: {
  permissions: () => Prompt[]
  questions: () => Prompt[]
  permissionResolved: (id: string) => void
  questionResolved: (id: string) => void
}) {
  const resolved = new Set<string>()
  let check: { requestId: string; permissions: string[]; questions: string[] } | undefined
  return {
    resolved: (id: string) => resolved.has(id),
    remember(id: string) {
      resolved.add(id)
      if (resolved.size > 4096) resolved.delete(resolved.values().next().value!)
    },
    handle(message: ExtensionMessage) {
      if (message.type === "clearPendingPrompts") check = undefined
      if (message.type === "pendingPromptsReconcileStart") {
        const sessions = new Set(message.sessionIDs)
        const ids = (prompts: Prompt[]) => prompts.filter((prompt) => sessions.has(prompt.sessionID)).map((prompt) => prompt.id)
        check = { requestId: message.requestId, permissions: ids(input.permissions()), questions: ids(input.questions()) }
      }
      if (message.type !== "pendingPromptsReconciled" || check?.requestId !== message.requestId) return
      const { permissions, questions } = check
      check = undefined
      // 回复只处理发起查询前已知的卡片。查询期间插入的新卡片等待下一次对账。
      if (message.permissionIDs) {
        const pending = new Set(message.permissionIDs)
        for (const id of permissions) if (!pending.has(id)) input.permissionResolved(id)
      }
      if (message.questionIDs) {
        const pending = new Set(message.questionIDs)
        for (const id of questions) if (!pending.has(id)) input.questionResolved(id)
      }
    },
  }
}
