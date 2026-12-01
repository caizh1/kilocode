import { expect, test } from "bun:test"
import { chmod, mkdir, readFile, readdir, rm, utimes } from "node:fs/promises"
import path from "node:path"
import { Global } from "@opencode-ai/core/global"
import { errorCategory, ProviderStateError } from "@opencode-ai/core/chipmate/diagnostics/errors"
import { Hash } from "@opencode-ai/core/util/hash"
import { Cause, Effect, Exit } from "effect"
import { Auth } from "../../../src/auth"
import { Server } from "../../../src/server/server"
import { ChipMateGatewayPaths } from "../../../src/chipmate/server/httpapi/groups/chipmate-gateway"
import { commitProviderConfig, providerStateLock, readConsistentProviderState, withProviderConfigState } from "../../../src/chipmate/provider/config-transaction"
import { parse } from "jsonc-parser"
import { disposeAllInstances, tmpdir } from "../../fixture/fixture"

async function storage<T>(work: (config: string, data: string, directory: string) => Promise<T>) {
  await using tmp = await tmpdir()
  const current = { config: Global.Path.config, data: Global.Path.data }
  const config = path.join(tmp.path, "config")
  const data = path.join(tmp.path, "data")
  const directory = path.join(tmp.path, "project")
  await Promise.all([config, data, directory].map((item) => mkdir(item)))
  await disposeAllInstances()
  Object.assign(Global.Path, { config, data })
  try {
    return await work(config, data, directory)
  } finally {
    await disposeAllInstances()
    Object.assign(Global.Path, current)
  }
}

