import type { TextSelection } from "../../../src/shared/text-selections"
import type { ReviewComment, SessionSearchItem } from "../types/messages"
import type { ImageAttachment } from "../hooks/useImageAttachments"
import { pendingDraftKey, sessionDraftKey } from "./prompt-drafts"

export function createDraftStore() {
  const drafts = new Map<string, string>()
  const selectionDrafts = new Map<string, TextSelection[]>()
  const reviewDrafts = new Map<string, ReviewComment[]>()
  const imageDrafts = new Map<string, ImageAttachment[]>()
  const pastChatDrafts = new Map<string, SessionSearchItem[]>()
  const scrollDrafts = new Map<string, number>()
  const discarded = new Set<string>()
  const discardedSessions = new Set<string>()
  const sending = new Set<string>()

  function savePromptDraft(
    key: string,
    text: string,
    comments: ReviewComment[],
    images: ImageAttachment[],
    scroll = 0,
    selections?: TextSelection[],
  ) {
    if (selections !== undefined) {
      if (selections.length) selectionDrafts.set(key, selections)
      else selectionDrafts.delete(key)
    }
    if (text) drafts.set(key, text)
    else drafts.delete(key)
    if (comments.length > 0) reviewDrafts.set(key, comments)
    else reviewDrafts.delete(key)
    if (images.length > 0) imageDrafts.set(key, images)
    else imageDrafts.delete(key)
    if (text || comments.length > 0 || images.length > 0 || selectionDrafts.get(key)?.length) scrollDrafts.set(key, scroll)
    else scrollDrafts.delete(key)
  }

  function remove(raw: string | undefined) {
    if (!raw) return
    const suffix = `:${raw}`
    for (const map of [drafts, reviewDrafts, imageDrafts, scrollDrafts, selectionDrafts, pastChatDrafts]) {
      for (const key of map.keys()) {
        if (typeof key === "string" && key.endsWith(suffix)) map.delete(key)
      }
    }
  }

  function deleteDraftsForSession(id: string) {
    if (!id) return
    remove(sessionDraftKey(id))
    remove(pendingDraftKey(id))
    discardedSessions.delete(id)
  }

  function discardPendingDraft(id: string) {
    const key = pendingDraftKey(id)
    if (!key) return
    remove(key)
    discarded.add(id)
  }

  function deletePendingDraft(id: string) {
    remove(pendingDraftKey(id))
  }

  function isPendingDraftDiscarded(id: string): boolean {
    return discarded.has(id)
  }

  function clearPendingDraftDiscarded(id: string) {
    discarded.delete(id)
  }

  function promotePendingDraftDiscard(id: string, sessionID: string): boolean {
    if (!discarded.delete(id)) return false
    discardedSessions.add(sessionID)
    return true
  }

  function isSessionDraftDiscarded(id: string): boolean {
    return discardedSessions.has(id)
  }

  function clearSessionDraftDiscarded(id: string) {
    discardedSessions.delete(id)
  }

  function beginPendingSend(id: string) {
    sending.add(id)
  }

  function finishPendingSend(id: string) {
    sending.delete(id)
  }

  function isPendingSend(id: string): boolean {
    return sending.has(id)
  }

  return {
    drafts,
    selectionDrafts,
    reviewDrafts,
    imageDrafts,
    pastChatDrafts,
    scrollDrafts,
    savePromptDraft,
    deleteDraftsForSession,
    discardPendingDraft,
    deletePendingDraft,
    isPendingDraftDiscarded,
    clearPendingDraftDiscarded,
    promotePendingDraftDiscard,
    isSessionDraftDiscarded,
    clearSessionDraftDiscarded,
    beginPendingSend,
    finishPendingSend,
    isPendingSend,
  }
}
