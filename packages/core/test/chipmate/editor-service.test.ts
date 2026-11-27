import { expect, test } from "bun:test"
import { once } from "node:events"
import { createConnection } from "node:net"
import { mkdir, mkdtemp, rm, readdir, readFile, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { EditorService, editorAccount } from "../../src/chipmate/editor-service"
import { logoutDirectory, logoutId } from "../../src/chipmate/ldap-logout"
import { requireEditorLogin } from "../../src/chipmate/ai-relay"

test("业务端口就绪之前，共享控制端不会因零客户端关闭", async () => {
  const root = await mkdtemp(join(tmpdir(), "chipmate-editor-startup-"))
  const server = "https://issuer.example.com"
  const password = "测试启动能力"
  const stopped = Promise.withResolvers<void>()
  const service = new EditorService({
    scope: "启动测试", account: editorAccount(server, "测试账号"), password, statistics: root, stop: stopped.resolve,
  })
  const clock = Date.now
  let offset = 0
  try {
    const running = await service.start()
    const headers = { authorization: `Basic ${Buffer.from(`chipmate:${password}`).toString("base64")}` }
    const health = () => fetch(`${running.url}/health`, { headers })
    Date.now = () => clock() + offset
    offset = 35_000
    await Bun.sleep(1_100)
    expect((await health()).status).toBe(200)
    service.markReady()
    expect((await health()).status).toBe(200)
    offset += 31_000
    await Promise.race([stopped.promise, Bun.sleep(2_000).then(() => { throw new Error("就绪后没有回收空闲服务") })])
    expect((await health()).status).toBe(503)
  } finally {
    Date.now = clock
    await service.dispose()
    await rm(root, { recursive: true, force: true })
  }
})

test("共享模型转发不依赖首个窗口，维护互斥且注销立即撤销", async () => {
  const root = await mkdtemp(join(tmpdir(), "chipmate-editor-service-"))
  const entered = Promise.withResolvers<void>()
  const resume = Promise.withResolvers<void>()
  let calls = 0
  const upstream = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
    if (new URL(request.url).pathname !== "/v1/chat/completions") return Response.json({ accepted: [] })
    calls++
    entered.resolve()
    await resume.promise
    return Response.json({ choices: [{ message: { content: "共享转发完成" } }], usage: { prompt_tokens: 1, completion_tokens: 1 } })
  } })
  const server = upstream.url.origin
  let stops = 0
  const service = new EditorService({ scope: "测试构建与配置", account: editorAccount(server, "测试账号"), password: "测试连接能力", statistics: root, stop() { stops++ } })
  const departures: Array<[string, string]> = []
  service.onClientLeft((client, reason) => departures.push([client, reason]))
  let disposed = false
  try {
    const running = await service.start()
    const headers = { authorization: `Basic ${Buffer.from("chipmate:测试连接能力").toString("base64")}`, "content-type": "application/json" }
    const control = (path: string, body: object) => fetch(`${running.url}/${path}`, { method: "POST", headers, body: JSON.stringify(body) })
    const client = (id: string, userId = "测试账号") => ({ id, pid: process.pid, credentials: { server, userId, token: "仅内存凭据", generation: 1, expiresAt: Date.now() + 60_000 } })
    expect((await control("attach", client("first"))).status).toBe(200)
    expect((await control("attach", client("wrong", "其他账号"))).status).toBe(403)
    const model = fetch(`${running.environment.CHIPMATE_AI_RELAY_URL}/forward`, {
      method: "POST", headers: { "x-chipmate-relay": running.environment.CHIPMATE_AI_RELAY_KEY, "x-chipmate-target": `${server}/v1/chat/completions`, authorization: "Bearer qa-provider-key", "content-type": "application/json" },
      body: JSON.stringify({ model: "测试模型", messages: [{ role: "user", content: "测试输入" }] }),
    })
    await entered.promise
    expect((await control("attach", client("second"))).status).toBe(200)
    expect((await control("maintenance", { id: "first" })).status).toBe(409)
    expect((await control("detach", { id: "first" })).status).toBe(200)
    expect(departures).toEqual([["first", "detached"]])
    expect(stops).toBe(0)
    resume.resolve()
    expect((await (await model).json()).choices[0].message.content).toBe("共享转发完成")
    expect(calls).toBe(1)
    const status = () => fetch(`${running.environment.CHIPMATE_AI_RELAY_URL}/status`, { headers: { "x-chipmate-relay": running.environment.CHIPMATE_AI_RELAY_KEY } })
    expect((await status()).status).toBe(204)
    const body = JSON.stringify(client("late"))
    const address = new URL(running.url)
    const late = createConnection({ host: address.hostname, port: Number(address.port) })
    const options = { signal: AbortSignal.timeout(3_000) }
    try {
      await once(late, "connect", options)
      const ready = once(late, "data", options)
      late.write([
        "POST /attach HTTP/1.1", `Host: ${address.host}`, `Authorization: ${headers.authorization}`,
        "Content-Type: application/json", `Content-Length: ${Buffer.byteLength(body)}`,
        "Expect: 100-continue", "Connection: close", "", "",
      ].join("\r\n"))
      expect(String((await ready)[0])).toContain("100 Continue")
      expect((await control("revoke", { id: "second" })).status).toBe(200)
      const response = once(late, "data", options)
      late.write(body)
      expect(String((await response)[0])).toContain("503")
    } finally {
      late.destroy()
    }
    expect((await status()).status).toBe(403)
    expect(stops).toBe(1)
    expect(departures).toEqual([["first", "detached"], ["second", "logged-out"]])
    await service.dispose()
    disposed = true
    for (const file of await readdir(root, { recursive: true, withFileTypes: true })) {
      if (!file.isFile()) continue
      const text = await readFile(join(file.parentPath, file.name), "utf8")
      expect(text.includes("仅内存凭据")).toBe(false)
      expect(text.includes("qa-provider-key")).toBe(false)
    }
  } finally {
    resume.resolve()
    if (!disposed) await service.dispose()
    await upstream.stop(true)
    await rm(root, { recursive: true, force: true })
  }
})

