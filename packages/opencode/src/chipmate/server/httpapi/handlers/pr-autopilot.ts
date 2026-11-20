import { Effect } from "effect"
import { HttpApiBuilder } from "effect/unstable/httpapi"
import { HttpServerRequest } from "effect/unstable/http"
import { InstanceHttpApi } from "@/server/routes/instance/httpapi/api"
import { makeRuntime } from "@/chipmate/pr-autopilot/runtime"
import { request } from "@/chipmate/pr-autopilot/schema"

export const prAutopilotHandlers = HttpApiBuilder.group(InstanceHttpApi, "pr-autopilot", (handlers) =>
  Effect.gen(function* () {
    return handlers.handle("command", ({ payload }) =>
      Effect.gen(function* () {
        const http = yield* HttpServerRequest.HttpServerRequest
        const input = request.safeParse(payload)
        if (!input.success || http.headers["x-chipmate-client-id"] !== input.data.client)
          return { bindings: [], error: "无效的 PR 操作或执行窗口身份" }
        const runtime = yield* makeRuntime
        return yield* Effect.tryPromise(async () => {
          const value = await runtime.handle(input.data)
          return JSON.parse(JSON.stringify(value)) as typeof value
        }).pipe(
          Effect.catch((failure) => {
            const error = failure.cause
            const message = error instanceof Error ? error.message : "PR 操作失败"
            const secrets = [input.data.token, ...Object.values(input.data.tokens ?? {})].filter(
              (value): value is string => typeof value === "string" && value.length > 0,
            )
            return Effect.succeed({
              bindings: [],
              error: secrets.reduce((text, secret) => text.replaceAll(secret, "[凭证已隐藏]"), message).slice(0, 1600),
            })
          }),
        )
      }),
    )
  }),
)
