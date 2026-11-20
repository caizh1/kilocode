import { expect, test } from "bun:test"
import { mkdir, readFile, readdir, symlink } from "node:fs/promises"
import path from "node:path"
import { existsSync } from "node:fs"
import { Global } from "@opencode-ai/core/global"
import { Server } from "../../src/server/server"
import { assertWindowsIndexPaths, inventory, preflight } from "../../src/chipmate/index-storage-files"
import { ProjectIndexStorage } from "../../src/chipmate/index-storage"
import { createIndexingHost } from "../../src/chipmate/indexing-host"
import type { Event, Request, Result } from "../../src/chipmate/indexing-worker-protocol"
import { tmpdir } from "../fixture/fixture"
import { workspaceIndexEntries } from "@chipmate/chipmate-indexing/engine"

const complete = { state: "Complete" as const, message: "索引就绪", processedFiles: 1, totalFiles: 1, percent: 100 }

async function writeIndex(root: string, workspace: string, value: string) {
  const name = workspaceIndexEntries(root, workspace)[0]!
  await Bun.write(path.join(root, name), value)
  return name
}

async function until<T>(load: () => Promise<T>, done: (value: T) => boolean) {
  const expires = Date.now() + 20_000
  let result: T
  do {
    result = await load()
    if (done(result)) return result
    await Bun.sleep(25)
  } while (Date.now() < expires)
  throw new Error(`状态未在限时内到达：${JSON.stringify(result)}`)
}

test("迁移只释放已验证归属当前项目的旧索引，清理后保持暂停", async () => {
  await using tmp = await tmpdir({ git: true })
  const root = path.join(tmp.path, "legacy")
  const workspace = tmp.path
  const name = await writeIndex(root, workspace, "当前项目索引")
  const other = await writeIndex(root, path.join(workspace, "other"), "其他项目索引")
  const storage = new ProjectIndexStorage(root, workspace)
  const usage = await storage.use()
  const reader = await storage.use()

  try {
    await storage.migrate(
      usage.token,
      new AbortController().signal,
      async () => {
        throw new Error("不应暂停其他窗口")
      },
      async () => complete,
      async () => {},
      async () => {},
    )
    expect((await storage.current())?.phase).toBe("waiting")
    await reader.release()

    await storage.migrate(
      usage.token,
      new AbortController().signal,
      async () => {},
      async (target) => {
        expect(await readFile(path.join(target, name), "utf8")).toBe("当前项目索引")
        expect(await readFile(path.join(root, name), "utf8")).toBe("当前项目索引")
        return complete
      },
      async () => {},
      async () => {},
    )

    expect((await storage.current())?.root).toBe(storage.home)
    expect((await storage.current())?.released).toBeGreaterThan(0)
    expect(existsSync(path.join(root, name))).toBe(false)
    expect(await readFile(path.join(root, other), "utf8")).toBe("其他项目索引")
    expect(
      (await Bun.$`git -C ${workspace} check-ignore ${path.join(storage.home, name)}`.nothrow().quiet()).exitCode,
    ).toBe(0)
    await expect(storage.action("delete", (await storage.current())!.revision)).rejects.toThrow("其他窗口")
  } finally {
    await Promise.all([usage.release(), reader.release()])
  }

  await storage.action("delete", (await storage.current())!.revision)
  expect((await storage.resolve()).phase).toBe("paused")
  expect(existsSync(path.join(storage.home, name))).toBe(false)
  await storage.action("enable", (await storage.current())!.revision)
  expect((await storage.resolve()).phase).toBe("ready")
})