test("共享凭据过期等待重新登记，取消后不向上游发送", async () => {
  const root = await mkdtemp(join(tmpdir(), "chipmate-ldap-wait-"))
  let calls = 0
  const upstream = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch() { calls++; return Response.json({ choices: [] }) } })
  const server = upstream.url.origin
  const service = new EditorService({ scope: "等待测试", account: editorAccount(server, "测试账号"), password: "测试能力", statistics: root, stop() {} })
  try {
    const running = await service.start()
    const headers = { authorization: `Basic ${Buffer.from("chipmate:测试能力").toString("base64")}`, "content-type": "application/json" }
    const attach = (expiresAt: number, id = "first") => fetch(`${running.url}/attach`, { method: "POST", headers, body: JSON.stringify({ id, pid: process.pid, credentials: { server, userId: "测试账号", token: "测试令牌", generation: 0, expiresAt } }) })
    const request = (signal?: AbortSignal) => fetch(`${running.environment.CHIPMATE_AI_RELAY_URL}/forward`, { method: "POST", headers: { "x-chipmate-relay": running.environment.CHIPMATE_AI_RELAY_KEY, "x-chipmate-target": `${server}/v1/chat/completions`, authorization: "Bearer test-provider", "content-type": "application/json" }, body: "{}", signal })
    expect((await attach(Date.now() + 600)).status).toBe(200)
    await Bun.sleep(650)
    expect(service.hasClient("first")).toBe(false)
    const pending = request()
    await Bun.sleep(30)
    expect(calls).toBe(0)
    // 较早的统计或其他请求不能耗尽新请求自身的等待时间。
    const clock = Date.now
    Date.now = () => clock() + 29_000
    const later = request()
    await Bun.sleep(1100)
    Date.now = clock
    expect((await attach(Date.now() + 60_000, "second")).status).toBe(200)
    expect((await pending).status).toBe(200)
    expect((await later).status).toBe(200)
    expect(service.hasClient("first")).toBe(true)
    expect(service.hasClient("unknown")).toBe(false)
    expect(calls).toBe(2)
    // 单独取消不允许迟到凭据恢复该请求。
    Date.now = () => clock() + 120_000
    try {
    const controller = new AbortController()
    const cancelled = request(controller.signal)
    await Bun.sleep(30)
    controller.abort()
    await expect(cancelled).rejects.toThrow()
    expect(calls).toBe(2)
    } finally { Date.now = clock }
  } finally { await service.dispose(); await upstream.stop(true); await rm(root, { recursive: true, force: true }) }
})

