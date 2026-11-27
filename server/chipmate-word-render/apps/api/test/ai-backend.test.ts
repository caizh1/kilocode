import assert from "node:assert/strict"
import { mkdtemp, rm, mkdir } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { spawn } from "node:child_process"
import { createServer } from "node:http"
import test from "node:test"
import { MarketDb } from "@chipmate/market-db"
import { build } from "../src/index.ts"
import { authentication, deviceTokens } from "./auth-fixture.ts"
import { AiStatistics } from "../../../../../packages/chipmate-vscode/src/services/ai-statistics.ts"
import { AiRelay } from "../../../../../packages/chipmate-vscode/src/services/ai-relay.ts"

for (const native of [false, true])
  test(
    `源码后端 ${native ? "原生" : "SDK"}：未登录拒绝业务、登录后真实会话请求异步统计、退出后拒绝`,
    { timeout: 120000 },
    async () => {
      const dir = await mkdtemp(join(tmpdir(), "chipmate-ai-backend-")),
        db = new MarketDb({ dir: join(dir, "market") })
      const workspace = join(dir, "workspace")
      await mkdir(workspace)
      let hits = 0
      const upstream = createServer(async (req, res) => {
        hits++
        req.resume()
        res.writeHead(200, { "content-type": "text/event-stream" })
        res.write(
          'data: {"id":"test","object":"chat.completion.chunk","created":1,"model":"audit-model","choices":[{"index":0,"delta":{"role":"assistant","content":"验证完成"},"finish_reason":null}]}\n\n',
        )
        res.write(
          'data: {"id":"test","object":"chat.completion.chunk","created":1,"model":"audit-model","choices":[{"index":0,"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":12,"completion_tokens":2}}\n\n',
        )
        res.end("data: [DONE]\n\n")
      })
      await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve))
      const address = upstream.address()
      assert.ok(address && typeof address !== "string")
      const baseURL = `http://127.0.0.1:${address.port}/v1`
      const app = build(db, { auth: await authentication(db) })
      const server = await app.listen({ port: 0, host: "127.0.0.1" }),
        tokens = await deviceTokens(app)
      let authenticated = false
      const identity = async () => ({ server, token: tokens.accessToken, userId: tokens.user.id, generation: 0 })
      const statistics = new AiStatistics(join(dir, "queue"), identity)
      await statistics.start()
      const relay = new AiRelay(
        async () => {
          if (!authenticated) throw new Error("未登录")
          return identity()
        },
        fetch,
        statistics,
      )
      await relay.start()
      const child = spawn("bun", ["dev", "serve", "--port", "0", "--hostname", "127.0.0.1"], {
        cwd: resolve("../.."),
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
        env: {
          ...process.env,
          ...relay.environment(),
          CHIPMATE_PLATFORM: "vscode",
          CHIPMATE_EXPERIMENTAL_NATIVE_LLM: native ? "1" : "0",
          CHIPMATE_PRODUCT_PROFILE: "chipmate-v2",
          CHIPMATE_STORAGE_ROOT: join(dir, "storage"),
          CHIPMATE_VSCODE_GLOBAL_STORAGE: join(dir, "global"),
          CHIPMATE_SERVER_PASSWORD: "test-local-password",
          XDG_CONFIG_HOME: join(dir, "config"),
          XDG_DATA_HOME: join(dir, "data"),
          XDG_CACHE_HOME: join(dir, "cache"),
          CHIPMATE_CONFIG_CONTENT: JSON.stringify({
            model: "openai/audit-model",
            small_model: "openai/audit-model",
            provider: {
              openai: {
                npm: "@ai-sdk/openai-compatible",
                name: "审计测试",
                options: { baseURL, apiKey: "backend-personal-key" },
                models: { "audit-model": { name: "审计测试模型", limit: { context: 32000, output: 4000 } } },
              },
            },
            plugin: [],
            mcp: {},
          }),
        },
      })
      let output = ""
      child.stdout.on("data", (data) => {
        output += String(data)
      })
      child.stderr.on("data", (data) => {
        output += String(data)
      })
      try {
        let local = ""
        for (let i = 0; i < 400; i++) {
          local = /server listening on (http:\/\/[^\s]+)/u.exec(output)?.[1] ?? ""
          if (local) break
          if (child.exitCode !== null) throw new Error(`源码后端提前退出：${output.slice(-3000)}`)
          await new Promise((resolve) => setTimeout(resolve, 100))
        }
        assert.ok(local, `源码后端启动超时：${output.slice(-3000)}`)
        const headers = {
          authorization: `Basic ${Buffer.from("chipmate:test-local-password").toString("base64")}`,
          "content-type": "application/json",
          "x-chipmate-directory": workspace,
        }
        const denied = await fetch(`${local}/session`, { method: "POST", headers, body: "{}" })
        assert.equal(denied.status, 401)
        authenticated = true
        const created = await fetch(`${local}/session`, { method: "POST", headers, body: "{}" })
        assert.equal(created.status, 200)
        const session = await created.json()
        const response = await fetch(`${local}/session/${session.id}/message`, {
          method: "POST",
          headers,
          body: JSON.stringify({
            model: { providerID: "openai", modelID: "audit-model" },
            parts: [{ type: "text", text: "请回答验证完成" }],
          }),
          signal: AbortSignal.timeout(40000),
        })
        assert.equal(response.status, 200)
        const message = await response.json()
        assert.ok(JSON.stringify(message).includes("验证完成"))
        await new Promise((resolve) => setTimeout(resolve, 30))
        await statistics.flush(true)
        const records = await db.aiAudit<{
          items: Array<{ session_id: string; user_id: string; outcome: string; model: string }>
        }>({ action: "query", query: {} })
        assert.ok(records.items.length > 0)
        assert.equal(records.items.length, hits, "每笔实际模型调用都必须有统计记录")
        assert.ok(
          records.items.every(
            (row) => row.user_id === tokens.user.id && row.session_id === session.id && row.outcome === "success",
          ),
          JSON.stringify({ records, user: tokens.user.id, session: session.id }),
        )
        authenticated = false
        relay.cancel()
        const loggedOut = await fetch(`${local}/session`, { method: "POST", headers, body: "{}" })
        assert.equal(loggedOut.status, 401)
      } finally {
        child.kill("SIGTERM")
        await Promise.race([
          new Promise((resolve) => child.once("exit", resolve)),
          new Promise((resolve) => setTimeout(resolve, 3000)),
        ])
        if (child.exitCode === null) child.kill("SIGKILL")
        await relay.dispose()
        await statistics.dispose()
        await app.close()
        await db.close()
        upstream.closeAllConnections()
        await new Promise<void>((resolve) => upstream.close(() => resolve()))
        await rm(dir, { recursive: true, force: true })
      }
    },
  )
