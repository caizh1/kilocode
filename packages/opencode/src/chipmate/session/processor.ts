// chipmate_change - new file
import { Telemetry, type ReviewCommand } from "@chipmate/chipmate-telemetry"
import { SessionNetwork } from "@/session/network"
import type { SessionID } from "@/session/schema"
import type { SessionStatus } from "@/session/status"
import { MessageV2 } from "@/session/message-v2"
import { isRecord } from "@/util/record"
import { parseReviewCommand, reviewCommandName } from "@/chipmate/review/command"
import * as Log from "@opencode-ai/core/util/log"
import { Cause, Effect, Exit } from "effect"
import { EffectBridge } from "@/effect/bridge"
import type { LLMEvent, ProviderMetadata, Usage } from "@opencode-ai/llm"
import type { ProviderV2 } from "@opencode-ai/core/provider"
import { SessionRetry } from "@/session/retry"
import { recoveryBudget, type RecoveryBudget } from "./recovery"
import { classifyRateLimit, nativeRateLimitError } from "./rate-limit"
import { errorCategory } from "@opencode-ai/core/chipmate/diagnostics/errors"
import { requestErrorMetadata } from "@/chipmate/provider/request-diagnostics"
import {
  computeMetrics as computeMetricsHelper,
  finishStepPerformance as finishStepPerformanceHelper,
  observeFirstToken as observeFirstTokenHelper,
  observeToolFinish as observeToolFinishHelper,
  observeToolStart as observeToolStartHelper,
  startStepPerformance as startStepPerformanceHelper,
  type StepPerformanceTimer,
  type TokenRates,
} from "@/chipmate/session/metrics"

export type ReviewTelemetry = {
  mode: "review"
  feature: "code_reviews"
  command: ReviewCommand
  tool?: "suggest"
}

export namespace ChipMateSessionProcessor {
  const log = Log.create({ service: "session.processor.chipmate" })
  const PAYLOAD_BYTES = 128_000
  export const INCOMPLETE_RESPONSE_RETRIES = 2
  export const INCOMPLETE_RESPONSE_MESSAGE =
    "The provider repeatedly ended the response before returning usable output."
  export class IncompleteResponseError extends Error {
    constructor(readonly vercelID?: string) {
      super(INCOMPLETE_RESPONSE_MESSAGE)
      this.name = "IncompleteResponseError"
    }
  }
  export type Attempt = {
    text: boolean
    reasoning: boolean
    tool: boolean
    usage: boolean
    finished: boolean
    finish?: string
  }
  export const OUTPUT_LENGTH_WARNING = "The model hit its output limit, so this response may be incomplete."
  export const REASONING_LENGTH_WARNING =
    "The model hit its output limit while reasoning and produced no actionable output. Try disabling reasoning or increasing the output limit."
  export const PROVIDER_FINISH_ERROR_MESSAGE =
    "The provider ended the response with an error before returning details. Start a new message to retry; ChipMate will compact the oversized conversation first if needed."

  export function reviewTelemetry(command: string | undefined): ReviewTelemetry | undefined {
    const cmd = reviewCommandName(command)
    if (!cmd) return
    return { mode: "review", feature: "code_reviews", command: cmd }
  }

  /**
   * Tag the text parts of a prompt with review telemetry metadata so that
   * downstream LLM completions in the same turn (including child sessions
   * spawned by subtask commands) are attributed to the originating review
   * command. No-op when the command is not a recognized review command.
   */
  export function markReviewTelemetry(
    parts: Array<{ type: string; metadata?: Record<string, unknown> }>,
    command: string | undefined,
  ): ReviewTelemetry | undefined {
    const tel = reviewTelemetry(command)
    if (!tel) return
    for (const part of parts) {
      if (part.type !== "text") continue
      part.metadata = { ...part.metadata, ...tel }
    }
    return tel
  }

