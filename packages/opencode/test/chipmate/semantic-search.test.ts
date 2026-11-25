import { AppNodeBuilder } from "@opencode-ai/core/effect/app-node-builder"
import { describe, expect, test, spyOn } from "bun:test"
import path from "path"
import { Effect, Layer, ManagedRuntime } from "effect"
import { Agent } from "../../src/agent/agent"
import { SemanticSearchTool } from "../../src/chipmate/tool/semantic-search"
import { ChipMateIndexing } from "../../src/chipmate/indexing"
import { provideTestInstance } from "../fixture/fixture"
import { tmpdir } from "../fixture/fixture"
import type { Permission } from "../../src/permission"
import { SessionID, MessageID } from "../../src/session/schema"
import { Tool } from "../../src/tool/tool"
import { Truncate } from "../../src/tool/truncate"

const rt = ManagedRuntime.make(Layer.mergeAll(AppNodeBuilder.build(Truncate.node), AppNodeBuilder.build(Agent.node)))

async function initTool() {
  return rt.runPromise(
    Effect.gen(function* () {
      const info = yield* SemanticSearchTool
      return yield* Tool.init(info)
    }),
  )
}

const baseCtx = {
  sessionID: SessionID.make("ses_test-semantic-search"),
  messageID: MessageID.make("msg_test-semantic-search"),
  callID: "",
  agent: "code",
  abort: AbortSignal.any([]),
  messages: [],
  metadata: () => Effect.void,
  ask: () => Effect.void,
} satisfies Tool.Context

function stub(state: ChipMateIndexing.Status["state"] = "Complete") {
  const pipeline = {
    state,
    message: state,
    processedFiles: 1,
    totalFiles: 1,
    percent: state === "Complete" ? 100 : 50,
    errorCount: state === "Error" ? 1 : 0,
    staleCount: 0,
    skippedCount: 0,
  }
  const ready = spyOn(ChipMateIndexing, "ready").mockReturnValue(true)
  const current = spyOn(ChipMateIndexing, "current").mockResolvedValue({
    state,
    message: state,
    processedFiles: 1,
    totalFiles: 1,
    percent: state === "Complete" ? 100 : 50,
    pipelines: {
      codeGraph: pipeline,
      rag: pipeline,
      documents: pipeline,
    },
  })
  return () => {
    ready.mockRestore()
    current.mockRestore()
  }
}

