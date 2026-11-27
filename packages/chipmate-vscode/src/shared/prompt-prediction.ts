export interface PredictionTarget {
  sessionID: string
  sourceMessageID: string
  model: { providerID: string; modelID: string }
}
export type PredictionRequest =
  | ({ type: "requestPromptPrediction"; requestId: string } & PredictionTarget)
  | { type: "cancelPromptPrediction"; requestId: string }
  | { type: "promptPredictionShown"; requestId: string; elapsedMs: number }
export interface PredictionMetrics {
  contextMs: number
  modelMs: number
  firstTokenMs?: number
  inputTokens?: number
  outputTokens?: number
  cachedInputTokens?: number
  finishReason: string
}
export interface PredictionResult extends PredictionTarget {
  type: "promptPredictionResult"
  requestId: string
  text: string | null
  failure?: "stale" | "failed"
  metrics?: PredictionMetrics
}
export function predictionKey(target: PredictionTarget) {
  return JSON.stringify([target.sessionID, target.sourceMessageID, target.model.providerID, target.model.modelID])
}