  export function extractReviewTelemetry(parts: MessageV2.Part[]): ReviewTelemetry | undefined {
    for (const part of parts) {
      if (part.type !== "text") continue
      const meta: Record<string, unknown> | undefined = part.metadata
      if (!meta) continue
      if (meta.mode !== "review") continue
      if (meta.feature !== "code_reviews") continue
      const tel = reviewTelemetry(typeof meta.command === "string" ? meta.command : undefined)
      if (tel) return tel
    }
  }

  export function suggestionReviewTelemetry(metadata: unknown): ReviewTelemetry | undefined {
    if (!isRecord(metadata)) return
    if (!isRecord(metadata.accepted)) return
    const prompt = typeof metadata.accepted.prompt === "string" ? metadata.accepted.prompt : undefined
    const tel = reviewTelemetry(parseReviewCommand(prompt))
    if (!tel) return
    return { ...tel, tool: "suggest" }
  }

  export function extractSuggestionReviewTelemetry(parts: MessageV2.Part[]): ReviewTelemetry | undefined {
    for (const part of parts) {
      if (part.type !== "tool") continue
      if (part.tool !== "suggest") continue
      if (part.state.status !== "completed") continue
      const tel = suggestionReviewTelemetry(part.state.metadata)
      if (tel) return tel
    }
  }

  /**
   * Track LLM completion telemetry for a finished step.
   * Only fires if at least one token bucket is non-zero.
   */
  export function trackStep(input: {
    sessionID: string
    model: { providerID: string; id: string }
    tokens: { input: number; output: number; cache: { read: number; write: number } }
    cost: number
    elapsed: number
    telemetry?: ReviewTelemetry
  }) {
    const { tokens } = input
    if (tokens.input > 0 || tokens.output > 0 || tokens.cache.write > 0 || tokens.cache.read > 0) {
      Telemetry.trackLlmCompletion({
        taskId: input.sessionID,
        ...(input.telemetry ?? {}),
        apiProvider: input.model.providerID,
        modelId: input.model.id,
        inputTokens: tokens.input,
        outputTokens: tokens.output,
        cacheReadTokens: tokens.cache.read,
        cacheWriteTokens: tokens.cache.write,
        cost: input.cost,
        completionTime: input.elapsed,
      })
    }
  }

  /** Pure throughput helper re-exported for namespace symmetry. */
  export const computeMetrics: typeof computeMetricsHelper = computeMetricsHelper
  export const finishStepPerformance: typeof finishStepPerformanceHelper = finishStepPerformanceHelper
  export const observeFirstToken: typeof observeFirstTokenHelper = observeFirstTokenHelper
  export const observeToolFinish: typeof observeToolFinishHelper = observeToolFinishHelper
  export const observeToolStart: typeof observeToolStartHelper = observeToolStartHelper
  export const startStepPerformance: typeof startStepPerformanceHelper = startStepPerformanceHelper
  export type StepTimer = StepPerformanceTimer
  /** Returned shape for downstream consumers that prefer the namespace. */
  export type Metrics = TokenRates

  export function generationID(meta: ProviderMetadata | undefined) {
    const value = meta?.gateway?.generationId
    if (typeof value !== "string") return
    const id = value.trim()
    if (!/^gen_[A-Za-z0-9_-]{1,200}$/.test(id)) return
    return id
  }

  /**
   * Effect-based offline handler for the retry schedule.
   * Shows offline status, waits for network reconnection or user rejection.
   *
   * Returns:
   * - "retry"   → network restored, retry immediately
   * - "blocked" → user rejected reconnection
   * - "aborted" → abort signal fired
   */
  export function handleOffline(input: {
    error: unknown
    sessionID: SessionID
    abort: AbortSignal
    set: (sessionID: SessionID, status: SessionStatus.Info) => Effect.Effect<void>
  }): Effect.Effect<"retry" | "blocked" | "aborted"> {
    return Effect.gen(function* () {
      const msg = SessionNetwork.message(input.error)

      const { id, promise } = yield* EffectBridge.fromPromise(() =>
        SessionNetwork.ask({
          sessionID: input.sessionID,
          message: msg,
          abort: input.abort,
        }),
      )

      log.warn("session offline", {
        sessionID: input.sessionID,
        requestID: id,
        message: msg,
      })

      yield* input.set(input.sessionID, {
        type: "offline",
        requestID: id,
        message: msg,
      })

      return yield* Effect.promise(() =>
        promise
          .then(() => "retry" as const)
          .catch((err) => {
            if (err instanceof SessionNetwork.RejectedError) return "blocked" as const
            if (err instanceof DOMException && err.name === "AbortError") return "aborted" as const
            throw err
          }),
      )
    })
  }