test("单个保存请求改用新地址和密钥，旧表单只改显示名", async () => storage(async (config, data, directory) => {
  const called: Array<{ address: string; key: string | null }> = []
  let pending: { entered: PromiseWithResolvers<void>; release: PromiseWithResolvers<void> } | undefined
  const upstream = (address: string) => Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      called.push({ address, key: request.headers.get("authorization") })
      const blocked = pending
      if (blocked) {
        pending = undefined
        blocked.entered.resolve()
        await blocked.release.promise
      }
      return Response.json({ choices: [{ text: address }] })
    },
  })
  const previous = upstream("旧路由")
  const current = upstream("新路由")
  try {
    const first = new URL("v1", previous.url).href
    const next = new URL("v1", current.url).href
    const provider = "qa-config-save"
    const modelID = "qa-model"
    const file = path.join(config, "chipmate.jsonc")
    const authFile = path.join(data, "auth.json")
    const initial = {
      provider: { [provider]: { name: "旧名称", npm: "@ai-sdk/openai-compatible",
        options: { baseURL: first }, models: { [modelID]: { name: "验收模型" } } } },
    }
    await Bun.write(file, `// 保留原注释\n${JSON.stringify(initial, null, 2)}`)
    await chmod(file, 0o640)
    await Bun.write(authFile, JSON.stringify({ [provider]: { type: "api", key: "test-old", metadata: { chipmateOrigin: new URL(first).origin } } }))
    await chmod(authFile, 0o600)
    const app = Server.Default().app
    const post = (url: string, body: unknown) => app.request(url, {
      method: "POST",
      headers: { "content-type": "application/json", "x-chipmate-directory": encodeURIComponent(directory) },
      body: JSON.stringify(body),
    })
    const fim = () => post(ChipMateGatewayPaths.qwenFim, { providerID: provider, modelID, prefix: "代码", suffix: "" })
    expect((await fim()).status).toBe(200)
    const blocked = { entered: Promise.withResolvers<void>(), release: Promise.withResolvers<void>() }
    pending = blocked
    const running = fim()
    await blocked.entered.promise
    const saved = await post("/global/provider", {
      operation: "qa-atomic-1", providerID: provider, enable: true,
      credential: { mode: "set", key: "test-new", origin: new URL(next).origin },
      config: { model: `${provider}/${modelID}`, provider: { [provider]: { options: { baseURL: next } } } },
    })
    blocked.release.resolve()
    expect(saved.status).toBe(200)
    expect((await (await running).json()).text).toBe("旧路由")
    expect((await fim()).status).toBe(200)
    const renamed = await post("/global/provider", {
      operation: "qa-atomic-2", providerID: provider, enable: false, credential: { mode: "preserve" },
      config: { provider: { [provider]: { name: "新名称" } } },
    })
    expect(renamed.status).toBe(200)
    expect((await fim()).status).toBe(200)
    expect(called).toEqual([
      { address: "旧路由", key: "Bearer test-old" },
      { address: "旧路由", key: "Bearer test-old" },
      { address: "新路由", key: "Bearer test-new" },
      { address: "新路由", key: "Bearer test-new" },
    ])
    expect(await readFile(file, "utf8")).toContain("// 保留原注释")
    expect(await readFile(file, "utf8")).toContain("新名称")
    expect((await readdir(data)).some((name) => /transaction|\.new$|\.previous$/.test(name))).toBe(false)
    for (const reverse of [false, true]) {
      for (let round = 0; round < 10; round++) {
        const name = `提供商-${reverse}-${round}`
        const model = `模型-${reverse}-${round}`
        const patches = [{ name }, { models: { [modelID]: { name: model } } }]
        if (reverse) patches.reverse()
        for (const [index, patch] of patches.entries()) {
          const response = await post("/global/provider", {
            operation: `qa-order-${reverse}-${round}-${index}`,
            providerID: provider, enable: false, credential: { mode: "preserve" },
            config: { provider: { [provider]: patch } },
          })
          expect(response.status).toBe(200)
        }
        expect(parse(await readFile(file, "utf8")).provider[provider]).toMatchObject({
          name, models: { [modelID]: { name: model } }, options: { baseURL: next },
        })
        expect((await fim()).status).toBe(200)
        expect(called.at(-1)).toEqual({ address: "新路由", key: "Bearer test-new" })

        const names = [`甲窗-${round}`, `乙窗-${round}`]
        if (reverse) names.reverse()
        for (const [index, name] of names.entries()) {
          const response = await post("/global/provider", {
            operation: `qa-same-field-${reverse}-${round}-${index}`,
            providerID: provider, enable: false, credential: { mode: "preserve" },
            config: { provider: { [provider]: { name } } },
          })
          expect(response.status).toBe(200)
        }
        expect(parse(await readFile(file, "utf8")).provider[provider]).toMatchObject({
          name: names[1], models: { [modelID]: { name: model } }, options: { baseURL: next },
        })
      }
    }
    const headers = {
      "content-type": "application/json",
      "x-chipmate-memory-operation": "custom-provider:0123456789abcdef",
      "x-chipmate-defer-instance-dispose": "1",
    }
    const legacy = await app.request(`/auth/${provider}`, {
      method: "PUT", headers, body: JSON.stringify({ type: "api", key: "test-legacy",
        metadata: { chipmateOrigin: new URL(first).origin } }),
    })
    expect(legacy.status).toBe(200)
    expect((await fim()).status).toBe(200)
    expect(called.at(-1)).toEqual({ address: "新路由", key: "Bearer test-new" })
    const applied = await app.request("/global/config", {
      method: "PATCH", headers, body: JSON.stringify({ provider: { [provider]: { options: { baseURL: first } } } }),
    })
    expect(applied.status).toBe(200)
    expect((await fim()).status).toBe(200)
    expect(called.at(-1)).toEqual({ address: "旧路由", key: "Bearer test-legacy" })
  } finally {
    previous.stop(true)
    current.stop(true)
  }
}), 60_000)