test("新索引读取失败时保留旧索引，且允许选择可用备用目录", async () => {
  await using tmp = await tmpdir()
  const root = path.join(tmp.path, "legacy")
  const workspace = path.join(tmp.path, "workspace")
  const alternate = path.join(tmp.path, "alternate")
  await Promise.all([mkdir(workspace), mkdir(alternate)])
  const name = await writeIndex(root, workspace, "旧索引可用")
  const storage = new ProjectIndexStorage(root, workspace)
  const usage = await storage.use()

  try {
    await storage.migrate(
      usage.token,
      new AbortController().signal,
      async () => {},
      async () => {
        throw new Error("读取失败")
      },
      async () => {
        throw new Error("不应切换")
      },
      async () => {},
    )
    expect((await storage.current())?.phase).toBe("blocked")
    expect(await readFile(path.join(root, name), "utf8")).toBe("旧索引可用")
    expect(existsSync(storage.home)).toBe(false)
    await storage.action("location", (await storage.current())!.revision, alternate)
    await storage.migrate(
      usage.token,
      new AbortController().signal,
      async () => {},
      async () => complete,
      async () => {},
      async () => {},
    )
    const row = (await storage.current())!
    expect(row.root.startsWith(alternate + path.sep)).toBe(true)
    expect(existsSync(path.join(root, name))).toBe(false)
    expect(await readFile(path.join(row.root, name), "utf8")).toBe("旧索引可用")
  } finally {
    await usage.release()
  }
})

test.skipIf(process.platform === "win32")("项目索引目录指向链接时拒绝写入并保持旧索引", async () => {
  await using tmp = await tmpdir()
  const root = path.join(tmp.path, "legacy")
  const workspace = path.join(tmp.path, "workspace")
  const target = path.join(tmp.path, "target")
  await Promise.all([mkdir(workspace), mkdir(target)])
  await symlink(target, path.join(workspace, ".chipmate-v2"), "dir")
  const name = await writeIndex(root, workspace, "旧索引")
  const storage = new ProjectIndexStorage(root, workspace)
  const usage = await storage.use()
  try {
    await storage.migrate(
      usage.token,
      new AbortController().signal,
      async () => {},
      async () => complete,
      async () => {},
      async () => {},
    )
    expect((await storage.current())?.phase).toBe("blocked")
    expect(existsSync(path.join(target, "index"))).toBe(false)
    expect(await readFile(path.join(root, name), "utf8")).toBe("旧索引")
  } finally {
    await usage.release()
  }
})

