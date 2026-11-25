export const conversationTracePendingLimit = 128

export const conversationStages = [
  "side-open",
  "side-input-ready",
  "side-bound",
  "side-send",
  "switch-click",
  "switch-input-queue",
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
  "send-input-queue",
  "send-transcription",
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
  "send-outcome",
  "send-outcome-wait",
  "send-receipt",
  "send-receipt-delivery",
  "send-pending",
  "send-prepared",
  "host-preparation",
  "checkpoint-wait",
  "session-prepare",
  "sandbox-wait",
  "before-prompt",
  "requirements-wait",
  "editor-context",
  "terminal-context-ended",
  "git-context-ended",
  "terminal-context-start",
  "git-context-start",
  "terminal-context-read",
  "git-context-read",
  "send-abandoned",
  "send-received",
  "send-accepted",
  "send-failed",
  "send-cli-start",
  "send-cli-retry",
  "send-cli-backoff",
  "prompt-http-received",
  "prompt-http-handled",
  "prompt-http-wait",
  "prompt-http-result",
  "prompt-user-observed",
  "prompt-intake",
  "prompt-confirmation-wait",
  "prompt-stopped",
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
  "settings-open",
  "settings-panel-created",
  "settings-webview-ready",
  "settings-auth-ready",
  "settings-mounted",
  "settings-first-input",
  "ldap-input-mounted",
  "ldap-input-unmounted",
  "ldap-input-pointer",
  "ldap-input-focus",
  "ldap-input-blur",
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