describe("tool.semantic_search", () => {
  test("describes code snippet results", async () => {
    const tool = await initTool()

    expect(tool.description).toContain("Find code snippets by semantic meaning")
    expect(tool.description).toContain("Search for an exact symbol")
  })

  test("throws when query is empty", async () => {
    const tool = await initTool()
    expect(rt.runPromise(tool.execute({ query: "" }, baseCtx))).rejects.toThrow("query is required")
  })

  test("asks permission and forwards normalized relative path to indexing search", async () => {
    await using tmp = await tmpdir({ git: true })
    await provideTestInstance({
      directory: tmp.path,
      fn: async () => {
        const requests: Array<Omit<Permission.Request, "id" | "sessionID" | "tool">> = []
        const search = spyOn(ChipMateIndexing, "search").mockResolvedValue([])
        const restore = stub()

        try {
          const tool = await initTool()
          const result = await rt.runPromise(
            tool.execute(
              {
                query: "authentication middleware",
                path: "./src/../src/tool",
              },
              {
                ...baseCtx,
                ask: (req: Omit<Permission.Request, "id" | "sessionID" | "tool">) => {
                  requests.push(req)
                  return Effect.void
                },
              },
            ),
          )

          expect(requests).toHaveLength(1)
          expect(requests[0]?.permission).toBe("semantic_search")
          expect(requests[0]?.metadata).toEqual({
            query: "authentication middleware",
            path: "./src/../src/tool",
          })
          expect(search).toHaveBeenCalledWith(
            "authentication middleware", path.normalize("src/tool"), expect.any(AbortSignal), baseCtx.sessionID,
          )
          expect(result.output).toBe('No relevant code found for "authentication middleware" in src/tool.')
        } finally {
          restore()
          search.mockRestore()
        }
      },
    })
  })

  test("searches entire workspace when path is omitted", async () => {
    await using tmp = await tmpdir({ git: true })
    await provideTestInstance({
      directory: tmp.path,
      fn: async () => {
        const search = spyOn(ChipMateIndexing, "search").mockResolvedValue([])
        const restore = stub()

        try {
          const tool = await initTool()
          const result = await rt.runPromise(tool.execute({ query: "database connection" }, baseCtx))

          expect(search).toHaveBeenCalledWith("database connection", undefined, expect.any(AbortSignal), baseCtx.sessionID)
          expect(result.output).toBe('No relevant code found for "database connection".')
          expect(result.metadata.results).toEqual([])
        } finally {
          restore()
          search.mockRestore()
        }
      },
    })
  })

  test("formats and normalizes search results", async () => {
    await using tmp = await tmpdir({ git: true })
    await provideTestInstance({
      directory: tmp.path,
      fn: async () => {
        const search = spyOn(ChipMateIndexing, "search").mockResolvedValue([
          {
            id: "1",
            score: 0.812345,
            payload: {
              filePath: "src\\auth\\index.ts",
              codeChunk: "export const verify = () => true",
              startLine: 10,
              endLine: 18,
            },
          },
          {
            id: "2",
            score: 0.7,
            payload: {
              filePath: "src/invalid.ts",
              codeChunk: 123,
              startLine: 1,
              endLine: 2,
            },
          },
          {
            id: "3",
            score: 0.6,
            payload: null,
          },
        ] as never)
        const restore = stub()

        try {
          const tool = await initTool()
          const result = await rt.runPromise(tool.execute({ query: "verify token" }, baseCtx))

          expect(result.metadata.results).toEqual([
            {
              filePath: "src/auth/index.ts",
              score: 0.812345,
              startLine: 10,
              endLine: 18,
              codeChunk: "export const verify = () => true",
            },
          ])
          expect(result.output).toContain('Found 1 result for "verify token".')
          expect(result.output).toContain("1. src/auth/index.ts:10-18 (score 0.8123)")
          expect(result.output).toContain("export const verify = () => true")
        } finally {
          restore()
          search.mockRestore()
        }
      },
    })
  })

  test("rejects paths outside the workspace", async () => {
    await using tmp = await tmpdir({ git: true })
    await provideTestInstance({
      directory: tmp.path,
      fn: async () => {
        const search = spyOn(ChipMateIndexing, "search").mockResolvedValue([])

        try {
          const tool = await initTool()
          expect(rt.runPromise(tool.execute({ query: "auth", path: "../outside" }, baseCtx))).rejects.toThrow(
            "path must be within the current workspace: ../outside",
          )
          expect(search).not.toHaveBeenCalled()
        } finally {
          search.mockRestore()
        }
      },
    })
  })

  test("returns a short fallback without asking permission when indexing is not ready", async () => {
    await using tmp = await tmpdir({ git: true })
    await provideTestInstance({
      directory: tmp.path,
      fn: async () => {
        const ready = spyOn(ChipMateIndexing, "ready").mockReturnValue(false)
        const search = spyOn(ChipMateIndexing, "search").mockResolvedValue([])
        const requests: unknown[] = []

        try {
          const tool = await initTool()
          const result = await rt.runPromise(
            tool.execute(
              { query: "session recovery" },
              {
                ...baseCtx,
                ask: (req) => {
                  requests.push(req)
                  return Effect.void
                },
              },
            ),
          )

          expect(result.output).toContain("Semantic index is not ready yet")
          expect(result.output).toContain("do not repeatedly retry semantic_search")
          expect(result.output.length).toBeLessThan(240)
          expect(requests).toHaveLength(0)
          expect(search).not.toHaveBeenCalled()
        } finally {
          ready.mockRestore()
          search.mockRestore()
        }
      },
    })
  })

  test("marks empty in-progress results as inconclusive", async () => {
    await using tmp = await tmpdir({ git: true })
    await provideTestInstance({
      directory: tmp.path,
      fn: async () => {
        const search = spyOn(ChipMateIndexing, "search").mockResolvedValue([])
        const restore = stub("In Progress")

        try {
          const tool = await initTool()
          const result = await rt.runPromise(tool.execute({ query: "startup flow" }, baseCtx))

          expect(result.output).toContain("No conclusive semantic results yet")
          expect(result.output).not.toContain("No relevant code found")
        } finally {
          restore()
          search.mockRestore()
        }
      },
    })
  })
  test("等待期间索引失效时不报告无搜索结果", async () => {
    await using tmp = await tmpdir({ git: true })
    await provideTestInstance({ directory: tmp.path, fn: async () => {
      const restore = stub()
      const search = spyOn(ChipMateIndexing, "search").mockImplementation(async () => {
        spyOn(ChipMateIndexing, "ready").mockReturnValue(false)
        return []
      })
      try {
        const tool = await initTool()
        const result = await rt.runPromise(tool.execute({ query: "等待索引" }, baseCtx))
        expect(result.output).not.toContain("No relevant")
        expect(result.output).toContain("index is not ready yet")
      } finally { restore(); search.mockRestore() }
    } })
  })

})