test("从 1.2.44 的路径受阻状态升级，真实 worker 自动迁移并在重启后查询代码证据", async () => {
  await using tmp = await tmpdir({ git: true })
  const workspace = tmp.path
  const root = path.join(workspace, ".chipmate-v2", "legacy-test")
  await Bun.write(path.join(workspace, "sample.c"), "int persistent_index_symbol(void) { return 23; }\n")
  const platform = process.env.CHIPMATE_PLATFORM
  const product = process.env.CHIPMATE_PRODUCT_PROFILE
  const responses = new Map<number, Result>()
  const host = createIndexingHost((message: Result | Event) => {
    if (message.type === "result") responses.set(message.id, message)
  })
  const config = { enabled: false, embedderProvider: "openai-compatible" as const }
  const input = { directory: workspace, root, config }
  try {
    delete process.env.CHIPMATE_PLATFORM
    await host.handle({ type: "request", method: "init", id: 1, input })
    expect(responses.get(1)?.ok).toBe(true)
    const question = (id: number): Request => ({
      type: "request",
      method: "queryEvidence",
      id,
      input: { query: "persistent_index_symbol", retrievalMode: "graph-only" },
    })
    const before = await until(
      async () => {
        await host.handle(question(2))
        return responses.get(2)
      },
      (result) =>
        result?.ok === true && result.method === "queryEvidence" && JSON.stringify(result.value).includes("sample.c"),
    )
    const store = new ProjectIndexStorage(root, workspace)
    const legacy = await store.lock(() => store.resolve())
    const projects = path.join(store.catalog, "projects")
    const [key] = await readdir(projects)
    await Bun.write(
      path.join(projects, key!, "state.json"),
      JSON.stringify({
        ...legacy,
        phase: "blocked",
        message: "项目索引文件路径超过 Windows 写入预算",
      }),
    )
    const files = await inventory(root, workspace)
    const postings = files.find(
      (file) =>
        file.name.startsWith("codepostings" + path.sep) &&
        file.name.endsWith(".jsonl") &&
        file.name.split(path.sep).includes("docs"),
    )
    const graph = files.find(
      (file) => file.name.startsWith("codegraph" + path.sep) && file.name.split(path.sep).includes("shards"),
    )
    expect(postings).toBeDefined()
    expect(graph).toBeDefined()
    const windows = String.raw`D:\Workspace\UFS\new\Jaguar3030`
    const target = path.win32.join(windows, ".chipmate-v2", "index", "0123456789ab")
    const stage = target + ".m12345678"
    expect(path.win32.join(stage, postings!.name)).toHaveLength(267)
    expect(path.win32.join(stage, postings!.target!)).toHaveLength(191)
    expect(() => assertWindowsIndexPaths(target, stage, windows, [{ ...postings!, target: undefined }])).toThrow(
      "写入预算",
    )
    assertWindowsIndexPaths(target, stage, windows, files)
    const originals = await Promise.all([postings!, graph!].map((file) => readFile(path.join(root, file.name))))
    process.env.CHIPMATE_PLATFORM = "vscode"
    process.env.CHIPMATE_PRODUCT_PROFILE = "chipmate-v2"
    await host.handle({ type: "request", method: "init", id: 3, input })
    expect(responses.get(3)?.ok).toBe(true)
    await host.handle(question(4))
    expect(JSON.stringify(responses.get(4))).toContain("sample.c")
    const row = await until(
      () => store.current(),
      (value) => value?.phase === "ready" || value?.phase === "blocked",
    )
    expect(row?.phase, row?.message).toBe("ready")
    expect(row?.root).toBe(store.home)
    expect(row?.released).toBeGreaterThan(0)
    for (const [i, file] of [postings!, graph!].entries()) {
      const name = path.join(i === 0 ? "p" : "g", ...file.name.split(path.sep).slice(2))
      expect(await readFile(path.join(store.home, name))).toEqual(originals[i]!)
      expect(existsSync(path.join(root, file.name))).toBe(false)
    }
    await host.handle({ type: "request", method: "init", id: 6, input })
    expect(responses.get(6)?.ok).toBe(true)
    await host.handle(question(5))
    expect(JSON.stringify(responses.get(5))).toContain("sample.c")
    expect(existsSync(path.join(store.home, "codegraph"))).toBe(false)
    expect(existsSync(path.join(store.home, "codepostings"))).toBe(false)
    expect(before?.ok).toBe(true)
  } finally {
    await host.dispose()
    if (platform === undefined) delete process.env.CHIPMATE_PLATFORM
    else process.env.CHIPMATE_PLATFORM = platform
    if (product === undefined) delete process.env.CHIPMATE_PRODUCT_PROFILE
    else process.env.CHIPMATE_PRODUCT_PROFILE = product
  }
}, 30_000)

