import type { ReviewCommentData } from "./review-comments"
import type { DraftTraceKind } from "./conversation-trace"
import type { TextSelection } from "./text-selections"

export type ChatSurfaceKind = "sidebar" | "main-editor"

export type SessionSurfaceKey = { kind: "session"; id: string } | { kind: "draft"; id: string }

export type SessionSurfacePhase = "sidebar" | "opening-main" | "main" | "returning-sidebar" | "restoring" | "deleted"

export type SessionOwnershipToken = {
  generation: string
  surfaceId: string
  epoch: number
}

export type SessionSurfaceCredential = {
  key: SessionSurfaceKey
  token: SessionOwnershipToken
}

export type DraftReceiptIdentity = SessionSurfaceCredential & {
  clientSeq: number
  operationId: string
  draftKind: DraftTraceKind
}

export function sameSessionOwner(left: SessionOwnershipToken | undefined, right: SessionOwnershipToken | undefined) {
  return !!left && !!right && left.generation === right.generation && left.surfaceId === right.surfaceId && left.epoch === right.epoch
}

export type SessionSurfaceMutationRejectionReason =
  | "target-mismatch"
  | "invalid-token"
  | "storage-maintenance"

export type SessionSurfaceImage = {
  id: string
  filename: string
  mime: string
  dataUrl: string
  sha256?: string
}

export type SessionSurfaceDraftContent = {
  boxId: string
  text: string
  reviewComments: ReviewCommentData[]
  images: SessionSurfaceImage[]
  references: string[]
  workspaceFolders?: string[]
  pastChats?: Array<{ id: string; title: string; updated: number; token: string }>
  selections?: TextSelection[]
  inputScrollTop: number
  selection?: {
    providerID: string
    modelID: string
    agent?: string
    variant?: string
    override?: boolean
  }

}

export type SessionSurfaceDraft = {
  schemaVersion: 1
  missingAttachments?: boolean
  legacyUnowned?: boolean
  key: SessionSurfaceKey
  revision: number
  updatedAt: number
  restoreId?: string
  content: SessionSurfaceDraftContent
}

export type SubmissionView = { messageID: string; state: "sending" | "checking" | "recover" | "stopping" | "reserved" | "parked"; canRestore?: boolean }
export type SubmissionResult = "saved" | "failed" | "stopped" | "legacy-stop" | "stop-unavailable"

export function hasDraftContent(content: SessionSurfaceDraftContent) {
  return !!(content.text || content.images.length || content.reviewComments.length || content.references.length ||
    content.pastChats?.length || content.selections?.length)
}

function equalValue(left: unknown, right: unknown): boolean {
  if (left === right) return true
  if (!left || !right || typeof left !== "object" || typeof right !== "object") return false
  if (Array.isArray(left)) return Array.isArray(right) && left.length === right.length &&
    left.every((value, i) => equalValue(value, right[i]))
  if (Array.isArray(right)) return false
  const a = left as Record<string, unknown>
  const b = right as Record<string, unknown>
  return Object.keys(a).every((key) => equalValue(a[key], b[key])) &&
    Object.keys(b).every((key) => a[key] !== undefined || b[key] === undefined)
}

/** 滚动位置是视图状态，变化时不生成下一份待发送内容。 */
export function sameSubmissionDraft(left: SessionSurfaceDraftContent, right: SessionSurfaceDraftContent, verifiedImages = false) {
  const { images: a, inputScrollTop: _left, ...before } = left
  const { images: b, inputScrollTop: _right, ...after } = right
  return equalValue(before, after) && a.length === b.length && a.every((image, i) => {
    const other = b[i]!
    return image.id === other.id && image.filename === other.filename && image.mime === other.mime &&
      (verifiedImages && image.sha256 && other.sha256 ? image.sha256 === other.sha256 : image.dataUrl === other.dataUrl)
  })
}

export type SessionSurfaceState = {
  key: SessionSurfaceKey
  phase: SessionSurfacePhase
  ownerSurfaceId?: string
  token?: SessionOwnershipToken
  draftRevision: number
  title?: string
  directory?: string
  storageMaintenance?: boolean
}

export type MainEditorPanelStateV1 = {
  sessionSurfaceVersion: 1
  enterpriseAccountScope?: string
  key: SessionSurfaceKey
  directory?: string
  title?: string
  draftRevision: number
}