test.skipIf(process.platform === "win32")("进程在第一次替换后退出，下一次读取恢复原有两个文件", async () => storage(async (config, data) => {
  const file = path.join(config, "chipmate.jsonc")
  const auth = path.join(data, "auth.json")
  await Bun.write(file, "旧地址")
  await Bun.write(auth, "旧凭据")
  const child = Bun.spawn([process.execPath, "-e", `
    import { Global } from "@opencode-ai/core/global"
    import { commitProviderConfig, withProviderConfigState } from "./src/chipmate/provider/config-transaction"
    const [config, data, auth, file] = process.argv.slice(1)
    Object.assign(Global.Path, { config, data })
    await withProviderConfigState(() => commitProviderConfig([
      { file: auth, content: "新凭据", mode: 0o600 },
      { file, content: "新地址" },
    ], async (count) => { if (count === 1) process.kill(process.pid, "SIGKILL") }))
  `, config, data, auth, file], { stdout: "ignore", stderr: "inherit" })
  await child.exited
  expect(child.signalCode).toBe("SIGKILL")
  expect(await readFile(auth, "utf8")).toBe("新凭据")
  expect(await readFile(file, "utf8")).toBe("旧地址")
  const pair = await withProviderConfigState(() => Promise.all([readFile(auth, "utf8"), readFile(file, "utf8")]))
  expect(pair).toEqual(["旧凭据", "旧地址"])
  expect((await readdir(data)).some((name) => /transaction|\.new$|\.previous$/.test(name))).toBe(false)
  await withProviderConfigState(() => commitProviderConfig([
    { file: auth, content: "重试凭据", mode: 0o600 }, { file, content: "重试地址" },
  ]))
  expect(await readFile(file, "utf8")).toBe("重试地址")
  expect(await readFile(auth, "utf8")).toBe("重试凭据")
}), 20_000)


test("配置已读到临时的新地址时，回滚后重新读取完整旧快照", async () => storage(async (config, data) => {
  const address = path.join(config, "chipmate.jsonc")
  const auth = path.join(data, "auth.json")
  await Bun.write(address, "旧地址")
  await Bun.write(auth, "旧凭据")
  const started = Promise.withResolvers<void>()
  const replaced = Promise.withResolvers<void>()
  const observed = Promise.withResolvers<void>()
  const settled = Promise.withResolvers<void>()
  const snapshot = Effect.runPromise(readConsistentProviderState(Effect.promise(async () => {
    started.resolve()
    await replaced.promise
    const route = await readFile(address, "utf8")
    observed.resolve()
    await settled.promise
    return [route, await readFile(auth, "utf8")]
  })))
  await started.promise
  try {
    await expect(withProviderConfigState(() => commitProviderConfig([
      { file: address, content: "新地址" }, { file: auth, content: "新凭据" },
    ], async () => {
      replaced.resolve()
      await observed.promise
      throw new Error("模拟第二次替换失败")
    }))).rejects.toThrow("模拟第二次替换失败")
  } finally {
    replaced.resolve()
    settled.resolve()
  }
  expect(await snapshot).toEqual(["旧地址", "旧凭据"])
}))

test("重启后能接续旧版已恢复文件但尚未清除的事务", async () => storage(async (config, data) => {
  const file = path.join(config, "chipmate.jsonc")
  const journal = path.join(data, ".provider-config-transaction.json")
  const id = crypto.randomUUID()
  await Bun.write(file, "旧配置")
  await Bun.write(journal, JSON.stringify({ id, phase: "prepared", entries: [{ target: file, existed: true }] }))
  await withProviderConfigState(async () => {
    expect(await readFile(file, "utf8")).toBe("旧配置")
    expect(await readFile(path.join(data, ".provider-config-revision"), "utf8")).toBe(id)
  })
  expect(await Bun.file(journal).exists()).toBe(false)
}))

