export type ForgeConnection = {
  id: string
  origin: string
  account: string
  accountID: number
  checkedAt: number
  status: "connected" | "credentials_required" | "invalid" | "unavailable"
  error?: string
}
export type ForgeCapabilities = {
  read: "available" | "unavailable" | "unknown"
  push: "available" | "unavailable" | "unknown"
  comment: "available" | "unavailable" | "unknown"
  actions: "available" | "unavailable" | "unknown"
}

export type Mode = "observe" | "candidate" | "auto"
export type PrDraft = {
  op: "bind" | "create"
  url: string
  directory: string
  title: string
  head: string
  base: string
  reviewers: string
  paths: string
  commands: string
  connection: string
  policy: Policy
}
export type Policy = {
  mode: Mode
  reviewers: string[]
  paths: string[]
  checks: string[][]
  merge: boolean
  rerun: boolean
  daily: number
  minutes: number
}

export type Target = { origin: string; owner: string; repo: string; number: number }
export type Branch = { repository: number; owner: string; repo: string; ref: string; sha: string }
export type Feedback = {
  key: string
  revision: string
  author: string
  authorID?: number
  body: string
  url?: string
  path?: string
  line?: number
  comment?: number
  review?: number
  resolved: boolean
}
export type Check = {
  id: number
  attempt: number
  name: string
  workflow?: string
  trigger?: string
  status: string
  jobs: { id: number; name: string; status: string; log?: string; logUnavailable?: boolean }[]
}
export type CiAttribution = {
  kind: "regression" | "inherited" | "infrastructure" | "unknown"
  baseRun?: number
  baseAttempt?: number
  baseStatus?: string
  reason: string
  signature?: string
}
export type Snapshot = {
  title: string
  url: string
  state: "open" | "closed" | "merged"
  repository: number
  head: Branch
  base: Branch
  version: string
  actor: string
  actorID: number
  capabilities?: ForgeCapabilities
  writable: boolean
  mergeAllowed: boolean
  conflict: "yes" | "no" | "unknown"
  feedback: Feedback[]
  checks: Check[]
  attribution?: Record<number, CiAttribution>
  ci: "supported" | "unsupported" | "incomplete"
  at: number
}
export type FeedbackRef = Pick<Feedback, "key" | "revision" | "comment" | "review">
export type FeedbackDecision = FeedbackRef & {
  disposition: "change" | "explain" | "clarify" | "disagree" | "satisfied" | "info"
  summary: string
}
export type Verification = {
  call: string
  kind: "behavior" | "counterexample"
  summary: string
}
export type ToolEvidence = {
  call: string
  command: string
  directory?: string
  tree: string
  exit: number
  stable: boolean
}

export type Run = {
  id: string
  kind: "review" | "ci" | "conflict"
  key: string
  revision: string
  head: string
  base: string
  policyVersion: number
  identity: string
  status: "running" | "approval" | "decision" | "publishing" | "uncertain" | "done" | "failed" | "cancelled"
  at: number
  phase?: "preparing" | "investigating" | "validating" | "waiting_input" | "waiting_permission"
  preparationSession?: string
  preparationDirectory?: string
  spent?: number
  executor?: number
  tree?: string
  mergeEntries?: Record<string, string>
  conflictFiles?: string[]
  validationFailures?: number
  citations?: { key: string; commit: string; path: string; start: number; end: number; quote: string }[]
  resume?: boolean
  pending?: { kind: "question" | "permission"; call?: string; session?: string; directory?: string; details: unknown }
  session?: string
  workspace?: string
  commit?: string
  historyRewritten?: boolean
  diff?: string
  files?: string[]
  checks?: string[]
  validationRequired?: boolean
  diffTruncated?: boolean
  diffBytes?: number
  toolEvidence?: ToolEvidence[]
  // 保留旧轮次的验证历史，当前执行与发布不依赖这些字段。
  verification?: Verification[]
  verificationMissing?: string
  verificationFiles?: string[]
  summary?: string
  decision?: string
  feedback?: string
  feedbackRefs?: FeedbackRef[]
  feedbackDecisions?: FeedbackDecision[]
  replies?: Record<string, "uncertain" | "sent" | "skipped">
  disposition?: "change" | "explain" | "clarify" | "disagree" | "satisfied" | "info"
  reply?: "pending" | "sent" | "uncertain"
  push?: "sent" | "uncertain"
  pushAttempts?: number
  recovery?: string
  accepted?: boolean
  ciRun?: number
  ciAttempt?: number
  attribution?: CiAttribution
  rerun?: "pending" | "sent" | "uncertain"
}
export type Binding = {
  id: string
  directory: string
  connection?: string
  credentialState?: "ready" | "required" | "invalid" | "unavailable"
  target: Target
  snapshot: Snapshot
  policy: Policy
  policyVersion: number
  version: number
  status: "active" | "paused" | "closed" | "ended"
  device: string
  source?: { session: string; message: string }
  nextAt: number
  changedAt: number
  pendingSince?: number
  error?: string
  runs: Run[]
  processed: string[]
  operations: string[]
}
