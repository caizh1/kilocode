import { expect, spyOn, test } from "bun:test"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { editorAccount } from "@opencode-ai/core/chipmate/editor-service"
import { editorScope, SharedEditor } from "../../src/services/cli-backend/shared-editor"

test("独立 SSH 连接共享同一后端，代理配置变化仍保留进程隔离", () => {
  const scope = (env: NodeJS.ProcessEnv) => editorScope("构建", tmpdir(), "账号", env)
  const proxy = "http://proxy.example.test:80"
  expect(scope({ SSH_CONNECTION: "第一窗", SSH_CLIENT: "甲", CHIPMATE_MACHINE_ID: "本地端甲",
    HTTP_PROXY: proxy, VSCODE_IPC_HOOK_CLI: "甲" }))
    .toBe(scope({ SSH_CONNECTION: "第二窗", SSH_CLIENT: "乙", CHIPMATE_MACHINE_ID: "本地端乙",
      HTTP_PROXY: proxy, VSCODE_IPC_HOOK_CLI: "乙" }))
  expect(scope({ HTTP_PROXY: proxy })).not.toBe(scope({ HTTP_PROXY: "http://another.example.test:80" }))
})

test("心跳发现本窗登记消失后，以原客户端编号重新登记", async () => {
  const storage = await mkdtemp(join(tmpdir(), "chipmate-shared-reconnect-"))
  const credentials = { server: "https://example.test", userId: "qa", token: "fixture", generation: 0,
    expiresAt: Date.now() + 60_000 }
  const scope = editorScope("fixture", storage, editorAccount(credentials.server, credentials.userId), {})
  const root = join(storage, "shared-servers", scope)
  const attached: string[] = []
  const restored = Promise.withResolvers<void>()
  let dropped = false
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(request) {
      const path = new URL(request.url).pathname
      if (path === "/global/health") return Response.json({ healthy: true, version: "测试" })
      if (path === "/health") return Response.json({ scope, pid: process.pid })
      if (path === "/heartbeat" && !dropped) {
        dropped = true
        return new Response(null, { status: 404 })
      }
      if (path === "/attach") {
        attached.push(((await request.json()) as { id: string }).id)
        if (attached.length === 2) restored.resolve()
      }
      return Response.json({})
    },
  })
  try {
    await mkdir(root, { recursive: true })
    await writeFile(join(root, "server.json"), JSON.stringify({
      pid: process.pid, port: server.port, password: "fixture", control: server.url.origin, scope, runId: "测试",
    }))
    await writeFile(join(root, "server.log"), "")
    const interval = globalThis.setInterval
    let count = 0
    const tick = spyOn(globalThis, "setInterval").mockImplementation(
      (callback, milliseconds, ...args) => interval(callback, milliseconds === 10_000 && count++ === 0 ? 20 : milliseconds, ...args),
    )
    try {
      const connection = await SharedEditor.connect({
        cli: "/不可执行的测试路径", hash: "fixture", env: {}, storage, runId: "测试",
        credentials: async () => credentials, lost: () => { throw new Error("不应结束原客户端") },
      })
      try {
        await Promise.race([restored.promise, Bun.sleep(1_000).then(() => { throw new Error("没有重新登记") })])
        expect(attached).toEqual([connection.id, connection.id])
      } finally {
        await connection.close()
      }
    } finally {
      tick.mockRestore()
    }
  } finally {
    server.stop(true)
    await rm(storage, { recursive: true, force: true })
  }
})

test.each([false, true])("共享后端就绪后沿用同一进程，先经过一次等待超时：%s", async (slow) => {
  const storage = await mkdtemp(join(tmpdir(), "chipmate-shared-startup-"))
  const credentials = {
    server: "https://example.test",
    userId: "qa",
    token: "fixture-token",
    name: "测试账号",
    expiresAt: Date.now() + 60_000,
    renewalId: "fixture",
  }
  const scope = editorScope("fixture", storage, editorAccount(credentials.server, credentials.userId), {})
  const root = join(storage, "shared-servers", scope)
  const actions: string[] = []
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      const path = new URL(request.url).pathname
      actions.push(path)
      if (path === "/global/health") return Response.json({ healthy: true, version: "测试" })
      if (path === "/health") return Response.json({ scope, pid: process.pid })
      return Response.json({})
    },
  })
  try {
    const url = server.url.origin
    await mkdir(root, { recursive: true })
    const registration = join(root, "server.json")
    const log = join(root, "server.log")
    const options = {
      cli: "/不可执行的测试路径", hash: "fixture", env: {}, storage, runId: "第二窗",
      credentials: async () => credentials, lost: () => { throw new Error("共享连接意外失效") },
    }
    await writeFile(registration, JSON.stringify({
      pid: process.pid, port: 0, password: "fixture", control: "", scope, runId: "fixture", startedAt: Date.now(),
    }))
    if (slow) {
      await writeFile(log, "")
      const timeout = AbortSignal.timeout
      const timer = spyOn(AbortSignal, "timeout").mockImplementation((duration) =>
        timeout(duration === 30_000 ? 20 : duration))
      try {
        await expect(SharedEditor.connect(options)).rejects.toThrow("仍在启动")
        expect(await Bun.file(registration).json()).toMatchObject({ pid: process.pid, port: 0 })
      } finally {
        timer.mockRestore()
      }
    }
    await writeFile(log, `chipmate server listening on ${url}\n`)
    await writeFile(join(root, "control.json"), JSON.stringify({ url, pid: process.pid, scope }))
    const connection = await SharedEditor.connect(options)
    try {
      expect(connection.state.pid).toBe(process.pid)
      expect((await Bun.file(registration).json()).port).toBe(server.port)
      expect(actions).toEqual(["/global/health", "/health", "/attach"])
    } finally {
      await connection.close()
    }
  } finally {
    server.stop(true)
    await rm(storage, { recursive: true, force: true })
  }
})
