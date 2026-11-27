import { Schema } from "effect"
import { HttpApi, HttpApiEndpoint, HttpApiGroup, OpenApi } from "effect/unstable/httpapi"
import { SessionID, MessageID } from "@/session/schema"
import { Authorization } from "@/server/routes/instance/httpapi/middleware/authorization"
import { InstanceContextMiddleware } from "@/server/routes/instance/httpapi/middleware/instance-context"
import {
  WorkspaceRoutingMiddleware,
  WorkspaceRoutingQuery,
} from "@/server/routes/instance/httpapi/middleware/workspace-routing"

export const PredictionPayload = Schema.Struct({
  sessionID: SessionID,
  sourceMessageID: MessageID,
  model: Schema.Struct({ providerID: Schema.String, modelID: Schema.String }),
})
const Response = Schema.Struct({
  sessionID: SessionID,
  sourceMessageID: MessageID,
  text: Schema.NullOr(Schema.String),
  failure: Schema.optional(Schema.Literals(["stale", "failed"])),
  metrics: Schema.optional(
    Schema.Struct({
      contextMs: Schema.Finite,
      modelMs: Schema.Finite,
      firstTokenMs: Schema.optional(Schema.Finite),
      inputTokens: Schema.optional(Schema.Finite),
      outputTokens: Schema.optional(Schema.Finite),
      cachedInputTokens: Schema.optional(Schema.Finite),
      finishReason: Schema.String,
    }),
  ),
})
export const PromptPredictionApi = HttpApi.make("prompt-prediction").add(
  HttpApiGroup.make("prompt-prediction")
    .add(
      HttpApiEndpoint.post("predict", "/prompt-prediction", {
        query: WorkspaceRoutingQuery,
        payload: PredictionPayload,
        success: Response,
      }).annotateMerge(
        OpenApi.annotations({ identifier: "promptPrediction.predict", summary: "预测下一条 QA 提示词" }),
      ),
    )
    .middleware(InstanceContextMiddleware)
    .middleware(WorkspaceRoutingMiddleware)
    .middleware(Authorization),
)