  /**
   * 返回当前负载适用的重试上限。聊天恢复只重试模型接口，不进入公共网络探测。
   */
  export function retryOpts(input: {
    sessionID: SessionID
    abort: AbortSignal
    set: (sessionID: SessionID, status: SessionStatus.Info) => Effect.Effect<void>
    used?: number
    bytes?: number
    summary?: boolean
  }) {
    const limit = recoveryBudget(input).limit
    return {
      limit: Math.max(0, limit - (input.used ?? 0)),
    }
  }

  export function compact(input: { error: SessionRetry.Err; bytes: number; auto: boolean }) {
    if (!input.auto || input.bytes < PAYLOAD_BYTES) return false
    if (!MessageV2.APIError.isInstance(input.error)) return false
    if (input.error.data.metadata?.retryBlocked) return false
    const status = input.error.data.statusCode
    return status !== undefined && status >= 500
  }

  export function hasUsage(usage: Usage | undefined) {
    if (!usage) return false
    return [
      usage.inputTokens,
      usage.outputTokens,
      usage.nonCachedInputTokens,
      usage.cacheReadInputTokens,
      usage.cacheWriteInputTokens,
      usage.reasoningTokens,
      usage.totalTokens,
    ].some((value) => value !== undefined && value !== 0)
  }

  export function attempt(): Attempt {
    return { text: false, reasoning: false, tool: false, usage: false, finished: false }
  }

  export function observe(attempt: Attempt, event: LLMEvent) {
    if (event.type === "text-delta" && event.text.length) attempt.text = true
    if (event.type === "reasoning-delta" && event.text.length) attempt.reasoning = true
    if (event.type === "tool-call" || event.type === "tool-result" || event.type === "tool-error") attempt.tool = true
    if (event.type === "step-finish") {
      attempt.finished = true
      attempt.finish = event.reason
      attempt.usage ||= hasUsage(event.usage)
    }
    if (event.type === "finish" && !attempt.finished) {
      attempt.finish = event.reason
      attempt.usage ||= hasUsage(event.usage)
    }
  }

  export function replayable(input: {
    finish?: string
    text: boolean
    reasoning: boolean
    tool: boolean
    usage: boolean
  }) {
    if (input.finish !== undefined && input.finish !== "unknown") return false
    return !input.text && !input.reasoning && !input.tool && !input.usage
  }

  export function blockRetry(error: ReturnType<typeof MessageV2.fromError>) {
    const message = MessageV2.APIError.isInstance(error) ? error.data.message : "Response interrupted after output"
    return new MessageV2.APIError({
      ...(MessageV2.APIError.isInstance(error) ? error.data : {}),
      message: `响应已中断，已保留已接收内容。${message}`,
      isRetryable: false,
      metadata: {
        ...(MessageV2.APIError.isInstance(error) ? error.data.metadata : {}),
        retryBlocked: "已产生输出或工具调用，保留结果并停止自动重放",
      },
    }).toObject()
  }

  export function recover(input: {
    run: () => Effect.Effect<void, unknown>
    replayable: () => boolean
    discard: () => Effect.Effect<void>
    set: (info: { attempt: number; message: string; next: number }) => Effect.Effect<void>
    budget?: RecoveryBudget
  }) {
    return Effect.gen(function* () {
      for (const index of Array.from({ length: INCOMPLETE_RESPONSE_RETRIES + 1 }, (_, index) => index)) {
        const result = yield* input.run().pipe(Effect.exit)
        const error = Exit.isFailure(result) ? Cause.squash(result.cause) : undefined
        if (error && !(error instanceof IncompleteResponseError)) return yield* Effect.fail(error)
        if (!error && !input.replayable()) return

        yield* input.discard()
        if (index === INCOMPLETE_RESPONSE_RETRIES || (input.budget && input.budget.used >= input.budget.limit))
          return yield* Effect.fail(error ?? new IncompleteResponseError())
        const attempt = input.budget ? ++input.budget.used : index + 1
        const wait = SessionRetry.delay(attempt)
        yield* input.set({ attempt, message: INCOMPLETE_RESPONSE_MESSAGE, next: Date.now() + wait })
        yield* Effect.sleep(`${wait} millis`)
      }
    })
  }

