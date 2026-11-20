import { server } from "../test-support/server.ts"
import { Transform } from "node:stream"
import type { ServerResponse } from "node:http"

async function main() {
  const fault = { disconnect: false, received: 0, interrupted: false }
  const streams = new Set<ServerResponse>()
  let paused = false
  const app = await server(undefined, 6123, (api) => {
    api.post("/api/__test__/disconnect-upload", async () => { fault.disconnect = true; fault.received = 0; fault.interrupted = false; return { 已启用: true } })
    api.get("/api/__test__/disconnect-upload", async () => ({ 接收字节: fault.received, 已中断: fault.interrupted }))
    api.post("/api/__test__/streams/:action", async (request) => {
      paused = (request.params as { action: string }).action !== "resume"
      if (paused) for (const stream of streams) stream.destroy()
      return { 已暂停: paused }
    })
    api.addHook("onRequest", async (request, reply) => {
      if (!request.url.startsWith("/api/v1/market/stream")) return
      if (paused) return reply.code(503).send()
      streams.add(reply.raw)
      reply.raw.once("close", () => { streams.delete(reply.raw) })
    })
    api.addHook("preParsing", (request, _reply, payload, done) => {
      if (!fault.disconnect || request.url !== "/api/v1/publications") { done(null, payload); return }
      fault.disconnect = false
      let bytes = 0
      const stream = new Transform({ transform(chunk: Buffer, _encoding, callback) {
        bytes += chunk.length
        fault.received = bytes
        if (bytes > 64 * 1024) { fault.interrupted = true; request.raw.socket.destroy(); callback(new Error("隔离测试：上传中途连接被断开")); return }
        callback(null, chunk)
      } })
      stream.on("error", () => { request.raw.destroy() })
      done(null, payload.pipe(stream))
    })
  })
  console.log("隔离技能市场测试服务已启动：http://127.0.0.1:6123（使用测试LDAP提供器）")
  for (const signal of ["SIGTERM", "SIGINT"] as const) process.once(signal, () => {
    void app.close().then(() => process.exit(0)).catch((error) => { console.error("隔离测试服务清理失败", error); process.exit(1) })
  })
}

void main().catch((error) => { console.error("隔离测试服务启动失败", error); process.exit(1) })
