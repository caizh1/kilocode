export const conversationStages = [
  "side-open",
  "side-input-ready",
  "side-bound",
  "side-send",
  "switch-click",
  "switch-save-skipped",
  "switch-skipped",
  "switch-save-failed",
  "switch-request",
  "binding-received",
  "binding-queue",
  "binding-delivery",
  "binding-cache-hit",
  "binding-loaded",
  "binding-failed",
  "binding-applied",
  "input-ready",
  "first-input",
  "switch-superseded",
  "send-click",
  "send-duplicates",
  "draft-skipped",
  "draft-request",
  "draft-received",
  "draft-queue",
  "draft-write",
  "draft-linked-write",
  "draft-ack",
  "draft-rejected",
  "draft-delivery",
  "draft-consumed",
  "draft-timeout",
  "send-posted",
  "send-abandoned",
  "send-received",
  "send-accepted",
  "send-failed",
  "send-cli-start",
  "send-cli-retry",
  "command-received",
  "command-replay",
  "command-result",
  "cli-received",
  "user-created",
  "assistant-linked",
  "child-linked",
  "queue-enter",
  "queue-start",
  "queue-finished",
  "provider-start",
  "provider-headers",
  "provider-first-byte",
  "provider-first-content",
  "provider-finished",
  "provider-failed",
  "stream-received",
  "stream-rendered",
  "stream-visibility",
  "stream-finished",
  "stream-interrupted",
  "cancel-request",
  "cancel-received",
  "cli-cancel-received",
  "cli-cancel-result",
  "cancel-result",
  "connection",
  "reconcile-start",
  "reconcile-end",
  "host-start",
  "webview-stall",
  "host-stall",
  "host-event-loop",
  "resize-observer",
  "trace-gap",
] as const

export type ConversationStage = (typeof conversationStages)[number]
export type DraftTraceKind = "write" | "barrier"
export type StreamVisibility = "visible" | "background" | "hidden" | "unknown"

export interface ConversationTrace {
  stage: ConversationStage
  operationId?: string
  sessionID?: string
  targetSessionID?: string
  messageID?: string
  parentID?: string
  requestId?: string
  resultMessageID?: string
  surfaceId?: string
  partID?: string
  draftKind?: DraftTraceKind
  observesWrite?: boolean
  streamEvidence?: "delta" | "snapshot"
  hasText?: boolean
  visibility?: StreamVisibility
  trigger?: "button" | "enter" | "voice" | "programmatic"
  clientSeq?: number
  revision?: number
  elapsed?: number
  count?: number
  attempt?: number
  result?: string
  role?: "user" | "assistant"
}

export type WebviewConversationTrace = ConversationTrace & { sequence: number; time: string }
export type WebviewTraceBatch = {
  type: "diagnostics.conversation"
  runId: string
  records: WebviewConversationTrace[]
  lostThrough?: number
  timeZone?: string
}

export type WebviewTraceAck = { type: "diagnostics.conversationAck"; runId: string; sequence: number }