export type SessionSurfaceWebviewMessage =
  | {
      type: "sessionSurface.active"
      key: SessionSurfaceKey
      operationId?: string
      knownDraft?: { generation: string; revision: number }
    }
  | { type: "sessionSurface.ready"; key: SessionSurfaceKey; draftRevision: number; ownershipEpoch?: number }
  | { type: "sessionSurface.openMain"; key: SessionSurfaceKey }
  | { type: "sessionSurface.returnToSidebar"; key: SessionSurfaceKey }
  | { type: "sessionSurface.focusOwner"; key: SessionSurfaceKey }
  | {
      type: "sessionSurface.draft.update"
      key: SessionSurfaceKey
      clientSeq: number
      operationId?: string
      submissionId?: string
      seenRestoreId?: string
      token?: SessionOwnershipToken
      content: SessionSurfaceDraftContent
    }
  | {
      type: "sessionSurface.draft.flush"
      key: SessionSurfaceKey
      clientSeq: number
      operationId?: string
      observesWrite?: boolean
      token?: SessionOwnershipToken
    }
  | ({ type: "sessionSurface.draft.check" } & DraftReceiptIdentity)
  | { type: "sessionSurface.draft.flushFailed"; key: SessionSurfaceKey }
  | { type: "sessionSurface.submission.restore"; key: SessionSurfaceKey; messageID: string; revision: number; operationId: string; token?: SessionOwnershipToken }
  | { type: "sessionSurface.submission.abandon"; key: SessionSurfaceKey; messageID: string; token?: SessionOwnershipToken }

export type SessionSurfaceExtensionMessage =
  | {
      type: "sessionSurface.bootstrap"
      surfaceId: string
      kind: ChatSurfaceKind
      pinnedKey?: SessionSurfaceKey
    }
  | { type: "sessionSurface.state"; state: SessionSurfaceState }
  | {
      type: "sessionSurface.binding"
      operationId: string
      generation: string
      state: SessionSurfaceState
      draft?: SessionSurfaceDraft
    }
  | { type: "sessionSurface.bindingFailed"; operationId: string; key: SessionSurfaceKey }
  | { type: "sessionSurface.select"; key: SessionSurfaceKey }
  | { type: "sessionSurface.draft.flushRequested"; key: SessionSurfaceKey }
  | { type: "sessionSurface.draft.snapshot"; draft: SessionSurfaceDraft }
  | ({ type: "sessionSurface.draft.checked"; revision?: number } & DraftReceiptIdentity)
  | { type: "sessionSurface.draft.saving"; key: SessionSurfaceKey; clientSeq: number; operationId: string; draftKind: "write" }
  | { type: "sessionSurface.submissions"; key: SessionSurfaceKey; entries: SubmissionView[] }
  | { type: "sessionSurface.submissionResolved"; key: SessionSurfaceKey; messageID?: string; result: SubmissionResult }
  | { type: "sessionSurface.submission.restored"; key: SessionSurfaceKey; operationId: string; restored: boolean }
  | {
      type: "sessionSurface.draft.ack"
      key: SessionSurfaceKey
      clientSeq: number
      operationId?: string
      token?: SessionOwnershipToken
      draftKind?: DraftTraceKind
      revision: number
    }
  | {
      type: "sessionSurface.draft.rejected"
      key: SessionSurfaceKey
      clientSeq: number
      operationId?: string
      draftKind?: DraftTraceKind
      state: SessionSurfaceState
    }
  | {
      type: "sessionSurface.mutationRejected"
      key: SessionSurfaceKey
      state: SessionSurfaceState
      mutationType: string
      messageID?: string
      reason: SessionSurfaceMutationRejectionReason
    }

const SESSION_SURFACE_MUTATIONS = new Set([
  "sendMessage",
  "sendCommand",
  "importAndSend",
  "createSession",
  "abort",
  "stopSubmission",
  "compact",
  "revertSession",
  "turnChangesMutate",
  "unrevertSession",
  "deleteMessage",
  "permissionResponse",
  "questionReply",
  "questionReject",
  "sessionCostAlertResponse",
  "suggestionAccept",
  "suggestionDismiss",
  "forkSession",
  "sidebar.forkSession",
  "toggleSandbox",
  "setSandboxDefault",
  "setWorkStyle",
  "setDocumentAgentScope",
  "persistModelSelection",
  "clearModelSelection",
  "persistVariant",
])

export function isSessionSurfaceMutation(value: unknown): value is string {
  return typeof value === "string" && SESSION_SURFACE_MUTATIONS.has(value)
}

export function sessionSurfaceKey(value: SessionSurfaceKey): string {
  return `${value.kind}:${value.id}`
}

export function sameSessionSurfaceKey(left: SessionSurfaceKey | undefined, right: SessionSurfaceKey | undefined) {
  return left?.kind === right?.kind && left?.id === right?.id
}

export function isSessionSurfaceWebviewMessage(value: unknown): value is SessionSurfaceWebviewMessage {
  return Boolean(
    value &&
      typeof value === "object" &&
      "type" in value &&
      typeof value.type === "string" &&
      value.type.startsWith("sessionSurface."),
  )
}
