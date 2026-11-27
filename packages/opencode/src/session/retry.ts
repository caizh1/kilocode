import type { NamedError } from "@opencode-ai/core/util/error"
import { SessionV1 } from "@opencode-ai/core/v1/session"
import { Cause, Clock, Duration, Effect, Schedule } from "effect"
import { isChipMateError } from "@/chipmate/chipmate-errors" // chipmate_change
import type { RecoveryBudget } from "@/chipmate/session/recovery" // chipmate_change
import { retryAfterHints } from "@/chipmate/session/rate-limit" // chipmate_change
import { iife } from "@/util/iife"
import { isRecord } from "@/util/record"

export type Err = ReturnType<NamedError["toObject"]>

export type RetryReason = string & {} // chipmate_change - ChipMate does not support OpenCode Go upsell reasons

export type Retryable = {
  message: string
  action?: {
    reason: RetryReason
    provider: string
    title: string
    message: string
    label: string
    link?: string
  }
}

export const RETRY_INITIAL_DELAY = 2000
export const RETRY_BACKOFF_FACTOR = 2
export const RETRY_MAX_DELAY_NO_HEADERS = 30_000 // 30 seconds
export const RETRY_MAX_DELAY = 2_147_483_647 // max 32-bit signed integer for setTimeout

function cap(ms: number) {
  return Math.min(ms, RETRY_MAX_DELAY)
}

export function delay(attempt: number, error?: SessionV1.APIError) {
  if (error) {
    const headers = error.data.responseHeaders
    if (headers) {
      const hints = retryAfterHints(headers) // chipmate_change
      const retryAfter = hints.milliseconds ?? hints.after // chipmate_change
      if (retryAfter !== undefined) return cap(retryAfter) // chipmate_change

      return cap(RETRY_INITIAL_DELAY * Math.pow(RETRY_BACKOFF_FACTOR, attempt - 1))
    }
  }

  return cap(Math.min(RETRY_INITIAL_DELAY * Math.pow(RETRY_BACKOFF_FACTOR, attempt - 1), RETRY_MAX_DELAY_NO_HEADERS))
}

// chipmate_change - ChipMate does not emit OpenCode Go actions
export function retryable(error: Err, _provider?: string): Retryable | undefined {
  // context overflow errors should not be retried
  if (SessionV1.ContextOverflowError.isInstance(error)) return undefined
  if (SessionV1.APIError.isInstance(error)) {
    const status = error.data.statusCode
    // chipmate_change start - irreversible output and permanent failures take precedence over SDK retry hints
    if (error.data.metadata?.retryBlocked) return undefined
    if (status !== undefined && status < 500 && status !== 408 && status !== 429) return undefined
    if (status === 501 || status === 505) return undefined
    // chipmate_change end
    // chipmate_change start - Current ChipMate errors require user action (login/signup), don't retry
    if (isChipMateError(error)) return undefined
    // chipmate_change end

    // 5xx errors are transient server failures and should always be retried,
    // even when the provider SDK doesn't explicitly mark them as retryable.
    if (!error.data.isRetryable && !(status !== undefined && (status >= 500 || status === 408 || status === 429)))
      return undefined // chipmate_change

    // chipmate_change start - ChipMate does not support OpenCode Go upsells. FreeUsageLimitError is not retryable: retrying
    // the same capped model is futile and the backoff loop cannot be broken by switching models in the chat selector
    // because the retry loop holds a stale model ref.
    if (error.data.responseBody?.includes("FreeUsageLimitError")) return undefined
    // chipmate_change end
    return { message: error.data.message.includes("Overloaded") ? "Provider is overloaded" : error.data.message }
  }

  // Check for rate limit patterns in plain text error messages
  const msg = isRecord(error.data) ? error.data.message : undefined
  if (typeof msg === "string") {
    const lower = msg.toLowerCase()
    if (
      lower.includes("rate increased too quickly") ||
      lower.includes("rate limit") ||
      lower.includes("too many requests")
    ) {
      return { message: msg }
    }
  }

  const json = parseJSON(msg)
  if (!json || typeof json !== "object") return undefined
  const code = typeof json.code === "string" ? json.code : ""

  if (json.type === "error" && json.error?.type === "too_many_requests") {
    return { message: "Too Many Requests" }
  }
  if (code.includes("exhausted") || code.includes("unavailable")) {
    return { message: "Provider is overloaded" }
  }
  if (json.type === "error" && typeof json.error?.code === "string" && json.error.code.includes("rate_limit")) {
    return { message: "Rate Limited" }
  }
  return undefined
}

function parseJSON(value: unknown) {
  return iife(() => {
    try {
      if (typeof value !== "string") return undefined
      return JSON.parse(value)
    } catch {
      return undefined
    }
  })
}

export function policy(opts: {
  provider: string
  parse: (error: unknown) => Err
  set: (input: { attempt: number; message: string; action?: Retryable["action"]; next: number; rateLimited?: boolean }) => Effect.Effect<void> // chipmate_change
  // chipmate_change start
  limit?: number
  budget?: RecoveryBudget
  rateLimitDelay?: (error: Err) => number | undefined
  // chipmate_change end
}) {
  return Schedule.fromStepWithMetadata(
    Effect.succeed((meta: Schedule.InputMetadata<unknown>) => {
      // chipmate_change start — enforce retry limit
      const attempt = opts.budget ? opts.budget.used + 1 : meta.attempt
      const exhausted = attempt > (opts.budget?.limit ?? opts.limit ?? 3)
      if (exhausted && !opts.rateLimitDelay) {
        return Cause.done(meta.attempt)
      }
      // chipmate_change end

      const error = opts.parse(meta.input)
      const retry = retryable(error, opts.provider)
      if (!retry) return Cause.done(meta.attempt)
      // chipmate_change start - only interactive model rate limits bypass the bounded recovery budget
      const rateLimit = opts.rateLimitDelay?.(error)
      if (rateLimit === undefined && exhausted) return Cause.done(meta.attempt)
      // chipmate_change end
      return Effect.gen(function* () {
        // chipmate_change start - retry the actual provider request; public reachability does not prove recovery
        const wait = rateLimit ?? delay(attempt, SessionV1.APIError.isInstance(error) ? error : undefined)
        if (rateLimit === undefined) {
          if (wait > 60_000) return yield* Cause.done(meta.attempt)
          if (opts.budget) opts.budget.used = attempt
        }
        // chipmate_change end
        const now = yield* Clock.currentTimeMillis
        yield* opts.set({
          attempt, // chipmate_change - cumulative across empty-response and transport retries
          message: rateLimit === undefined ? retry.message : "模型请求限流，等待自动重试", // chipmate_change
          action: retry.action,
          next: now + wait,
          ...(rateLimit !== undefined ? { rateLimited: true } : {}), // chipmate_change
        })
        // chipmate_change start - Effect's live clock cannot schedule one timer beyond this limit
        let remaining = wait
        while (remaining > RETRY_MAX_DELAY) {
          yield* Effect.sleep(Duration.millis(RETRY_MAX_DELAY))
          remaining -= RETRY_MAX_DELAY
        }
        // chipmate_change end
        return [meta.attempt, Duration.millis(remaining)] as [number, Duration.Duration]
      })
    }),
  )
}

export * as SessionRetry from "./retry"
