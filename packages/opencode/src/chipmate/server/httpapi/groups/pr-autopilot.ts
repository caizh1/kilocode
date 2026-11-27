import "@/chipmate/pr-autopilot/events"
import { Schema } from "effect"
import { HttpApi, HttpApiEndpoint, HttpApiGroup, OpenApi } from "effect/unstable/httpapi"
import { Authorization } from "@/server/routes/instance/httpapi/middleware/authorization"
import { InstanceContextMiddleware } from "@/server/routes/instance/httpapi/middleware/instance-context"
import {
  WorkspaceRoutingMiddleware,
  WorkspaceRoutingQuery,
} from "@/server/routes/instance/httpapi/middleware/workspace-routing"

export const PrAutopilotApi = HttpApi.make("pr-autopilot").add(
  HttpApiGroup.make("pr-autopilot")
    .add(
      HttpApiEndpoint.post("command", "/pr-autopilot/command", {
        query: WorkspaceRoutingQuery,
        payload: Schema.Struct({
          op: Schema.String,
          autonomous: Schema.optional(Schema.Boolean),
          connection: Schema.optional(Schema.String),
          client: Schema.String,
          device: Schema.String,
          profile: Schema.String,
          key: Schema.optional(Schema.String),
          id: Schema.optional(Schema.String),
          version: Schema.optional(Schema.Number),
          url: Schema.optional(Schema.String),
          token: Schema.optional(Schema.String),
          tokens: Schema.optional(Schema.Record(Schema.String, Schema.String)),
          policy: Schema.optional(Schema.Unknown),
          run: Schema.optional(Schema.String),
          answer: Schema.optional(Schema.String),
          offset: Schema.optional(Schema.Number),
          source: Schema.optional(Schema.Unknown),
          create: Schema.optional(Schema.Unknown),
        }),
        success: Schema.Struct({
          bindings: Schema.Array(Schema.Unknown),
          preview: Schema.optional(Schema.Unknown),
          account: Schema.optional(Schema.Unknown),
          patch: Schema.optional(Schema.String),
          encoding: Schema.optional(Schema.String),
          offset: Schema.optional(Schema.Number),
          size: Schema.optional(Schema.Number),
          commit: Schema.optional(Schema.String),
          selected: Schema.optional(Schema.String),
          error: Schema.optional(Schema.String),
        }),
      }).annotateMerge(
        OpenApi.annotations({ identifier: "prAutopilot.command", summary: "管理当前项目的 PR 自动维护" }),
      ),
    )
    .middleware(InstanceContextMiddleware)
    .middleware(WorkspaceRoutingMiddleware)
    .middleware(Authorization),
)
