import { describe, expect, test } from "bun:test"
import { createHash } from "crypto"
import { mkdir, mkdtemp, rm, writeFile } from "fs/promises"
import { tmpdir } from "os"
import path from "path"
import { CodeIndexConfigManager } from "../../../src/indexing/config-manager"
import { ExactCodeSearch } from "../../../src/indexing/exact-code-search"
import type { IEmbedder, IVectorStore, VectorStoreSearchResult } from "../../../src/indexing/interfaces"
import { CodeIndexSearchService } from "../../../src/indexing/search-service"
import { CodeIndexStateManager } from "../../../src/indexing/state-manager"
import { WorktreeOverlay } from "../../../src/indexing/worktree-overlay"

const result = (filePath: string, score: number, codeChunk = filePath, fileHash?: string): VectorStoreSearchResult => ({
  id: `${filePath}:${score}`,
  score,
  payload: { filePath, fileHash, codeChunk, startLine: 1, endLine: 1 },
})

const store = (results: VectorStoreSearchResult[], limits: number[]): IVectorStore =>
  ({
    async search(_vector, _prefix, _score, limit) {
      limits.push(limit ?? results.length)
      return results.slice(0, limit)
    },
  }) as unknown as IVectorStore

const embedder = (calls: string[][]): IEmbedder => ({
  async createEmbeddings(texts) {
    calls.push(texts)
    return { embeddings: [[1, 2, 3]] }
  },
  async validateConfiguration() {
    return { valid: true }
  },
  get embedderInfo() {
    return { name: "openai" }
  },
})

const config = (fileExtensions?: string[]) =>
  new CodeIndexConfigManager({
    enabled: true,
    embedderProvider: "openai",
    openAiKey: "test",
    vectorStoreProvider: "lancedb",
    searchMaxResults: 2,
    fileExtensions,
  })

