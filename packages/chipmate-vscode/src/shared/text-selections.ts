import { partReview, reviewBody, type ReviewMessageData } from "./review-comments"

export interface TextSelection {
  id: string
  text: string
  sessionID: string
  messageID: string
  partID: string
  offset: number
  created?: number
}

export function selectionPrefix(selections: TextSelection[]): string {
  return selections
    .map(
      (selection, index) =>
        `## 引用片段 ${index + 1}\n${selection.text
          .split("\n")
          .map((line) => `> ${line}`)
          .join("\n")}`,
    )
    .join("\n\n")
}

export function selectionMessage(text: string, selections: TextSelection[]): string {
  if (!selections.length) return text
  return [selectionPrefix(selections), text].filter(Boolean).join("\n\n")
}

export function parseSelections(value: unknown): TextSelection[] | undefined {
  if (!Array.isArray(value) || value.length === 0) return undefined
  const selections: TextSelection[] = []
  for (const item of value) {
    if (!item || typeof item !== "object") return undefined
    if ([item.id, item.sessionID, item.messageID, item.partID].some((value) => typeof value !== "string" || !value))
      return undefined
    if (typeof item.text !== "string" || !item.text.trim()) return undefined
    if (!Number.isSafeInteger(item.offset) || item.offset < 0) return undefined
    if (item.created !== undefined && (typeof item.created !== "number" || !Number.isFinite(item.created)))
      return undefined
    selections.push({
      id: item.id,
      text: item.text,
      sessionID: item.sessionID,
      messageID: item.messageID,
      partID: item.partID,
      offset: item.offset,
      ...(item.created === undefined ? {} : { created: item.created }),
    })
  }
  return selections
}

export function selectionBody(selections: TextSelection[], content: string): string | undefined {
  const prefix = selectionPrefix(selections)
  if (content === prefix) return ""
  if (content.startsWith(`${prefix}\n\n`)) return content.slice(prefix.length + 2)
  return undefined
}

export function validSelections(
  value: unknown,
  content: string,
  review?: ReviewMessageData,
): TextSelection[] | undefined {
  const selections = parseSelections(value)
  if (!selections) return undefined
  const body = review ? reviewBody(review, content) : content
  if (body === undefined || selectionBody(selections, body) === undefined) return undefined
  return selections
}

/** 同时剥离既有评审上下文与选中文字附件，保留用户输入正文。 */
export function selectedMessage(metadata: Record<string, unknown> | undefined, content: string) {
  const review = partReview(metadata, content)
  const body = review?.body ?? content
  const chipmate = metadata?.chipmate as Record<string, unknown> | undefined
  const selections = validSelections(chipmate?.selections, body)
  return { review, selections: selections ?? [], body: selections ? selectionBody(selections, body)! : body }
}

export function messageContextMetadata(review?: ReviewMessageData, selections?: TextSelection[]) {
  if (!review && !selections?.length) return undefined
  return { chipmate: { ...(review ? { review } : {}), ...(selections?.length ? { selections } : {}) } }
}