test("凭据读取可以在未提交的事务中取消，回滚后只能读到原凭据", async () => storage(async (_config, data) => {
  const file = path.join(data, "auth.json")
  const content = (key: string) => JSON.stringify({ test: { type: "api", key } })
  await Bun.write(file, content("old-fixture"))
  const replaced = Promise.withResolvers<void>()
  const resume = Promise.withResolvers<void>()
  const read = Auth.Service.use((auth) => auth.get("test")).pipe(Effect.provide(Auth.defaultLayer))
  const writing = withProviderConfigState(() => commitProviderConfig([{ file, content: content("new-fixture") }], async () => {
    replaced.resolve()
    await resume.promise
    throw new Error("模拟保存中断")
  }))
  await replaced.promise
  const waiting = Effect.runPromise(read)
  try {
    expect(await readFile(file, "utf8")).toBe(content("new-fixture"))
    const cancelled = await Effect.runPromiseExit(read, { signal: AbortSignal.timeout(150) })
    expect(Exit.isFailure(cancelled) && Cause.hasInterruptsOnly(cancelled.cause)).toBe(true)
  } finally {
    resume.resolve()
    await expect(writing).rejects.toThrow("模拟保存中断")
  }
  expect(await waiting).toEqual({ type: "api", key: "old-fixture" })
}))

test("凭据文件损坏时显示读取错误且不传播原文件内容", async () => storage(async (_config, data) => {
  await Bun.write(path.join(data, "auth.json"), "无效的私有凭据正文")
  const failure = await Effect.runPromise(Auth.Service.use((auth) => Effect.flip(auth.get("test"))).pipe(
    Effect.provide(Auth.defaultLayer),
  ))
  expect(failure).toBeInstanceOf(Auth.AuthError)
  expect(errorCategory(failure)).toBe("无法读取本机模型凭据，请检查凭据文件格式和访问权限")
  expect(ProviderStateError.publicMessage(failure)).toContain("PROVIDER_AUTH_READ_FAILED")
  expect(JSON.stringify(failure)).not.toContain("私有凭据正文")
}))

test("准备阶段中止时可清理尚未创建的目标目录", async () => storage(async (config, data) => {
  const file = path.join(config, "nested", "chipmate.jsonc")
  const journal = path.join(data, ".provider-config-transaction.json")
  await Bun.write(journal, JSON.stringify({
    id: crypto.randomUUID(),
    phase: "preparing",
    entries: [{ target: file, existed: false }],
  }))

  await withProviderConfigState(() => commitProviderConfig([{ file, content: "{}" }]))

  expect(await readFile(file, "utf8")).toBe("{}")
  expect(await Bun.file(journal).exists()).toBe(false)
}))

test("CLI 重启可以回收尚无进程元数据的残留配置锁", async () => storage(async () => {
  const lock = path.join(Global.Path.state, "locks", Hash.fast(providerStateLock()) + ".lock")
  await mkdir(lock, { recursive: true })
  const stale = new Date(Date.now() - 20_000)
  await utimes(lock, stale, stale)
  try {
    expect(await withProviderConfigState(async () => "已恢复", AbortSignal.timeout(2_000))).toBe("已恢复")
  } finally {
    await rm(lock, { recursive: true, force: true })
  }
}))

