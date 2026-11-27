import assert from "node:assert/strict"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createServer, type RequestListener } from "node:http"
import { MarketDb } from "@chipmate/market-db"
import { build } from "../src/index.ts"
import { authentication, deviceTokens } from "./auth-fixture.ts"
import { AiStatistics } from "../../../../../packages/chipmate-vscode/src/services/ai-statistics.ts"
import { AiRelay } from "../../../../../packages/chipmate-vscode/src/services/ai-relay.ts"
import { relayFetch } from "../../../../../packages/core/src/chipmate/ai-relay.ts"
export async function fixture(handler: RequestListener) {
  const dir = await mkdtemp(join(tmpdir(), "chipmate-statistics-")),
    db = new MarketDb({ dir: join(dir, "db") })
  const upstream = createServer(handler)
  await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve))
  const address = upstream.address()
  assert.ok(address && typeof address !== "string")
  const baseURL = `http://127.0.0.1:${address.port}/v1`
  const auth=await authentication(db)
  auth.ldap.setProfile("bob",{displayName:"Alice"})
  const app = build(db, { auth })
  const uploads:unknown[]=[]
  app.addHook("preHandler",async(req)=>{if(req.url.endsWith("/requests/batch"))uploads.push(req.body)})
  const server = await app.listen({ port: 0, host: "127.0.0.1" })
  const accounts = { alice: await deviceTokens(app, "alice"), bob: await deviceTokens(app, "bob") }
  const windows: { relay: AiRelay; statistics: AiStatistics }[] = []
  function window(
    name: "alice" | "bob",
    root = join(dir, "queue"),
    options?: { bytes: number; records: number; memory: number },
  ) {
    let actor = {
      server,
      userId: accounts[name].user.id,
      name: accounts[name].user.displayName,
      token: accounts[name].accessToken,
      generation: 0,
    }
    let enabled = true
    const identity = async () => {
      if (!enabled) throw new Error("未登录")
      return { ...actor }
    }
    const statistics = new AiStatistics(root, identity, () => {}, options)
    const relay = new AiRelay(identity, fetch, statistics)
    const client = () => {
      const env = relay.environment()
      return relayFetch(fetch, { url: env.CHIPMATE_AI_RELAY_URL, key: env.CHIPMATE_AI_RELAY_KEY })
    }
    windows.push({ relay, statistics })
    return {
      relay,
      statistics,
      client,
      identity,
      start: async () => {
        await statistics.start()
        await relay.start()
      },
      switch(name: "alice" | "bob") {
        relay.cancel()
        statistics.cancelUpload()
        actor = {
          ...actor,
          userId: accounts[name].user.id,
          token: accounts[name].accessToken,
          generation: actor.generation + 1,
        }
      },
      logout() {
        enabled = false
        relay.cancel()
        statistics.cancelUpload()
      },
    }
  }
  return {
    dir,
    db,
    app,
    server,
    baseURL,
    accounts,
    uploads,
    window,
    async close() {
      for (const w of windows) {
        await w.relay.dispose()
        await w.statistics.dispose()
      }
      await app.close()
      await db.close()
      upstream.closeAllConnections()
      await new Promise<void>((resolve) => upstream.close(() => resolve()))
      await rm(dir, { recursive: true, force: true })
    },
  }
}
export const headers = { authorization: "Bearer personal-test-key", "content-type": "application/json" }
export async function settle(queue: AiStatistics) {
  // 等待 HTTP 服务端的流消费完成，再走真实终态队列与批次确认。
  await new Promise((resolve) => setTimeout(resolve, 30))
  await queue.flush(true)
}