describe("CodeIndexSearchService worktree search", () => {
  test("serves a compatible last-known-good store while a candidate configuration is in Error", async () => {
    const limits: number[] = []
    const state = new CodeIndexStateManager()
    state.setSystemState("Error", "candidate rejected")
    const active = store([result("src/good.c", 0.9)], limits)
    active.hasIndexedData = async () => true
    const service = new CodeIndexSearchService(config([".c"]), state, embedder([]), active)

    expect((await service.searchIndex("recovery path"))[0]?.payload?.filePath).toBe("src/good.c")
  })

  test("does not query vectors from Error when no compatible active store exists", async () => {
    const state = new CodeIndexStateManager()
    state.setSystemState("Error", "candidate rejected")
    const inactive = store([], [])
    inactive.hasIndexedData = async () => false
    const service = new CodeIndexSearchService(config([".c"]), state, embedder([]), inactive)

    await expect(service.searchIndex("recovery path")).rejects.toThrow("Current state: Error")
  })

  test("filters stale results using one vector query", async () => {
    const limits: number[] = []
    const state = new CodeIndexStateManager()
    state.setSystemState("Indexed")
    const service = new CodeIndexSearchService(
      config([".php"]),
      state,
      embedder([]),
      store([result("src/old.ts", 0.99), result("src/first.php", 0.9), result("src/second.php", 0.8)], limits),
    )

    const results = await service.searchIndex("semantic query")

    expect(limits).toEqual([2])
    expect(results.map((item) => item.payload?.filePath)).toEqual(["src/first.php"])
  })

  test("never returns Markdown from Code RAG even when explicitly configured", async () => {
    const state = new CodeIndexStateManager()
    state.setSystemState("Indexed")
    const service = new CodeIndexSearchService(
      config([".ts", ".md", ".markdown"]),
      state,
      embedder([]),
      store([result("README.md", 0.99), result("src/main.ts", 0.9), result("guide.markdown", 0.88)], []),
    )

    const results = await service.searchIndex("semantic query")

    expect(results.map((item) => item.payload?.filePath)).toEqual(["src/main.ts"])
  })

  test("精确查找短函数定义，带注释且被调用点包围时也优先返回定义", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "exact-code-search-"))
    const state = new CodeIndexStateManager()
    state.setSystemState("Indexed")
    const limits: number[] = []
    const calls: string[][] = []
    try {
      await mkdir(path.join(root, "src"))
      await mkdir(path.join(root, "src_mock"))
      await writeFile(path.join(root, "src/first.c"), "int other(int port) { if (ready(port)) { return 1; } return 0; }")
      await writeFile(path.join(root, "src/prototype.c"), "int ready(int port);")
      await writeFile(path.join(root, "src/target.c"), "int ready(int port) /* 状态 */ { return 1; }")
      await writeFile(path.join(root, "src_mock/bad.c"), "int ready(int port) { return 0; }")
      const service = new CodeIndexSearchService(
        config([".c"]), state, embedder(calls),
        store([result("src/first.c", 0.99), result("src/target.c", 0.61)], limits),
        undefined, new ExactCodeSearch(root),
      )
      const exact = await service.searchIndex("ready", "src")
      expect(exact.map((item) => [item.payload?.filePath, item.payload?.matchKind])).toEqual([
        ["src/target.c", "definition"], ["src/prototype.c", "declaration"],
      ])
      const semantic = await service.searchIndex("initialize flash translation layer")
      expect(semantic.map((item) => item.payload?.filePath)).toEqual(["src/first.c", "src/target.c"])
      expect(calls).toEqual([["initialize flash translation layer"]])
      expect(limits).toEqual([2])
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  test("embeds once, hides baseline paths, and merges the current delta", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "search-worktree-"))
    const main = await mkdtemp(path.join(tmpdir(), "search-main-"))
    const content = "src/base.ts"
    const hash = createHash("sha256").update(content).digest("hex")
    await mkdir(path.join(root, "src"), { recursive: true })
    await mkdir(path.join(main, "src"), { recursive: true })
    await writeFile(path.join(root, "src/base.ts"), content)
    await writeFile(path.join(main, "src/base.ts"), content)
    const overlay = new WorktreeOverlay(
      root,
      main,
      new Map([
        ["src/changed.ts", "base"],
        ["src/base.ts", hash],
      ]),
    )
    overlay.reconcile({
      [path.join(root, "src/changed.ts")]: "changed",
      [path.join(root, "src/base.ts")]: hash,
    })

    const baseLimits: number[] = []
    const deltaLimits: number[] = []
    const calls: string[][] = []
    const state = new CodeIndexStateManager()
    state.setSystemState("Indexed")
    const service = new CodeIndexSearchService(
      config(),
      state,
      embedder(calls),
      store([result("src/changed.ts", 0.9, "worktree")], deltaLimits),
      {
        store: store([result("src/changed.ts", 0.99), result("src/base.ts", 0.8, "src/base.ts", hash)], baseLimits),
        overlay,
      },
    )

    const results = await service.searchIndex("semantic query")

    expect(calls).toEqual([["semantic query"]])
    expect(results.map((item) => item.payload?.codeChunk)).toEqual(["worktree", "src/base.ts"])
    expect(baseLimits).toEqual([2, 4])
    expect(deltaLimits).toEqual([2])
  })

  test("rejects live baseline results after the primary checkout changes", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "search-worktree-"))
    const main = await mkdtemp(path.join(tmpdir(), "search-main-"))
    const content = "export const value = 'worktree'"
    const hash = createHash("sha256").update(content).digest("hex")
    await writeFile(path.join(root, "file.ts"), content)
    await writeFile(path.join(main, "file.ts"), "export const value = 'primary-only'")

    const overlay = new WorktreeOverlay(root, main, new Map([["file.ts", hash]]))
    overlay.reconcile({ [path.join(root, "file.ts")]: hash })
    const state = new CodeIndexStateManager()
    state.setSystemState("Indexed")
    const service = new CodeIndexSearchService(config(), state, embedder([]), store([], []), {
      store: store(
        [
          result(
            "file.ts",
            0.99,
            "export const value = 'primary-only'",
            createHash("sha256").update("export const value = 'primary-only'").digest("hex"),
          ),
        ],
        [],
      ),
      overlay,
    })

    expect(await service.searchIndex("semantic query")).toEqual([])
  })

  test("over-fetches when shadowed baseline results consume the first page", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "search-worktree-"))
    const main = await mkdtemp(path.join(tmpdir(), "search-main-"))
    const hash = (content: string) => createHash("sha256").update(content).digest("hex")
    await mkdir(path.join(root, "src"), { recursive: true })
    await mkdir(path.join(main, "src"), { recursive: true })
    await Promise.all(
      ["c", "d"].flatMap((name) => [
        writeFile(path.join(root, `src/${name}.ts`), `src/${name}.ts`),
        writeFile(path.join(main, `src/${name}.ts`), `src/${name}.ts`),
      ]),
    )
    const overlay = new WorktreeOverlay(
      root,
      main,
      new Map([
        ["src/a.ts", "a"],
        ["src/b.ts", "b"],
        ["src/c.ts", hash("src/c.ts")],
        ["src/d.ts", hash("src/d.ts")],
      ]),
    )
    overlay.reconcile({
      [path.join(root, "src/a.ts")]: "changed-a",
      [path.join(root, "src/b.ts")]: "changed-b",
      [path.join(root, "src/c.ts")]: hash("src/c.ts"),
      [path.join(root, "src/d.ts")]: hash("src/d.ts"),
    })

    const limits: number[] = []
    const state = new CodeIndexStateManager()
    state.setSystemState("Indexed")
    const service = new CodeIndexSearchService(config(), state, embedder([]), store([], []), {
      store: store(
        [
          result("src/a.ts", 0.99),
          result("src/b.ts", 0.98),
          result("src/c.ts", 0.8, "src/c.ts", hash("src/c.ts")),
          result("src/d.ts", 0.7, "src/d.ts", hash("src/d.ts")),
        ],
        limits,
      ),
      overlay,
    })

    const results = await service.searchIndex("semantic query")

    expect(limits).toEqual([2, 4])
    expect(results.map((item) => item.payload?.filePath)).toEqual(["src/c.ts", "src/d.ts"])
  })
})
