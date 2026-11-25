import { describe, expect, test } from "bun:test"
import {
  disabledIndexingStatus,
  normalizeIndexingStatus,
  type IndexingNotice,
  type IndexingPipelineRecentErrors,
} from "../../src/status"
import type { CodeGraphSidecarStatus } from "../../src/indexing/codegraph"
import type { DocumentIndexStatus } from "../../src/indexing/documents"

function graph(input: Partial<NonNullable<CodeGraphSidecarStatus["storage"]>> = {}): CodeGraphSidecarStatus {
  return {
    state: "container_ready",
    enabled: true,
    evidenceAvailable: false,
    detail: "container ready",
    workspacePath: "/tmp/ws",
    cacheDirectory: "/tmp/cache",
    transitions: [],
    snippetLimit: 240,
    storage: {
      workspacePath: "/tmp/ws",
      graphSchemaVersion: 1,
      parserVersion: 1,
      recordCount: 4,
      validFileCount: 3,
      parseErrorCount: 1,
      unsupportedCount: 2,
      staleCount: 1,
      schemaMismatch: false,
      parserMismatch: false,
      needsRebuild: false,
      evidenceAvailable: false,
      lastFullScanAt: "2026-06-11T00:00:00.000Z",
      ...input,
    },
  }
}

function status(input: {
  systemStatus: "Standby" | "Indexing" | "Indexed" | "Error"
  isFeatureEnabled?: boolean
  isFeatureConfigured?: boolean
  processedItems?: number
  totalItems?: number
  graph?: CodeGraphSidecarStatus
  recentErrors?: IndexingPipelineRecentErrors
  notices?: IndexingNotice[]
  activePipeline?: "codeGraph" | "rag" | "documents"
  codePending?: boolean
  document?: DocumentIndexStatus
  graphProgress?: {
    state: "Standby" | "Indexing" | "Indexed" | "Error"
    message?: string
    processedFiles: number
    totalFiles: number
    percent: number
  }
}) {
  return normalizeIndexingStatus({
    isFeatureEnabled: input.isFeatureEnabled ?? true,
    isFeatureConfigured: input.isFeatureConfigured ?? true,
    getCodeGraphStatus: () => input.graph ?? graph(),
    getCodeGraphProgress: () => input.graphProgress,
    getRecentErrors: () => input.recentErrors ?? {},
    getDocumentStatus: () => input.document,
    getCurrentStatus: () => ({
      systemStatus: input.systemStatus,
      message: "indexing",
      processedItems: input.processedItems ?? 0,
      totalItems: input.totalItems ?? 0,
      currentItemUnit: "files",
      activePipeline: input.activePipeline,
      codePending: input.codePending,
      notices: input.notices,
    }),
  })
}

describe("indexing status pipelines", () => {
  test("文档联建期间代码等待，文档单独重建不改变代码结果", () => {
    const input = {
      systemStatus: "Indexed" as const,
      activePipeline: "documents" as const,
      document: {
        state: "In Progress" as const,
        message: "正在处理文档",
        percent: 40,
        processedFiles: 2,
        totalFiles: 5,
        errorCount: 0,
        staleCount: 0,
        skippedCount: 0,
      },
    }
    const joint = status({ ...input, codePending: true })
    expect(joint).toMatchObject({ state: "In Progress", percent: 40, processedFiles: 2 })
    expect(joint.pipelines?.codeGraph).toMatchObject({ state: "Disabled" })
    expect(joint.pipelines?.rag).toMatchObject({ state: "Standby", message: "等待文档阶段结束" })
    expect(status(input).pipelines?.rag.state).toBe("Complete")
  })

  test("disabled status includes disabled code graph and rag pipelines", () => {
    const result = disabledIndexingStatus("off")

    expect(result.pipelines?.codeGraph).toMatchObject({
      state: "Disabled",
      percent: 0,
      errorCount: 0,
      staleCount: 0,
      skippedCount: 0,
    })
    expect(result.pipelines?.rag).toMatchObject({
      state: "Disabled",
      percent: 0,
    })
  })

  test("normalizes Code RAG progress and reports the retired pipeline as disabled", () => {
    const result = status({ systemStatus: "Indexing", processedItems: 5, totalItems: 10 })
    expect(result.pipelines?.rag).toMatchObject({ state: "In Progress", processedFiles: 5, totalFiles: 10, percent: 50 })
    expect(result.pipelines?.codeGraph).toMatchObject({ state: "Disabled", processedFiles: 0, totalFiles: 0 })
  })

  test("includes indexing notices from the status source", () => {
    const notices: IndexingNotice[] = [
      {
        id: "rag-lancedb-schema-mismatch-test",
        level: "warning",
        message: "ChipMate is rebuilding the local RAG index.",
        action: "openIndexingOutput",
      },
    ]
    const result = status({ systemStatus: "Indexing", processedItems: 1, totalItems: 3, notices })

    expect(result.notices).toEqual(notices)
  })

  test("keeps Document RAG independent when Code RAG fails", () => {
    const result = status({
      systemStatus: "Error",
      activePipeline: "rag",
      document: {
        state: "Complete",
        message: "Document RAG up-to-date.",
        processedFiles: 2,
        totalFiles: 2,
        percent: 100,
        errorCount: 0,
        staleCount: 0,
        skippedCount: 0,
      },
    })

    expect(result.pipelines?.codeGraph.state).toBe("Disabled")
    expect(result.pipelines?.rag.state).toBe("Error")
    expect(result.pipelines?.documents).toMatchObject({
      state: "Complete",
      message: "Document RAG up-to-date.",
    })
  })

  test("reports a Document RAG failure without changing completed code pipelines", () => {
    const result = status({
      systemStatus: "Indexed",
      document: {
        state: "Error",
        message: "Document store failed.",
        processedFiles: 0,
        totalFiles: 0,
        percent: 0,
        errorCount: 1,
        staleCount: 0,
        skippedCount: 0,
      },
    })

    expect(result.pipelines?.codeGraph.state).toBe("Disabled")
    expect(result.pipelines?.rag.state).toBe("Complete")
    expect(result.pipelines?.documents).toMatchObject({ state: "Error", message: "Document store failed." })
  })

  test("includes recent pipeline errors from the status source", () => {
    const result = status({
      systemStatus: "Error",
      recentErrors: {
        codeGraph: [
          {
            time: "2026-06-15T00:00:00.000Z",
            source: "scan",
            location: "orchestrator:startIndexing",
            message: "tree-sitter parser failed",
            file: "src/main.c",
          },
        ],
        rag: [
          {
            time: "2026-06-15T00:00:01.000Z",
            source: "scan",
            location: "orchestrator:startIndexing",
            message: "LanceDB failed",
          },
        ],
      },
    })

    expect(result.pipelines?.codeGraph.recentErrors).toBeUndefined()
    expect(result.pipelines?.rag.recentErrors?.[0]).toMatchObject({
      message: "LanceDB failed",
    })
  })

  test("limits recent errors to five entries", () => {
    const errors = Array.from({ length: 6 }, (_, index) => ({
      time: `2026-06-15T00:00:0${index}.000Z`,
      source: "scan",
      location: "orchestrator:startIndexing",
      message: `error ${index}`,
    }))
    const result = status({
      systemStatus: "Error",
      recentErrors: {
        rag: errors,
      },
    })

    expect(result.pipelines?.rag.recentErrors?.length).toBe(5)
    expect(result.pipelines?.rag.recentErrors?.at(-1)?.message).toBe("error 4")
  })
})