test("原生 LanceDB 在迁移期间和切换后继续提供代码及文档检索", async () => {
  await using tmp = await tmpdir({ git: true })
  const workspace = tmp.path
  const root = path.join(workspace, ".chipmate-v2", "legacy-test")
  await Promise.all([
    Bun.write(
      path.join(workspace, "sample.ts"),
      [
        "export function migrationVectorSymbol(input: number): number {",
        "  let output = input;",
        ...Array.from({ length: 16 }, (_, i) => `  output += input ^ ${i};`),
        "  return output + 23;",
        "}",
      ].join("\n"),
    ),
    Bun.write(path.join(workspace, "guide.md"), "# 索引迁移\n\n固定文档内容用于迁移向量验证。\n"),
  ])
  const platform = process.env.CHIPMATE_PLATFORM
  const product = process.env.CHIPMATE_PRODUCT_PROFILE
  const probes = new Map<string, number[]>()
  const requests: string[][] = []
  const embedding = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const { input: body } = (await request.json()) as { input: string | string[] }
      const texts = Array.isArray(body) ? body : [body]
      requests.push(texts)
      if (texts.length === 12) {
        texts.forEach((text, i) => {
          probes.set(
            text,
            Array.from({ length: 32 }, (_, j) =>
              j === i % 6 ? 1 : j === (i % 6) + 10 && i >= 6 ? 0.15 : 0.01 + j / 10_000,
            ),
          )
        })
      }
      return Response.json({
        object: "list",
        model: "fixture-model",
        data: texts.map((text, index) => ({
          object: "embedding",
          index,
          embedding: probes.get(text) ?? Array.from({ length: 32 }, (_, i) => (i === 26 ? 1 : 0.01 + i / 10_000)),
        })),
        usage: { prompt_tokens: 1, total_tokens: 1 },
      })
    },
  })

  const responses = new Map<number, Result>()
  const events: Event[] = []
  const host = createIndexingHost((message) => {
    if (message.type === "result") responses.set(message.id, message)
    else events.push(message)
  })
  const config = {
    enabled: true,
    embedderProvider: "openai-compatible" as const,
    vectorStoreProvider: "lancedb" as const,
    dimensionMode: "fixed" as const,
    modelId: "fixture-model",
    modelDimension: 32,
    openAiCompatibleBaseUrl: `http://127.0.0.1:${embedding.port}/v1`,
    documents: { enabled: true, paths: ["."] },
  }
  try {
    delete process.env.CHIPMATE_PLATFORM
    process.env.CHIPMATE_PRODUCT_PROFILE = "chipmate-v2"
    await host.handle({ type: "request", id: 1, method: "init", input: { directory: workspace, root, config } })
    expect(responses.get(1)?.ok).toBe(true)
    await until(
      async () => events.findLast((event) => event.event === "status"),
      (event) =>
        event?.event === "status" &&
        event.data.pipelines?.rag.state === "Complete" &&
        event.data.pipelines.documents.state === "Complete",
    )
    const search = async (id: number, method: "search" | "documentSearch", query: string) => {
      await host.handle({ type: "request", id, method, input: { query } })
      return JSON.stringify(responses.get(id))
    }
    expect(await search(2, "search", "value returned by migration function")).toContain("sample.ts")
    expect(await search(3, "documentSearch", "索引迁移")).toContain("guide.md")

    process.env.CHIPMATE_PLATFORM = "vscode"
    await host.handle({ type: "request", id: 4, method: "init", input: { directory: workspace, root, config } })
    expect(responses.get(4)?.ok).toBe(true)
    const store = new ProjectIndexStorage(root, workspace)
    await until(
      () => store.current(),
      (value) => value?.phase === "verifying",
    )
    expect(
      await until(
        () => search(5, "search", "value returned by migration function"),
        (value) => value.includes("sample.ts"),
      ),
    ).toContain("sample.ts")
    expect(
      await until(
        () => search(6, "documentSearch", "索引迁移"),
        (value) => value.includes("guide.md"),
      ),
    ).toContain("guide.md")

    expect((await store.current())?.root).toBe(root)
    const row = await until(
      () => store.current(),
      (value) => value?.phase === "ready" || value?.phase === "blocked",
    )
    expect(row?.phase, row?.message).toBe("ready")
    expect(row?.released).toBeGreaterThan(0)
    expect(await search(7, "search", "value returned by migration function")).toContain("sample.ts")
    expect(await search(8, "documentSearch", "索引迁移")).toContain("guide.md")
    // 代码和文档原文分别只嵌入一次。运行时探测与用户查询另由正式检索执行。
    expect(requests.flat().filter((text) => text.includes("return output + 23"))).toHaveLength(1)
    expect(requests.flat().filter((text) => text.includes("固定文档内容用于迁移向量验证"))).toHaveLength(1)
  } finally {
    await host.dispose()
    embedding.stop(true)
    if (platform === undefined) delete process.env.CHIPMATE_PLATFORM
    else process.env.CHIPMATE_PLATFORM = platform
    if (product === undefined) delete process.env.CHIPMATE_PRODUCT_PROFILE
    else process.env.CHIPMATE_PRODUCT_PROFILE = product
  }
}, 45_000)

