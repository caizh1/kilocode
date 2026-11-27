import { LLMError } from "@opencode-ai/llm"
import { APICallError } from "ai"
import { SessionV1 } from "@opencode-ai/core/v1/session"
import { isChipMateError } from "@/chipmate/chipmate-errors"
import { frame } from "@/chipmate/provider/error"
import { isRecord } from "@/util/record"
import type { PromptInput } from "@/session/prompt"

const metadataKey = "chipmateRetryModelRateLimit"
const temporary = new Set(["429", "rate_limit_exceeded", "rate_limit_error", "too_many_requests"])
const permanent = /\b(?:insufficient[_ -](?:quota|balance|credits|user_quota|token_quota)|billing_hard_limit_reached|quota_exceeded|balance_not_enough|usage_not_included|FreeUsageLimitError|PAID_MODEL_AUTH_REQUIRED|PROMOTION_MODEL_LIMIT_REACHED|invalid_api_key|authentication_error|unauthorized)\b|余额不足|额度不足|额度已用尽|请先登录/i

/** 开关只从当前提交读取，由执行队列按消息关联。 */
export function takeRateLimitOptIn(parts: PromptInput["parts"]) {
  const enabled = parts.some((part) => part.type === "text" && part.metadata?.[metadataKey] === true)
  if (!enabled) return { enabled, parts }
  return {
    enabled,
    parts: parts.map((part) => {
      if (part.type !== "text" || !part.metadata || !Object.hasOwn(part.metadata, metadataKey)) return part
      const { [metadataKey]: _, ...metadata } = part.metadata
      return { ...part, metadata: Object.keys(metadata).length ? metadata : undefined }
    }),
  }
}

function codeFields(raw: unknown) {
  if (!isRecord(raw) || !("error" in raw || "code" in raw || raw.type === "response.failed")) return []
  const parsed = frame(raw)
  if (parsed.type !== "error") return []
  return [parsed.error?.code, parsed.error?.type, raw.code]
    .filter((value): value is string | number => typeof value === "string" || typeof value === "number")
    .map((value) => String(value).toLowerCase())
}

function bodyCodes(body: string | undefined) {
  if (!body) return []
  try {
    return codeFields(JSON.parse(body))
  } catch {
    return []
  }
}

export function classifyRateLimit(error: SessionV1.APIError) {
  const { statusCode, responseBody, message } = error.data
  if (statusCode !== undefined && statusCode !== 429) return
  if (isChipMateError(error)) return "permanent"
  const codes = bodyCodes(responseBody)
  if (statusCode !== 429 && !codes.some((code) => temporary.has(code) || permanent.test(code))) return
  if (permanent.test(responseBody ?? "") || permanent.test(message)) return "permanent"
  return "temporary"
}

/** 兼容 SDK 可能把错误事件转成纯文本，先读取原始帧中有限的协议字段。 */
export function streamRateLimitError(value: unknown, responseHeaders?: Record<string, string>) {
  const codes = codeFields(value)
  const action = codes.some((code) => permanent.test(code))
  if (!action && !codes.some((code) => temporary.has(code))) return
  const code = action ? "insufficient_quota" : "rate_limit_exceeded"
  return new APICallError({
    url: "",
    requestBodyValues: undefined,
    message: action ? "模型额度、余额或登录状态需要处理" : "模型请求限流",
    responseHeaders,
    responseBody: JSON.stringify({ error: { code } }),
    isRetryable: !action,
  })
}

export function nativeRateLimitError(error: unknown) {
  if (!(error instanceof LLMError)) return
  const reason = error.reason
  if (reason._tag !== "RateLimit" && reason._tag !== "QuotaExceeded") return
  const http = reason.http
  return new SessionV1.APIError({
    message: reason.message,
    statusCode: http?.response?.status ?? 429,
    responseHeaders: http?.response?.headers,
    responseBody: http?.body,
    isRetryable: reason._tag === "RateLimit",
    metadata: reason._tag === "QuotaExceeded" ? { retryBlocked: "模型配额不足" } : undefined,
  }).toObject()
}

export function retryAfterHints(headers?: Record<string, string>) {
  const milliseconds = headers?.["retry-after-ms"]?.trim()
  const after = headers?.["retry-after"]?.trim()
  const decimal = /^\d+(?:\.\d+)?$/
  const ms = milliseconds && decimal.test(milliseconds) ? Number(milliseconds) : NaN
  const seconds = after && decimal.test(after) ? Number(after) : NaN
  const date = after ? Date.parse(after) - Date.now() : NaN
  return {
    milliseconds: Number.isFinite(ms) ? ms : undefined,
    after: Number.isFinite(seconds) ? Math.ceil(seconds * 1000) : date > 0 ? Math.ceil(date) : undefined,
  }
}

export function rateLimitDelay(error: unknown) {
  if (!SessionV1.APIError.isInstance(error) || error.data.metadata?.retryBlocked) return
  if (classifyRateLimit(error) !== "temporary") return
  const hints = retryAfterHints(error.data.responseHeaders)
  const valid = (value?: number) => value !== undefined && Number.isSafeInteger(Math.ceil(value)) ? Math.ceil(value) : 0
  return Math.max(5000, valid(hints.milliseconds), valid(hints.after))
}
