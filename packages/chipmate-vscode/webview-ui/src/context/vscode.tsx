import { createConversationRecorder } from "./conversation-trace"
import type { ConversationTrace, WebviewTraceAck } from "../../../src/shared/conversation-trace"
/**
 * VS Code API context provider
 * Provides access to the VS Code webview API for posting messages
 */

import { acquireAppearanceApi } from "../../appearance/api"
import { createContext, useContext, onCleanup, ParentComponent, createSignal } from "solid-js"
import type { VSCodeAPI, WebviewMessage, ExtensionMessage } from "../types/messages"
import { isSessionSurfaceMutation, type SessionSurfaceCredential } from "../../../src/shared/session-surface"
import type { PartUpdatedMessage } from "../types/messages"

// Get the VS Code API (only available in webview context)
let vscodeApi: VSCodeAPI | undefined

export function getVSCodeAPI(): VSCodeAPI {
  if (!vscodeApi) {
    // In VS Code webview, acquireVsCodeApi is available globally
    if (typeof acquireVsCodeApi === "function") {
      vscodeApi = acquireAppearanceApi() as VSCodeAPI
      const report = (event: "error" | "rejection" | "message-error", value: unknown) => { const error = value instanceof Error ? value : undefined; vscodeApi?.postMessage({ type: "diagnostics.event", event, message: String(error?.message ?? value).slice(0, 8192), stack: error?.stack?.slice(0, 8192) }) }
      window.addEventListener("error", (event) => report("error", event.error ?? event.message))
      window.addEventListener("unhandledrejection", (event) => report("rejection", event.reason))
      window.addEventListener("messageerror", () => report("message-error", "Webview 消息解码失败"))
    } else {
      // Mock for development/testing outside VS Code
      console.warn("[ChipMate New] Running outside VS Code, using mock API")
      vscodeApi = {
        postMessage: (msg) => console.log("[ChipMate New] Mock postMessage:", msg),
        getState: () => undefined,
        setState: () => {},
      }
    }
  }
  return vscodeApi
}

// Context value type
interface VSCodeContextValue {
  trace: (record: ConversationTrace) => void
  hasConversationText: (id: string) => boolean
  conversationVisible: () => boolean
  traceConversationFrame: (record: ConversationTrace & { messageID: string }) => void
  postMessage: (message: WebviewMessage) => void
  onMessage: (handler: (message: ExtensionMessage) => void) => () => void
  getState: <T>() => T | undefined
  setState: <T>(state: T) => void
  setSessionSurfaceCredential: (credential?: SessionSurfaceCredential) => void
  getModelSelectorExpanded: () => boolean
  setModelSelectorExpanded: (value: boolean) => void
}

const VSCodeContext = createContext<VSCodeContextValue>()

export const VSCodeProvider: ParentComponent = (props) => {
  const api = getVSCodeAPI()
  const conversation = createConversationRecorder({ getState: () => api.getState(), setState: (state) => api.setState(state), postMessage: (message) => api.postMessage(message as unknown as WebviewMessage) })
  const handlers = new Set<(message: ExtensionMessage) => void>()
  const receivedText = new Map<string, "received" | "hidden" | "rendered">()
  const [conversationVisible, setConversationVisible] = createSignal(!document.hidden)
  const visibility = () => setConversationVisible(!document.hidden)
  const rememberText = (id: string, status: "received" | "hidden" | "rendered") => {
    receivedText.set(id, status)
    if (receivedText.size > 512) receivedText.delete(receivedText.keys().next().value!)
  }
  const receiveText = (update: PartUpdatedMessage) => {
    if (receivedText.has(update.messageID) || update.part.type !== "text" || !update.part.text?.trim()) return
    rememberText(update.messageID, "received")
  }
  let sessionSurfaceCredential: SessionSurfaceCredential | undefined

  // Model-selector expand/collapse preference. Stored in extension globalState
  // so it is shared across webviews (sidebar + agent-manager panel); a local
  // signal mirrors it for synchronous reads.
  const [expanded, setExpanded] = createSignal(true)

  // Listen for messages from the extension
  const messageListener = (event: MessageEvent) => {
    const message = event.data as ExtensionMessage | WebviewTraceAck
    if (message?.type === "diagnostics.conversationAck") {
      conversation.acknowledge(message)
      return
    }
    if (message.type === "partUpdated") receiveText(message)
    if (message.type === "partsUpdated") for (const update of message.updates) receiveText(update)
    handlers.forEach((handler) => handler(message))
    if (message.type === "messagesLoaded" && message.mode === "reconcile") conversation.record({
      stage: "reconcile-end", sessionID: message.sessionID, count: message.messages.length, result: "界面已处理历史快照",
    })
  }

  window.addEventListener("message", messageListener)
  document.addEventListener("visibilitychange", visibility)
  handlers.add((message) => {
    if (message?.type === "modelSelectorExpandedLoaded") setExpanded(message.value)
  })
  api.postMessage({ type: "requestModelSelectorExpanded" })

  onCleanup(() => {
    window.removeEventListener("message", messageListener)
    document.removeEventListener("visibilitychange", visibility)
    handlers.clear()
    conversation.dispose()
  })

  const value: VSCodeContextValue = {
    trace: conversation.record,
    hasConversationText: (id) => receivedText.has(id),
    conversationVisible,
    traceConversationFrame: (record) => {
      const before = receivedText.get(record.messageID)
      const status = record.stage === "stream-rendered" ? "rendered" : "hidden"
      if (before === "rendered" || before === status) return
      rememberText(record.messageID, status)
      conversation.record(record)
    },
    postMessage: (message: WebviewMessage) => {
      if ("operationId" in message && typeof message.operationId === "string" &&
          ["sendMessage", "sendCommand", "importAndSend", "importAndSendCommand", "abort"].includes(message.type)) {
        conversation.record({
          stage: message.type === "abort" ? "cancel-request" : "send-posted", operationId: message.operationId,
          sessionID: "sessionID" in message ? message.sessionID : undefined,
          messageID: "messageID" in message ? message.messageID : undefined,
        })
      }
      const token = isSessionSurfaceMutation(message.type) ? sessionSurfaceCredential?.token : undefined
      api.postMessage(token ? ({ ...message, sessionSurfaceToken: token } as unknown as WebviewMessage) : message)
    },
    onMessage: (handler: (message: ExtensionMessage) => void) => {
      handlers.add(handler)
      return () => handlers.delete(handler)
    },
    getState: <T,>() => api.getState() as T | undefined,
    setState: <T,>(state: T) => api.setState(state),
    setSessionSurfaceCredential: (credential) => {
      sessionSurfaceCredential = credential
    },
    getModelSelectorExpanded: expanded,
    setModelSelectorExpanded: (value: boolean) => {
      setExpanded(value)
      api.postMessage({ type: "persistModelSelectorExpanded", value })
    },
  }

  return <VSCodeContext.Provider value={value}>{props.children}</VSCodeContext.Provider>
}

export function useVSCode(): VSCodeContextValue {
  const context = useContext(VSCodeContext)
  if (!context) {
    throw new Error("useVSCode must be used within a VSCodeProvider")
  }
  return context
}