test("另一个项目保存供应商后，在途聊天完成并且下一问使用新的路由", async () => storage(async (config, data, directory) => {
  const settings = path.join(path.dirname(directory), "settings-project")
  await mkdir(settings)
  const entered = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const events = new AbortController()
  const calls: Array<{ name: string; key: string | null }> = []
  const upstream = (name: string) => Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const body = await request.json() as { messages?: Array<{ content?: string }> }
      const main = body.messages?.some((message) => (JSON.stringify(message.content) ?? "").includes("验收主问"))
      if (main) calls.push({ name, key: request.headers.get("authorization") })
      const bytes = new TextEncoder()
      const send = (delta: Record<string, string>, finish?: string) => bytes.encode(
        `data: ${JSON.stringify({ id: "chatcmpl-qa", object: "chat.completion.chunk", choices: [{ index: 0, delta, finish_reason: finish ?? null }] })}\n\n`,
      )
      const stream = new ReadableStream({
        start(controller) {
          const finish = () => {
            controller.enqueue(send({ content: `${name}末段` }))
            controller.enqueue(send({}, "stop"))
            controller.enqueue(bytes.encode("data: [DONE]\n\n"))
            controller.close()
          }
          controller.enqueue(send({ role: "assistant", content: `${name}首段` }))
          if (main && name === "原模型") {
            entered.resolve()
            void release.promise.then(finish).catch(() => undefined)
            return
          }
          finish()
        },
      })
      return new Response(stream, { headers: { "Content-Type": "text/event-stream" } })
    },
  })
  const old = upstream("原模型")
  const next = upstream("新模型")
  try {
    await Bun.write(path.join(config, "chipmate.json"), JSON.stringify({
      enabled_providers: ["qa-chat"],
      provider: { "qa-chat": { name: "验收", npm: "@ai-sdk/openai-compatible",
        options: { baseURL: new URL("v1", old.url).href }, models: { chat: { name: "验收" } } } },
    }))
    await Bun.write(path.join(data, "auth.json"), JSON.stringify({
      "qa-chat": { type: "api", key: "test-old", metadata: { chipmateOrigin: old.url.origin } },
    }))
    const app = Server.Default().app
    const request = (root: string, url: string, body?: unknown) => app.request(url, {
      method: body === undefined ? "GET" : "POST",
      headers: { "content-type": "application/json", "x-chipmate-directory": root },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    const { id } = await (await request(directory, "/session", { title: "供应商窗口隔离" })).json()
    const prompt = (text: string) => request(directory, `/session/${id}/prompt_async`, {
      agent: "code", model: { providerID: "qa-chat", modelID: "chat" }, parts: [{ type: "text", text }],
    })
    const visible = async (text: string, count = 1) => {
      const deadline = Date.now() + 8_000
      while (Date.now() < deadline) {
        const messages = await (await request(directory, `/session/${id}/message`)).json() as {
          info: { role: string; finish?: string }; parts: Array<{ type: string; text?: string }>
        }[]
        if (messages.filter((message) => message.info.role === "assistant" && message.info.finish === "stop" &&
          message.parts.filter((part) => part.type === "text").map((part) => part.text).join("") === text).length === count) return true
        await Bun.sleep(35)
      }
      return false
    }
    const stream = await app.request("/global/event", { signal: events.signal })
    const reader = stream.body!.getReader()
    const first = async () => {
      let buffer = ""
      const decoder = new TextDecoder()
      while (true) {
        const chunk = await reader.read()
        if (chunk.done) return false
        buffer += decoder.decode(chunk.value, { stream: true })
        const frames = buffer.split("\n\n")
        buffer = frames.pop() ?? ""
        for (const frame of frames) {
          const line = frame.split("\n").find((line) => line.startsWith("data: "))
          if (!line) continue
          const { payload } = JSON.parse(line.slice(6))
          if (payload?.type === "message.part.delta" && payload.properties.sessionID === id &&
            payload.properties.delta === "原模型首段") return true
        }
      }
    }
    expect((await prompt("验收主问甲")).status).toBe(204)
    expect(await Promise.race([entered.promise.then(first), Bun.sleep(8000).then(() => false)])).toBe(true)
    const saved = await request(settings, "/global/provider", {
      operation: "qa-chat-route", providerID: "qa-chat", enable: true,
      credential: { mode: "set", key: "test-new", origin: next.url.origin },
      config: { provider: { "qa-chat": { options: { baseURL: new URL("v1", next.url).href } } } },
    })
    expect(saved.status).toBe(200)
    release.resolve()
    expect(await visible("原模型首段原模型末段")).toBe(true)
    expect((await prompt("验收主问乙")).status).toBe(204)
    expect(await visible("新模型首段新模型末段")).toBe(true)
    expect(calls).toEqual([{ name: "原模型", key: "Bearer test-old" }, { name: "新模型", key: "Bearer test-new" }])
    // 另一个窗口持有配置锁，但没有更换供应商或凭据。原会话应当能正常收到下一轮回答。
    await withProviderConfigState(async () => {
      expect((await prompt("验收主问丙")).status).toBe(204)
      expect(await visible("新模型首段新模型末段", 2)).toBe(true)
      expect(calls.slice(2)).toEqual([{ name: "新模型", key: "Bearer test-new" }])
    })
  } finally {
    release.resolve()
    events.abort()
    old.stop(true)
    next.stop(true)
  }
}), 30_000)
