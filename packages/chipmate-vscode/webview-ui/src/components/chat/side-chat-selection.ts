import { createEffect, createSignal, onCleanup } from "solid-js"
import { sameSessionOwner, type SessionOwnershipToken } from "../../../../src/shared/session-surface"
import type { TextSelection } from "../../../../src/shared/text-selections"
import { useSessionSurface } from "../../context/session-surface"
import { useVSCode } from "../../context/vscode"

export function selectedReply(container: HTMLElement) {
  const selection = window.getSelection()
  if (!selection || selection.isCollapsed || selection.rangeCount !== 1) return
  const anchor = selection.anchorNode
  const element = anchor instanceof Element ? anchor : anchor?.parentElement
  const message = element?.closest('[data-message-role="assistant"]')
  if (!message || !container.contains(message) || !message.contains(selection.focusNode)) return
  const text = selection.toString().trim().slice(0, 4_000)
  if (text) return { message, text, range: selection.getRangeAt(0) }
}

// 跨段选区可能包含整行的空白矩形，只命中指针所在文本节点实际被选中的字形。
function clickedSelection(range: Range, event: MouseEvent) {
  const { clientX, clientY } = event
  const node = document.caretRangeFromPoint(clientX, clientY)?.startContainer
  if (!(node instanceof Text) || !range.intersectsNode(node)) return false
  const line = document.createRange()
  line.setStart(node, node === range.startContainer ? range.startOffset : 0)
  line.setEnd(node, node === range.endContainer ? range.endOffset : node.length)
  return Array.from(line.getClientRects()).some((rect) =>
    rect.width > 0 && rect.left <= clientX && clientX <= rect.right && rect.top <= clientY && clientY <= rect.bottom,
  )
}

type MenuSelection = {
  requestID: string
  sessionID: string
  token: SessionOwnershipToken
  text: string
  container: HTMLElement
  annotation?: TextSelection
}
export type PrepareSelectionMenu = (container: HTMLElement, event: MouseEvent, annotation?: TextSelection) => boolean

export function createSideChatMenu(sessionID: () => string | undefined, open: (text: string) => void, add: (value: TextSelection) => void): PrepareSelectionMenu {
  const surface = useSessionSurface()
  const vscode = useVSCode()
  const [pending, setPending] = createSignal<MenuSelection>()
  function clear() {
    pending()?.container.removeAttribute("data-vscode-context")
    setPending(undefined)
  }
  function current(request: MenuSelection) {
    const key = surface.activeKey()
    return sessionID() === request.sessionID && key?.kind === "session" && key.id === request.sessionID &&
      sameSessionOwner(request.token, surface.state()?.token)
  }
  createEffect(() => {
    const request = pending()
    if (request && !current(request)) clear()
  })
  onCleanup(clear)
  onCleanup(vscode.onMessage((message) => {
    const request = pending()
    if (message.type !== "sideChat.openSelection" && message.type !== "sideChat.addSelection") return
    if (!request || message.requestID !== request.requestID) return
    clear()
    if (!current(request)) return
    if (message.type === "sideChat.openSelection") open(request.text)
    else if (request.annotation) add(request.annotation)
  }))
  return (container, event, annotation) => {
    clear()
    const id = sessionID()
    const token = surface.state()?.token
    const key = surface.activeKey()
    if (!id || !token || key?.kind !== "session" || key.id !== id) return false
    const reply = selectedReply(container)
    if (!reply || !(event.target instanceof Element) || !reply.message.contains(event.target) ||
      !clickedSelection(reply.range, event)) return false
    const requestID = crypto.randomUUID()
    setPending({ requestID, sessionID: id, token, text: reply.text, container, annotation })
    // VS Code 在事件冒泡到窗口时读取上下文。选中的原文仅保存在发起操作的聊天界面。
    container.dataset.vscodeContext = JSON.stringify({
      chipmateSideChatSurfaceID: token.surfaceId,
      chipmateSideChatRequestID: requestID,
      ...(annotation && { chipmateCanAddSelection: true }),
    })
    return true
  }
}
