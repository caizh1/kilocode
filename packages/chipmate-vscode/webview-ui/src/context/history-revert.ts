import { selectedMessage, selectionBody } from "../../../src/shared/text-selections"
import { onCleanup } from "solid-js"
import type { Part } from "../types/messages"
import { historyBytes, isHistoryMessage, SESSION_BODY_BUDGET } from "./history-budget"
import { historyBodyParts, readSearchBody } from "../components/chat/history-body-search"
import type { useVSCode } from "./vscode"
import { PROMPT_TEXT_LIMIT } from "../utils/prompt-limit"

/** 回退须恢复原始输入，不能把缓存中的折叠提示当成用户正文。 */
export async function restoreHistoryParts(input: {
  parts: Part[]; sessionID: string; messageID: string; signal: AbortSignal
  read: (partID: string, offset: number) => Promise<{ text: string; next: number | null }>
  list: (part: Part) => AsyncIterable<{ partID: string }>
}) {
  const parts: Part[] = []
  let bytes = 0
  for (const part of input.parts) {
    input.signal.throwIfAborted()
    if (part.type !== "text" || !part.metadata?.chipmateBody) {
      bytes += historyBytes(part)
      if (bytes > SESSION_BODY_BUDGET) throw new Error("原始输入过大，请按页查看或导出后缩小输入；尚未回退。")
      parts.push(part)
      continue
    }
    for await (const target of input.list(part)) {
      let offset: number | null = 0
      let text = ""
      while (offset !== null) {
        const chunk = await input.read(target.partID, offset)
        input.signal.throwIfAborted()
        bytes += chunk.text.length * 2
        if (bytes > SESSION_BODY_BUDGET) throw new Error("原始输入过大，请按页查看或导出后缩小输入；尚未回退。")
        text += chunk.text
        offset = chunk.next
      }
      parts.push({ ...JSON.parse(text), id: target.partID, sessionID: input.sessionID, messageID: input.messageID })
    }
  }
  const length = parts.reduce((size, part) => size + (part.type === "text" && !part.synthetic ? part.text.length : 0), 0)
  if (length > PROMPT_TEXT_LIMIT) throw new Error("原始输入超出编辑框容量，请按页查看或通过文件引用发送；尚未回退。")
  return parts
}

export function createHistoryRevert(input: {
  vscode: ReturnType<typeof useVSCode>; current: () => string | undefined; parts: (id: string) => Part[]
  submit: (sessionID: string, messageID: string, partID?: string) => void; error: (message: string) => void
}) {
  let pending: AbortController | undefined
  onCleanup(() => pending?.abort())
  return async (messageID: string, partID?: string) => {
    pending?.abort()
    const request = new AbortController()
    pending = request
    const sessionID = input.current()
    if (!sessionID) return
    try {
      const target = { sessionID, messageID }
      const parts = await restoreHistoryParts({
        ...target, parts: input.parts(messageID), signal: request.signal,
        read: (partID, offset) => readSearchBody(input.vscode, { ...target, partID }, offset, request.signal, "json"),
        list: (part) => historyBodyParts(input.vscode, { ...target, partID: part.id }, isHistoryMessage(part), request.signal),
      })
      if (request.signal.aborted || input.current() !== sessionID) return
      const text = parts.filter((part) => part.type === "text" && !part.synthetic).map((part) => {
        const value = part as Extract<Part, { type: "text" }>
        const parsed = selectedMessage(value.metadata, value.text)
        if (!parsed.selections.length) return value.text
        const prefix = parsed.review ? value.text.slice(0, value.text.length - parsed.review.body.length) : ""
        return prefix + selectionBody(parsed.selections, parsed.review?.body ?? value.text)
      }).join("")
      const files = parts.filter((part): part is Extract<Part, { type: "file" }> => part.type === "file")
      const paths = files.map((part) => part.source?.path).filter((path): path is string => !!path && !path.startsWith("session:"))
      const sessions = files.filter((part) => part.url.startsWith("session:")).map((part) => ({ id: part.url.slice("session:".length), title: part.source?.text?.value.replace(/^@/, "") ?? part.filename ?? part.url, updated: 0 }))
      const selections = parts.flatMap((part) => part.type === "text" ? selectedMessage(part.metadata, part.text).selections : [])
      if (text) window.postMessage({ type: "setChatBoxMessage", text, paths, sessions, selections }, "*")
      input.submit(sessionID, messageID, partID)
    } catch (error) {
      if (!request.signal.aborted) input.error(error instanceof Error ? error.message : String(error))
    }
  }
}
