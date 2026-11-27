import { onCleanup } from "solid-js"
import { showToast } from "@chipmate/chipmate-ui/toast"
import { useLanguage } from "../../context/language"
import { useSession } from "../../context/session"
import { useSessionSurface } from "../../context/session-surface"
import { useVSCode } from "../../context/vscode"

export function createSideChatPrompt(sessionID: () => string | undefined, draft: () => string, clear: () => void) {
  const language = useLanguage()
  const session = useSession()
  const surface = useSessionSurface()
  const vscode = useVSCode()
  onCleanup(vscode.onMessage((message) => {
    if (message.type === "sideChat.opened" && message.sessionID === sessionID() && message.commandText === draft().trim()) {
      clear()
    }
  }))

  return (text: string) => {
    const command = /^\/side(?:\s+([\s\S]*))?$/.exec(text)
    if (!command) return false
    const id = session.currentSessionID()
    if (id && surface.canMutate()) {
      vscode.postMessage({ type: "sideChat.open", sessionID: id, question: command[1]?.trim(), commandText: text })
    } else {
      showToast({ variant: "default", title: language.t("chat.side.commandNeedsSession") })
    }
    return true
  }
}

export function restoreSideChatCursor(
  field: HTMLTextAreaElement,
  state: { focused?: boolean; selectionStart?: number; selectionEnd?: number },
) {
  if (state.focused) field.focus()
  if (state.selectionStart !== undefined) {
    field.setSelectionRange(state.selectionStart, state.selectionEnd ?? state.selectionStart)
  }
}
