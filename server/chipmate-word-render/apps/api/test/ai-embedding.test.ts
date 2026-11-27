import assert from "node:assert/strict"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { createServer } from "node:http"
import test from "node:test"
import { MarketDb } from "@chipmate/market-db"
import { build } from "../src/index.ts"
import { authentication, deviceTokens } from "./auth-fixture.ts"
import { AiStatistics } from "../../../../../packages/chipmate-vscode/src/services/ai-statistics.ts"
import { AiRelay } from "../../../../../packages/chipmate-vscode/src/services/ai-relay.ts"
import { relayFetch } from "../../../../../packages/core/src/chipmate/ai-relay.ts"
// 跨包实现由其自身 tsconfig 校验，集成测试按正式模块文件加载。
const modulePath = resolve("../../packages/chipmate-indexing/src/indexing/embedders/openai-compatible.ts")
const { OpenAICompatibleEmbedder } = await import(modulePath)

test("实际 Embedding 实现：兼容 SDK 与完整端点均走本机直连并记录索引操作", async () => {
  const dir = await mkdtemp(join(tmpdir(), "chipmate-ai-embedding-")),
    db = new MarketDb({ dir })
  const upstream = createServer(async (req, res) => {
    const chunks: Buffer[] = []
    for await (const chunk of req) chunks.push(chunk)
    const body = JSON.parse(Buffer.concat(chunks).toString())
    assert.equal(req.headers.authorization, "Bearer embedding-personal-key")
    assert.equal(body.dimensions, undefined)
    res.setHeader("content-type", "application/json")
    res.end(
      JSON.stringify({
        object: "list",
        model: body.model,
        data: body.input.map((_: string, index: number) => ({
          index,
          object: "embedding",
          embedding: Buffer.from(new Float32Array([0.1, 0.2, 0.3]).buffer).toString("base64"),
        })),
        usage: { prompt_tokens: 8, total_tokens: 8 },
      }),
    )
  })
  await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve))
  const address = upstream.address()
  assert.ok(address && typeof address !== "string")
  const baseURL = `http://127.0.0.1:${address.port}/v1`
  const app = build(db, { auth: await authentication(db) })
  const server = await app.listen({ port: 0, host: "127.0.0.1" }),
    tokens = await deviceTokens(app)
  const original = globalThis.fetch,
    platform = process.env.CHIPMATE_PLATFORM
  const identity = async () => ({ server, token: tokens.accessToken, userId: tokens.user.id, generation: 0 })
  const statistics = new AiStatistics(join(dir, "queue"), identity)
  await statistics.start()
  const relay = new AiRelay(identity, original, statistics)
  await relay.start()
  const env = relay.environment(),
    client = relayFetch(original, { url: env.CHIPMATE_AI_RELAY_URL, key: env.CHIPMATE_AI_RELAY_KEY })
  // 只包围模型请求；同进程测试网关仍使用原始传输，防止人工递归回环。
  globalThis.fetch = (input, init) =>
    String(input).startsWith(baseURL) && new Headers(init?.headers).get("x-chipmate-feature") === "indexing/embeddings"
      ? client(input, init)
      : original(input, init)
  process.env.CHIPMATE_PLATFORM = "vscode"
  try {
    for (const endpoint of [baseURL, `${baseURL}/embeddings`]) {
      const embedder = new OpenAICompatibleEmbedder(endpoint, "embedding-personal-key", "embedding-test")
      const result = await embedder.createEmbeddings(["测试代码片段"])
      assert.equal(result.embeddings.length, 1)
      assert.equal(result.embeddings[0]?.length, 3)
    }
    await new Promise((resolve) => setTimeout(resolve, 30))
    await statistics.flush(true)
    const records = await db.aiAudit<{
      items: Array<{ user_id: string; feature: string; operation_id: string; attempt: number; input_tokens: number }>
    }>({ action: "query", query: {} })
    assert.equal(records.items.length, 2)
    assert.ok(
      records.items.every(
        (row) =>
          row.user_id === tokens.user.id &&
          row.feature === "indexing/embeddings" &&
          row.operation_id &&
          row.attempt === 1 &&
          row.input_tokens === 8,
      ),
    )
  } finally {
    globalThis.fetch = original
    if (platform === undefined) delete process.env.CHIPMATE_PLATFORM
    else process.env.CHIPMATE_PLATFORM = platform
    await relay.dispose()
    await statistics.dispose()
    await app.close()
    await db.close()
    upstream.closeAllConnections()
    await new Promise<void>((resolve) => upstream.close(() => resolve()))
    await rm(dir, { recursive: true, force: true })
  }
})