test("项目短目录再次迁移后，按原布局释放旧分片并保留其他工作区数据", async () => {
  await using tmp = await tmpdir()
  const legacy = path.join(tmp.path, "legacy")
  const alternate = path.join(tmp.path, "alternate")
  await mkdir(alternate)
  const entry = workspaceIndexEntries(legacy, tmp.path).find((name) => name.startsWith("codepostings" + path.sep))!
  const suffix = path.join("v3", "docs", "generation", "sample.jsonl")
  await Bun.write(path.join(legacy, entry, suffix), "持久化的关键词索引")
  const other = path.join(legacy, "p", suffix)
  await Bun.write(other, "共享目录的其他内容")
  const store = new ProjectIndexStorage(legacy, tmp.path)
  const usage = await store.use()
  const migrate = () =>
    store.migrate(
      usage.token,
      new AbortController().signal,
      async () => {},
      async () => complete,
      async () => {},
      async () => {},
    )
  try {
    await migrate()
    expect((await store.current())?.phase).toBe("ready")
    await store.action("location", (await store.current())!.revision, alternate)
    await migrate()
    const row = (await store.current())!
    expect(row.phase).toBe("ready")
    expect(await readFile(path.join(row.root, "p", suffix), "utf8")).toBe("持久化的关键词索引")
    expect(existsSync(store.home)).toBe(false)
    await usage.release()
    await store.action("delete", row.revision)
    expect(existsSync(path.join(row.root, "p", suffix))).toBe(false)
    expect(await readFile(other, "utf8")).toBe("共享目录的其他内容")
  } finally {
    await usage.release()
  }
})

test("目标磁盘空间预检在复制前拒绝无法容纳的索引", async () => {
  await using tmp = await tmpdir()
  const root = path.join(tmp.path, "target")
  const files = [{ name: "cache", bytes: Number.MAX_SAFE_INTEGER, allocated: 0, stamp: 0 }]
  await expect(preflight(root, root + ".m", tmp.path, files)).rejects.toThrow("磁盘空间不足")
  expect(existsSync(root)).toBe(false)
})

