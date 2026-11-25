import type { Setter } from "solid-js"
import { showToast } from "@chipmate/chipmate-ui/toast"
import type { PermissionRequest, QuestionRequest, SuggestionRequest, WebviewMessage } from "../types/messages"
import type { createCostAlertHandler } from "./cost-alert"

export function showStopOptions(title: string, label: string, stopAll?: () => void) {
  showToast({ variant: "default", title, actions: stopAll && [{ label, onClick: stopAll }] })
}

/** 提问、审批与建议共用原有回传协议，正文缓存释放不触碰这些状态。 */
export function createSessionPromptActions(input: {
  permissions: () => PermissionRequest[]
  questions: () => QuestionRequest[]
  suggestions: () => SuggestionRequest[]
  currentSessionID: () => string | undefined
  setRespondingPermissions: Setter<Set<string>>
  setQuestionErrors: Setter<Set<string>>
  setSuggestionErrors: Setter<Set<string>>
  setRespondingSuggestions: Setter<Set<string>>
  postMessage: (message: WebviewMessage) => void
  cah: Pick<ReturnType<typeof createCostAlertHandler>, "reply" | "close">
}) {
  function respondToPermission(
    permissionId: string,
    response: "once" | "always" | "reject",
    approvedAlways: string[],
    deniedAlways: string[],
  ) {
    // Resolve sessionID from the stored permission request
    const permission = input.permissions().find((p) => p.id === permissionId)
    const sessionID = permission?.sessionID ?? input.currentSessionID() ?? ""

    // Mark as responding so the UI disables the buttons.
    // The permission is removed when the server confirms via permission.replied SSE.
    input.setRespondingPermissions((prev) => new Set(prev).add(permissionId))

    input.postMessage({
      type: "permissionResponse",
      permissionId,
      sessionID,
      response,
      approvedAlways,
      deniedAlways,
      ...(permission?.toolName === "send_message_to_thread" && { interactive: true }),
    })
  }

  function clearQuestionError(requestID: string) {
    input.setQuestionErrors((prev) => {
      if (!prev.has(requestID)) return prev
      const next = new Set(prev)
      next.delete(requestID)
      return next
    })
  }

  function clearSuggestionError(requestID: string) {
    input.setSuggestionErrors((prev) => {
      if (!prev.has(requestID)) return prev
      const next = new Set(prev)
      next.delete(requestID)
      return next
    })
  }

  function replyToQuestion(requestID: string, answers: string[][]) {
    clearQuestionError(requestID)
    const question = input.questions().find((item) => item.id === requestID)
    const sessionID = question?.sessionID ?? input.currentSessionID() ?? ""
    if (input.cah.reply(requestID, "continue")) return
    input.postMessage({
      type: "questionReply",
      requestID,
      sessionID,
      answers,
    })
  }

  function dismissQuestion(requestID: string) {
    input.questions().find((item) => item.id === requestID)?.dismissResponse === "continue"
      ? replyToQuestion(requestID, [])
      : rejectQuestion(requestID)
  }

  function closeQuestion(id: string) {
    input.cah.close(id, dismissQuestion)
  }
  function rejectQuestion(requestID: string) {
    clearQuestionError(requestID)
    const question = input.questions().find((item) => item.id === requestID)
    const sessionID = question?.sessionID ?? input.currentSessionID() ?? ""
    if (input.cah.reply(requestID, "stop")) return
    input.postMessage({
      type: "questionReject",
      requestID,
      sessionID,
    })
  }

  function acceptSuggestion(requestID: string, index: number) {
    clearSuggestionError(requestID)
    input.setRespondingSuggestions((prev) => new Set(prev).add(requestID))
    const sid = input.suggestions().find((s) => s.id === requestID)?.sessionID ?? input.currentSessionID() ?? ""
    input.postMessage({
      type: "suggestionAccept",
      requestID,
      sessionID: sid,
      index,
    })
  }

  function dismissSuggestion(requestID: string) {
    clearSuggestionError(requestID)
    input.setRespondingSuggestions((prev) => new Set(prev).add(requestID))
    const sid = input.suggestions().find((s) => s.id === requestID)?.sessionID ?? input.currentSessionID() ?? ""
    input.postMessage({
      type: "suggestionDismiss",
      requestID,
      sessionID: sid,
    })
  }

  return { respondToPermission, replyToQuestion, dismissQuestion, closeQuestion, rejectQuestion, acceptSuggestion, dismissSuggestion }
}
