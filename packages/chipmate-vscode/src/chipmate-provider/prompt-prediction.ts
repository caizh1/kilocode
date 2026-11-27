import type { ChipMateClient } from "@chipmate/sdk/v2/client"
import type { PredictionRequest, PredictionResult } from "../shared/prompt-prediction"

export class PromptPredictions {
  private pending = new Map<string, AbortController>()
  constructor(
    private readonly context: {
      allowed: (sessionID: string) => boolean
      client: () => ChipMateClient | null
      directory: (sessionID: string) => string
      post: (message: PredictionResult) => void
    },
  ) {}

  async handle(message: PredictionRequest) {
    if (message.type === "promptPredictionShown") {
      console.info("[ChipMate New] 提示词预测已显示", { requestId: message.requestId, elapsedMs: message.elapsedMs })
      return
    }
    if (message.type === "cancelPromptPrediction") {
      this.pending.get(message.requestId)?.abort()
      this.pending.delete(message.requestId)
      return
    }
    const client = this.context.client()
    if (!client || !this.context.allowed(message.sessionID)) return
    this.dispose()
    const controller = new AbortController()
    this.pending.set(message.requestId, controller)
    const started = performance.now()
    try {
      const { data } = await client.promptPrediction.predict(
        {
          sessionID: message.sessionID,
          sourceMessageID: message.sourceMessageID,
          model: message.model,
          directory: this.context.directory(message.sessionID),
        },
        { signal: controller.signal, throwOnError: true },
      )
      if (controller.signal.aborted || !this.context.allowed(message.sessionID)) return
      this.context.post({
        ...message,
        type: "promptPredictionResult",
        text: data?.text ?? null,
        failure: data?.failure,
        metrics: data?.metrics,
      })
      console.info("[ChipMate New] 提示词预测请求结束", {
        requestId: message.requestId,
        elapsedMs: performance.now() - started,
        returned: Boolean(data?.text),
        failure: data?.failure,
        ...data?.metrics,
      })
    } catch {
      if (!controller.signal.aborted && this.context.allowed(message.sessionID))
        this.context.post({ ...message, type: "promptPredictionResult", text: null, failure: "failed" })
    } finally {
      this.pending.delete(message.requestId)
    }
  }

  dispose() {
    for (const controller of this.pending.values()) controller.abort()
    this.pending.clear()
  }
}
