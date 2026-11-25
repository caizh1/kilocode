/** 仅允许无正文的统计元数据。 */
export interface AiRecord {
  id: string
  feature: string
  provider?: string | undefined
  model?: string | undefined
  operationId?: string | undefined
  sessionId?: string | undefined
  rootSessionId?: string | undefined
  parentSessionId?: string | undefined
  attempt?: number | undefined
  startedAt: number
  finishedAt?: number | undefined
  durationMs?: number | undefined
  outcome: "pending" | "success" | "failed" | "cancelled" | "unknown"
  status?: number | undefined
  qaKind?: "session" | "compaction" | undefined
  limitKind?: "http" | "stream" | undefined
  limitedAt?: number | undefined
  inputTokens?: number | undefined
  outputTokens?: number | undefined
  upstreamRequestId?: string | undefined
  unknownReason?: string | undefined
}
export interface AiActor {
  server: string
  userId: string
  name?: string | undefined
}
export interface AiStatisticsState {
  pending: number
  lost: number
  lastSuccess?: number | undefined
  error?: string | undefined
}