test("业务入口等待超过十五秒的续期仍能恢复", async () => {
  const root = await mkdtemp(join(tmpdir(), "chipmate-ldap-gate-"))
  const server = "https://ldap.example.com"
  const service = new EditorService({ scope: "业务门禁测试", account: editorAccount(server, "测试账号"), password: "测试能力", statistics: root, stop() {} })
  const keys = ["CHIPMATE_PLATFORM", "CHIPMATE_AI_RELAY_URL", "CHIPMATE_AI_RELAY_KEY"] as const
  const previous = keys.map((key) => process.env[key])
  try {
    const running = await service.start()
    process.env.CHIPMATE_PLATFORM = "vscode"
    Object.assign(process.env, running.environment)
    const attach = (expiresAt: number) => fetch(`${running.url}/attach`, {
      method: "POST",
      headers: { authorization: `Basic ${Buffer.from("chipmate:测试能力").toString("base64")}`, "content-type": "application/json" },
      body: JSON.stringify({ id: "first", pid: process.pid, credentials: { server, userId: "测试账号", token: "测试令牌", generation: 0, expiresAt } }),
    })
    expect((await attach(Date.now() + 50)).status).toBe(200)
    await Bun.sleep(60)
    const pending = requireEditorLogin()
    await Bun.sleep(16000)
    expect((await attach(Date.now() + 60000)).status).toBe(200)
    await pending
  } finally {
    keys.forEach((key, index) => { if (previous[index] === undefined) delete process.env[key]; else process.env[key] = previous[index] })
    await service.dispose()
    await rm(root, { recursive: true, force: true })
  }
}, 20000)

test("共享后端在服务端撤销待同步时拒绝旧凭据族，允许同账号的新凭据族", async () => {
  const root = await mkdtemp(join(tmpdir(), "chipmate-editor-logout-"))
  const server = "https://issuer.example.com"
  const userId = "测试账户"
  const service = new EditorService({
    scope: "退出测试", account: editorAccount(server, userId), password: "test-password",
    statistics: join(root, "stats"), loginStorage: root, stop() {},
  })
  const old = "a".repeat(64)
  try {
    const running = await service.start()
    const attach = (id: string, renewalId: string) => fetch(`${running.url}/attach`, {
      method: "POST", headers: {
        authorization: `Basic ${Buffer.from("chipmate:test-password").toString("base64")}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ id, pid: process.pid, credentials: {
        server, userId, token: "test-access", generation: 1, expiresAt: Date.now() + 60_000, renewalId,
      } }),
    })
    expect((await attach("old", old)).status).toBe(200)
    expect(service.hasClient("old")).toBeTrue()
    await mkdir(logoutDirectory(root), { recursive: true })
    await writeFile(join(logoutDirectory(root), logoutId(server, old)), "pending")
    expect(service.hasClient("old")).toBeFalse()
    expect((await attach("old", old)).status).toBe(403)
    expect((await attach("new", "b".repeat(64))).status).toBe(200)
    expect(service.hasClient("new")).toBeTrue()
    expect(service.hasClient("old")).toBeFalse()
  } finally {
    await service.dispose()
    await rm(root, { recursive: true, force: true })
  }
})
