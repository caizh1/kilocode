import type { TextSelection } from "../../../../src/shared/text-selections"
import { scanScope } from "./transcript-search-highlight"

export function selectedAnswer(root: HTMLElement, target: EventTarget | null): TextSelection | undefined {
  const selection = root.ownerDocument.getSelection()
  if (!selection || selection.isCollapsed || selection.rangeCount !== 1 || !(target instanceof Element)) return
  const body = target.closest<HTMLElement>('[data-slot="text-part-body"]')
  const row = body?.closest<HTMLElement>('[data-row="assistant"]')
  const part = body?.closest<HTMLElement>('[data-part-type="text"]')
  const range = selection.getRangeAt(0)
  if (!body || !row || !part || !root.contains(body)) return
  if (!body.contains(range.startContainer) || !body.contains(range.endContainer)) return
  const text = selection.toString()
  if (!text.trim() || !row.dataset.sessionId || !row.dataset.message || !part.dataset.partId) return
  const prefix = range.cloneRange()
  prefix.selectNodeContents(body)
  prefix.setEnd(range.startContainer, range.startOffset)
  return {
    id: crypto.randomUUID(),
    text,
    sessionID: row.dataset.sessionId,
    messageID: row.dataset.message,
    partID: part.dataset.partId,
    offset: prefix.toString().length,
  }
}

export function revealSelection(root: HTMLElement, selection: TextSelection): boolean {
  const part = root.querySelector<HTMLElement>(
    `[data-message="${CSS.escape(selection.messageID)}"] [data-part-id="${CSS.escape(selection.partID)}"] [data-slot="text-part-body"]`,
  )
  if (!part) return false
  const pattern = selection.text
    .split(/\s+/)
    .map((word) => word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
    .join("\\s*")
  const matches = scanScope(part, new RegExp(pattern, "gu"))
  const range = matches.reduce<Range | undefined>((nearest, candidate) => {
    if (!nearest) return candidate
    const offset = (range: Range) => {
      const prefix = range.cloneRange()
      prefix.selectNodeContents(part)
      prefix.setEnd(range.startContainer, range.startOffset)
      return Math.abs(prefix.toString().length - selection.offset)
    }
    return offset(candidate) < offset(nearest) ? candidate : nearest
  }, undefined)
  if (!range) return false
  const current = root.ownerDocument.getSelection()
  current?.removeAllRanges()
  current?.addRange(range)
  const node = range.startContainer.parentElement
  node?.scrollIntoView({ block: "center" })
  return true
}
