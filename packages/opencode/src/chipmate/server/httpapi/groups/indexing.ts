import { Schema } from "effect"
import { HttpApi, HttpApiEndpoint, HttpApiError, HttpApiGroup, OpenApi } from "effect/unstable/httpapi"
import { DocumentDiagnosticReportInfo, IndexingStatusInfo, IndexingWarningInfo } from "@/chipmate/indexing-event"
import { Authorization } from "@/server/routes/instance/httpapi/middleware/authorization"
import { InstanceContextMiddleware } from "@/server/routes/instance/httpapi/middleware/instance-context"
import {
  WorkspaceRoutingMiddleware,
  WorkspaceRoutingQuery,
} from "@/server/routes/instance/httpapi/middleware/workspace-routing"
import { described } from "@/server/routes/instance/httpapi/groups/metadata"

export { IndexingStatusInfo, IndexingStatusState, IndexingWarningInfo } from "@/chipmate/indexing-event"

export const ChipMateEmbeddingModel = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  dimension: Schema.Int.check(Schema.isGreaterThan(0)),
  scoreThreshold: Schema.Finite.check(Schema.isBetween({ minimum: 0, maximum: 1 })),
  note: Schema.optional(Schema.String),
})

export const ChipMateEmbeddingModelCatalog = Schema.Struct({
  defaultModel: Schema.String,
  models: Schema.Array(ChipMateEmbeddingModel),
  aliases: Schema.Record(Schema.String, Schema.String),
}).annotate({ identifier: "ChipMateEmbeddingModelCatalog" })

const root = "/indexing"

export const IndexStorageAction = Schema.Struct({
  action: Schema.Literals(["retry", "cancel", "delete", "enable", "location", "project"]),
  revision: Schema.Int,
  location: Schema.optional(Schema.String),
})

const IndexStorageRow = Schema.Struct({
  workspace: Schema.String,
  home: Schema.String,
  root: Schema.String,
  custom: Schema.optional(Schema.String),
  phase: Schema.Literals(["ready", "legacy", "copying", "verifying", "waiting", "blocked", "cancelled", "release", "paused"]),
  message: Schema.optional(Schema.String),
  copied: Schema.Number,
  total: Schema.Number,
  code: Schema.Number,
  documents: Schema.Number,
  released: Schema.Number,
  releasedFrom: Schema.optional(Schema.String),
  crossVolume: Schema.optional(Schema.Boolean),
  availableChange: Schema.optional(Schema.Number),
  pendingDeletion: Schema.optional(Schema.Boolean),
  used: Schema.Number,
  revision: Schema.Int,
  vectorDirectory: Schema.optional(Schema.String),
  remoteVectors: Schema.optional(Schema.Boolean),
})

export const IndexingPaths = {
  status: `${root}/status`,
  documentsRebuild: `${root}/documents/rebuild`,
  documentDiagnostics: `${root}/documents/diagnostics/:runId`,
  models: `${root}/models`,
  warnings: `${root}/warnings`,
  storage: `${root}/storage`,
} as const

export const IndexingApi = HttpApi.make("indexing")
  .add(
    HttpApiGroup.make("indexing")
      .add(
        HttpApiEndpoint.get("status", IndexingPaths.status, {
          query: WorkspaceRoutingQuery,
          success: described(IndexingStatusInfo, "Indexing status"),
        }).annotateMerge(
          OpenApi.annotations({
            identifier: "indexing.status",
            summary: "Get indexing status",
            description: "Retrieve the current code indexing status for the active project.",
          }),
        ),
        HttpApiEndpoint.get("warnings", IndexingPaths.warnings, {
          query: WorkspaceRoutingQuery,
          success: described(Schema.Array(IndexingWarningInfo), "Indexing warnings"),
        }).annotateMerge(
          OpenApi.annotations({
            identifier: "indexing.warnings",
            summary: "Get indexing warnings",
            description: "Retrieve code indexing warnings for the active project.",
          }),
        ),
      )
      .add(
        HttpApiEndpoint.get("documentDiagnostics", IndexingPaths.documentDiagnostics, {
          params: { runId: Schema.String },
          query: WorkspaceRoutingQuery,
          success: described(DocumentDiagnosticReportInfo, "Document indexing diagnostics"),
          error: HttpApiError.NotFound,
        }).annotateMerge(
          OpenApi.annotations({
            identifier: "indexing.documents.diagnostics",
            summary: "Get document indexing diagnostics",
            description: "Retrieve the complete classified diagnostics for one document indexing run.",
          }),
        ),
      )
      .add(
        HttpApiEndpoint.get("models", IndexingPaths.models, {
          query: WorkspaceRoutingQuery,
          success: described(ChipMateEmbeddingModelCatalog, "ChipMate embedding model catalog"),
        }).annotateMerge(
          OpenApi.annotations({
            identifier: "indexing.models",
            summary: "List ChipMate embedding models",
            description: "Retrieve the embedding models available through the active ChipMate account.",
          }),
        ),
      )
      .add(
        HttpApiEndpoint.post("documentsRebuild", IndexingPaths.documentsRebuild, {
          query: WorkspaceRoutingQuery,
          success: described(IndexingStatusInfo, "Indexing status"),
        }).annotateMerge(
          OpenApi.annotations({
            identifier: "indexing.documents.rebuild",
            summary: "Rebuild document index",
            description: "Trigger a rebuild of the configured workspace document RAG index.",
          }),
        ),
      )
      .add(
        HttpApiEndpoint.get("storage", IndexingPaths.storage, {
          query: WorkspaceRoutingQuery,
          success: Schema.Struct({
            projects: Schema.Array(IndexStorageRow),
            backup: Schema.optional(Schema.Struct({ directory: Schema.String, bytes: Schema.Number })),
          }),
        }).annotateMerge(OpenApi.annotations({ identifier: "indexing.storage.list", summary: "List local project indexes" })),
        HttpApiEndpoint.post("storageAction", IndexingPaths.storage, {
          query: WorkspaceRoutingQuery,
          payload: IndexStorageAction,
          success: Schema.Union([Schema.Struct({ ok: Schema.Literal(true) }), Schema.Struct({ error: Schema.String })]),
        }).annotateMerge(OpenApi.annotations({ identifier: "indexing.storage.action", summary: "Manage a local project index" })),
      )
      .annotateMerge(
        OpenApi.annotations({
          title: "indexing",
          description: "ChipMate indexing routes.",
        }),
      )
      .middleware(InstanceContextMiddleware)
      .middleware(WorkspaceRoutingMiddleware)
      .middleware(Authorization),
  )
  .annotateMerge(
    OpenApi.annotations({
      title: "chipmate HttpApi",
      version: "0.0.1",
      description: "ChipMate HttpApi surface.",
    }),
  )
