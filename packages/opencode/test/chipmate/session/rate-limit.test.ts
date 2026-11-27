import { expect, test } from "bun:test"
import { SessionV1 } from "@opencode-ai/core/v1/session"
import { Effect, Schedule } from "effect"
import { rateLimitDelay, streamRateLimitError } from "@/chipmate/session/rate-limit"
import { ChipMateSessionProcessor } from "@/chipmate/session/processor"
import { SessionRetry } from "@/session/retry"
import { ProviderV2 } from "@opencode-ai/core/provider"

const input = { providerID: ProviderV2.ID.make("test"), aborted: false, retryModelRateLimit: true }

function http(statusCode: number, responseHeaders?: Record<string, string>, code?: string) {
  return new SessionV1.APIError({
    message: "模型请求失败",
    statusCode,
    responseBody: code ? JSON.stringify({ error: { code } }) : undefined,
    isRetryable: true,
    responseHeaders,
  }).toObject()
}

test("主动聊天按最长的重试提示等待，缺省与无效值按五秒处理", () => {
  expect(rateLimitDelay(http(429))).toBe(5000)
  expect(rateLimitDelay(http(429, { "retry-after": "2", "retry-after-ms": "invalid" }))).toBe(5000)
  expect(rateLimitDelay(http(429, { "retry-after": "90", "retry-after-ms": "6000" }))).toBe(90000)
  const after = new Date(Date.now() + 30_000).toUTCString()
  const wait = rateLimitDelay(http(429, { "retry-after": after }))!
  expect(wait).toBeGreaterThan(28_000)
  expect(wait).toBeLessThanOrEqual(30_000)
})

test("流式限流依据结构化错误码，普通文字和永久配额错误不会持续重试", () => {
  expect(streamRateLimitError({ choices: [{ delta: { content: "rate_limit_exceeded" } }] })).toBeUndefined()
  expect(streamRateLimitError({ error: { message: "rate limit" } })).toBeUndefined()
  const stream = streamRateLimitError({ error: { code: "rate_limit_exceeded", message: "模型请求失败" } }, { "retry-after": "90" })
  expect(rateLimitDelay(ChipMateSessionProcessor.parseError(stream, input))).toBe(90_000)
  const quota = streamRateLimitError({ error: { type: "rate_limit_error", code: "insufficient_quota" } })
  expect(SessionRetry.retryable(ChipMateSessionProcessor.parseError(quota, input))).toBeUndefined()
  expect(rateLimitDelay(http(429, undefined, "insufficient_user_quota"))).toBeUndefined()
  expect(rateLimitDelay(http(503, undefined, "rate_limit_exceeded"))).toBeUndefined()
})

test("临时限流不占用 503 和空响应共享预算，耗尽后仍可等待限流", async () => {
  await Effect.runPromise(Effect.gen(function* () {
    const budget = { limit: 2, used: 1 }
    const retries: { rateLimited?: boolean }[] = []
    const step = yield* Schedule.toStepWithMetadata(SessionRetry.policy({
      provider: "test",
      parse: (error) => error as SessionRetry.Err,
      rateLimitDelay: (error) => rateLimitDelay(error) === undefined ? undefined : 0,
      budget,
      set: (info) => Effect.sync(() => { retries.push(info) }),
    }))
    for (let index = 0; index < 5; index++) yield* step(http(429))
    expect(budget.used).toBe(1)
    const unavailable = http(503, { "retry-after-ms": "0" })
    yield* step(unavailable)
    expect(budget.used).toBe(2)
    yield* step(http(429))
    expect(retries.filter((retry) => retry.rateLimited)).toHaveLength(6)
    expect(yield* step(unavailable).pipe(Effect.exit)).toMatchObject({ _tag: "Failure" })
  }))
})