test("真实索引 HTTP 路由拒绝过期操作并持久化暂停状态", async () => {
  await using tmp = await tmpdir({
    git: true,
    config: { plugin: ["@chipmate/chipmate-indexing"], indexing: { enabled: false } },
  })
  const platform = process.env.CHIPMATE_PLATFORM
  const product = process.env.CHIPMATE_PRODUCT_PROFILE
  const root = path.join(Global.Path.state, "indexing")
  const store = new ProjectIndexStorage(root, tmp.path)
  const name = await writeIndex(root, tmp.path, "目标项目的旧索引")
  const password = process.env.CHIPMATE_SERVER_PASSWORD
  const username = process.env.CHIPMATE_SERVER_USERNAME
  const relayUrl = process.env.CHIPMATE_AI_RELAY_URL
  const relayKey = process.env.CHIPMATE_AI_RELAY_KEY
  const relay = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: (request) =>
      new Response(null, {
        status:
          new URL(request.url).pathname === "/status" && request.headers.get("x-chipmate-relay") === "test" ? 200 : 401,
      }),
  })
  process.env.CHIPMATE_AI_RELAY_URL = `http://127.0.0.1:${relay.port}`
  process.env.CHIPMATE_AI_RELAY_KEY = "test"
  process.env.CHIPMATE_SERVER_PASSWORD = "storage-test-password"
  process.env.CHIPMATE_SERVER_USERNAME = "chipmate"
  const app = Server.Default().app
  const call = async (payload?: { action: string; revision: number }) => {
    const response = await app.request("/indexing/storage", {
      method: payload ? "POST" : "GET",
      headers: {
        "x-chipmate-directory": encodeURIComponent(tmp.path),
        "Content-Type": "application/json",
        Authorization: `Basic ${Buffer.from("chipmate:storage-test-password").toString("base64")}`,
      },
      body: payload ? JSON.stringify(payload) : undefined,
    })
    expect(response.status).toBe(200)
    return response.json()
  }
  try {
    process.env.CHIPMATE_PLATFORM = "vscode"
    process.env.CHIPMATE_PRODUCT_PROFILE = "chipmate-v2"
    await store.lock(() => store.resolve())
    const row = (await call()).projects.find((item: { workspace: string }) => item.workspace === tmp.path)
    expect(row).toBeDefined()
    expect((await call({ action: "delete", revision: row.revision + 1 })).error).toContain("状态已变化")
    expect(existsSync(path.join(root, name))).toBe(true)
    expect(await call({ action: "delete", revision: row.revision })).toEqual({ ok: true })
    const paused = await new ProjectIndexStorage(root, tmp.path).resolve()
    expect(paused.phase).toBe("paused")
    expect(existsSync(path.join(root, name))).toBe(false)
  } finally {
    relay.stop(true)
    if (relayUrl === undefined) delete process.env.CHIPMATE_AI_RELAY_URL
    else process.env.CHIPMATE_AI_RELAY_URL = relayUrl
    if (relayKey === undefined) delete process.env.CHIPMATE_AI_RELAY_KEY
    else process.env.CHIPMATE_AI_RELAY_KEY = relayKey
    if (password === undefined) delete process.env.CHIPMATE_SERVER_PASSWORD
    else process.env.CHIPMATE_SERVER_PASSWORD = password
    if (username === undefined) delete process.env.CHIPMATE_SERVER_USERNAME
    else process.env.CHIPMATE_SERVER_USERNAME = username
    if (platform === undefined) delete process.env.CHIPMATE_PLATFORM
    else process.env.CHIPMATE_PLATFORM = platform
    if (product === undefined) delete process.env.CHIPMATE_PRODUCT_PROFILE
    else process.env.CHIPMATE_PRODUCT_PROFILE = product
  }
})

test("取消迁移后继续保留旧索引，且下一次重试能够完成", async () => {
  await using tmp = await tmpdir()
  const root = path.join(tmp.path, "legacy")
  const name = await writeIndex(root, tmp.path, "取消后仍可读取")
  const storage = new ProjectIndexStorage(root, tmp.path)
  const usage = await storage.use()
  const release = Promise.withResolvers<void>()
  const signal = new AbortController()
  try {
    const task = storage.migrate(
      usage.token,
      signal.signal,
      () => release.promise,
      async () => complete,
      async () => {},
      async () => {},
    )
    const row = await until(
      () => storage.current(),
      (record) => record?.phase === "copying",
    )
    await storage.action("cancel", row!.revision)
    release.resolve()
    await task
    const cancelled = (await storage.current())!
    expect(cancelled.phase).toBe("cancelled")
    expect(existsSync(storage.home)).toBe(false)
    expect(await readFile(path.join(root, name), "utf8")).toBe("取消后仍可读取")
    await storage.action("retry", cancelled.revision)
    await storage.migrate(
      usage.token,
      signal.signal,
      async () => {},
      async () => complete,
      async () => {},
      async () => {},
    )
    expect((await storage.current())?.phase).toBe("ready")
  } finally {
    release.resolve()
    signal.abort()
    await usage.release()
  }
})