  export function parseError(error: unknown, input: { providerID: ProviderV2.ID; aborted: boolean; retryModelRateLimit?: boolean }) {
    if (!(error instanceof IncompleteResponseError)) {
      const metadata = requestErrorMetadata(error)
      const native = input.retryModelRateLimit ? nativeRateLimitError(error) : undefined
      const original = native ?? MessageV2.fromError(error, input)
      const parsed =
        original.name === "UnknownError" && metadata
          ? new MessageV2.APIError({ message: "模型请求失败：原因未明", isRetryable: false }).toObject()
          : original
      if (!MessageV2.APIError.isInstance(parsed)) return parsed
      const category = metadata?.category ?? errorCategory(error)
      const rateLimit = input.retryModelRateLimit ? classifyRateLimit(parsed) : undefined
      const requiresAction = rateLimit === "permanent" || Boolean(native?.data.metadata?.retryBlocked)
      const permanent = requiresAction || ["证书错误", "鉴权失败", "请求错误", "用户取消"].includes(category)
      const wait = SessionRetry.delay(1, parsed)
      const long = wait > 60_000 && rateLimit !== "temporary" && !requiresAction
      const summary = requiresAction && metadata
        ? "模型服务拒绝请求，请检查余额、配额或登录状态"
        : metadata
        ? `模型请求失败：${category}${metadata.code ? `（${metadata.code}）` : ""}`
        : parsed.data.message
      return new MessageV2.APIError({
        ...parsed.data,
        message: long ? `${summary}；服务要求等待 ${Math.ceil(wait / 1000)} 秒，已停止自动重试` : summary,
        isRetryable: permanent || long ? false : parsed.data.isRetryable,
        metadata: {
          ...parsed.data.metadata,
          ...metadata,
          category,
          ...(permanent || long ? { retryBlocked: long ? "服务要求等待超过 60 秒" : requiresAction ? summary : category } : {}),
        },
      }).toObject()
    }
    return new MessageV2.APIError({
      message: error.message,
      isRetryable: true,
      responseHeaders: error.vercelID ? { "x-vercel-id": error.vercelID } : undefined,
    }).toObject()
  }

  /**
   * Guard: if finish reason is "tool-calls" but no tool parts exist,
   * downgrade to "stop" to prevent an infinite loop (#7756).
   */
  export function guardEmptyToolCalls(msg: MessageV2.Assistant, parts: MessageV2.Part[]) {
    if (msg.finish === "tool-calls" && !parts.some((p) => p.type === "tool")) {
      log.warn("empty tool-calls", { messageID: msg.id })
      msg.finish = "stop"
    }
  }

  export function lengthWarning(input: {
    msg: MessageV2.Assistant
    step: { reasoning: boolean; text: boolean; tool: boolean }
  }) {
    if (input.msg.summary) return
    if (input.msg.finish !== "length") return
    if (input.step.reasoning && !input.step.text && !input.step.tool) {
      log.warn("reasoning-only length stop", { messageID: input.msg.id })
      return REASONING_LENGTH_WARNING
    }
    log.warn("length stop", { messageID: input.msg.id })
    return OUTPUT_LENGTH_WARNING
  }

  export function providerFinishError(msg: MessageV2.Assistant) {
    if (msg.finish !== "error") return false
    if (msg.error) return false
    const err = new MessageV2.APIError({
      message: PROVIDER_FINISH_ERROR_MESSAGE,
      isRetryable: true,
    }).toObject()
    msg.error = err
    log.warn("provider finish error", { messageID: msg.id })
    return err
  }
}
