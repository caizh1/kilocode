import { Cause, Effect } from "effect"
import { HttpApiBuilder } from "effect/unstable/httpapi"
import { HttpServerRequest } from "effect/unstable/http"
import { InstanceHttpApi } from "@/server/routes/instance/httpapi/api"
import { predict } from "@/chipmate/prompt-prediction"
import * as Log from "@opencode-ai/core/util/log"

const log = Log.create({ service: "prompt-prediction" })
export const promptPredictionHandlers = HttpApiBuilder.group(InstanceHttpApi, "prompt-prediction", (handlers) =>
  handlers.handle("predict", ({ payload }) =>
    Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest
      const signal = request.source instanceof Request ? request.source.signal : undefined
      return yield* predict(payload, signal).pipe(
        Effect.catchCause((cause) => {
          log.warn("预测请求未完成", { interrupted: Cause.hasInterrupts(cause) })
          return Effect.succeed({
            sessionID: payload.sessionID,
            sourceMessageID: payload.sourceMessageID,
            text: null,
            failure: "failed" as const,
          })
        }),
      )
    }),
  ),
)
