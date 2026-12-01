import { NamedError } from "@opencode-ai/core/util/error"
import { ConfigErrorV1 } from "@opencode-ai/core/v1/config/error"
import { busyMessage, isBusy } from "@/chipmate/database/sqlite-error" // chipmate_change
import { ProviderStateError } from "@opencode-ai/core/chipmate/diagnostics/errors" // chipmate_change
import { Cause, Effect } from "effect"
import { HttpRouter, HttpServerError, HttpServerRespondable, HttpServerResponse } from "effect/unstable/http"

// Keep typed HttpApi failures on their declared error path; this boundary only replaces defect-only empty 500s.
export const errorLayer = HttpRouter.middleware<{ handles: unknown }>()((effect) =>
  effect.pipe(
    Effect.catchCause((cause) => {
      const defect = cause.reasons.filter(Cause.isDieReason).find((reason) => {
        if (HttpServerResponse.isHttpServerResponse(reason.defect)) return false
        if (HttpServerError.isHttpServerError(reason.defect)) return false
        if (HttpServerRespondable.isRespondable(reason.defect)) return false
        return true
      })
      if (!defect) return Effect.failCause(cause)

      const error = defect.defect
      // chipmate_change start - 只公开经过分类的本机配置错误，不携带原始异常或凭据
      const message = ProviderStateError.publicMessage(error)
      if (message) {
        const ref = `err_${crypto.randomUUID().slice(0, 8)}`
        return Effect.logWarning("模型配置读取失败", { ref, message }).pipe(
          Effect.as(HttpServerResponse.jsonUnsafe(new NamedError.Unknown({ message, ref }).toObject(), { status: 500 })),
        )
      }
      // chipmate_change end
      // chipmate_change start - SQLite lock contention is expected with multiple local clients
      if (isBusy(error)) {
        const ref = `err_${crypto.randomUUID().slice(0, 8)}`
        return Effect.logWarning("database busy", { ref }).pipe(
          Effect.as(
            HttpServerResponse.jsonUnsafe(
              new NamedError.Unknown({ message: busyMessage, ref }).toObject(),
              { status: 503 },
            ),
          ),
        )
      }
      // chipmate_change end
      if (
        ConfigErrorV1.JsonError.isInstance(error) ||
        ConfigErrorV1.InvalidError.isInstance(error) ||
        ConfigErrorV1.FrontmatterError.isInstance(error) ||
        ConfigErrorV1.DirectoryTypoError.isInstance(error)
      ) {
        return Effect.succeed(HttpServerResponse.jsonUnsafe(error.toObject(), { status: 400 }))
      }

      const ref = `err_${crypto.randomUUID().slice(0, 8)}`

      return Effect.logError("failed", { ref, error, cause: Cause.pretty(cause) }).pipe(
        Effect.as(
          HttpServerResponse.jsonUnsafe(
            new NamedError.Unknown({
              message: "Unexpected server error. Check server logs for details.",
              ref,
            }).toObject(),
            { status: 500 },
          ),
        ),
      )
    }),
  ),
).layer
