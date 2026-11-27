import { test } from "bun:test"
import { expect } from "@playwright/test"
import { mkdtemp, mkdir, rm } from "node:fs/promises"
import { join, resolve } from "node:path"
import { createChipMateClient } from "@chipmate/sdk/v2/client"
import { ChipMateProvider } from "../../src/ChipMateProvider"
import { MessageConfirmation } from "../../src/chipmate-provider-utils"
import { snapshot } from "@opencode-ai/core/chipmate/diagnostics/store"
import { anonymous } from "@opencode-ai/core/chipmate/diagnostics/redact"

test.skipIf(process.platform === "win32")("斜杠命令在丢回包、并发重试及重启后保持同一个执行结果", async () => {
  const root = await mkdtemp(join(import.meta.dir, "../../../../tmp/command-replay-"))
  const workspace = join(root, "workspace")
  await mkdir(workspace)
  const marker = join(workspace, "executions.txt")
  const logs = join(root, "diagnostics")
  const salt = "命令测试盐"
  const executions = async () => (await Bun.file(marker).text()).trim().split("\n")
  const gate = () => ({ ready: false, release: Promise.withResolvers<void>() })
  let paused: ReturnType<typeof gate> | undefined
  const model = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(request) {
      const current = paused
      if (current && JSON.stringify(await request.json()).includes("等待受控回复")) {
        current.ready = true
        await Promise.race([current.release.promise, new Promise<void>((resolve) =>
          request.signal.addEventListener("abort", () => resolve(), { once: true }),
        )])
      }
      const event = (delta: object, finish_reason: string | null) =>
        "data: " + JSON.stringify({ id: "fixture", choices: [{ index: 0, delta, finish_reason }] }) + "\n\n"
      return new Response(
        event({ content: "受控命令回复" }, null) + event({}, "stop") + "data: [DONE]\n\n",
        { headers: { "content-type": "text/event-stream" } },
      )
    },
  })
  const config = {
    model: "fixture/fixture",
    formatter: false,
    lsp: false,
    provider: {
      fixture: {
        name: "受控模型",
        npm: "@ai-sdk/openai-compatible",
        options: { baseURL: model.url.origin + "/v1", apiKey: "qa-placeholder" },
        models: { fixture: { name: "测试", limit: { context: 128000, output: 2000 } } },
      },
    },
    command: {
      repeatcheck: { template: `!\`printf "执行\\n" >> '${marker.replaceAll("'", "'\\''")}'\`\n测试命令` },
    },
  }
  const start = () => {
    const child = Bun.spawn(["bun", "run", "--conditions=node", "src/index.ts", "serve", "--port", "0"], {
      cwd: resolve(import.meta.dir, "../../../opencode"),
      stdout: "pipe",
      stderr: "ignore",
      env: {
        ...process.env,
        XDG_CONFIG_HOME: join(root, "config"),
        XDG_DATA_HOME: join(root, "data"),
        CHIPMATE_DB: join(root, "replay.db"),
        CHIPMATE_CLIENT: "cli",
        CHIPMATE_SERVER_PASSWORD: "",
        CHIPMATE_DISABLE_MODELS_FETCH: "1",
        CHIPMATE_CONFIG_CONTENT: JSON.stringify(config),
        CHIPMATE_DIAGNOSTICS_DIR: logs,
        CHIPMATE_DIAGNOSTICS_SALT: salt,
        CHIPMATE_DIAGNOSTICS_WORKSPACE: workspace,
      },
    })
    let baseUrl: string | undefined
    void (async () => {
      let buffer = ""
      const decoder = new TextDecoder()
      for await (const bytes of child.stdout) {
        buffer = (buffer + decoder.decode(bytes, { stream: true })).slice(-4096)
        baseUrl ??= /chipmate server listening on (http:\/\/[^\s]+)/.exec(buffer)?.[1]
      }
    })().catch(() => undefined)
    return {
      child,
      async client(fetcher?: (request: Request) => Promise<Response>) {
        await expect.poll(() => baseUrl, { timeout: 30_000 }).toBeTruthy()
        return createChipMateClient({ baseUrl, directory: workspace, fetch: fetcher })
      },
    }
  }
  let cli = start()
  try {
    const client = await cli.client()
    const { data: session } = await client.session.create({ title: "重试回归" }, { throwOnError: true })
    const messageID = "msg_command_replay"
    const request = {
      sessionID: session.id, messageID, command: "repeatcheck", arguments: "", model: "fixture/fixture",
    }
    let first: unknown
    let attempt = 0
    const disconnected = await cli.client(async (req) => {
      const response = await fetch(req)
      if (++attempt === 1) {
        expect(response.status).toBe(200)
        first = await response.json()
        return new Response(JSON.stringify({ message: "受控丢回包" }), {
          status: 503, headers: { "retry-after-ms": "20", "content-type": "application/json" },
        })
      }
      return response
    })
    const confirmations = new MessageConfirmation()
    confirmations.track(messageID)
    confirmations.confirm(messageID)
    type Retry = (
      request: () => Promise<{ error?: unknown; response?: Response }>,
      sessionID: string,
      messageID: string,
      options: { command: true },
    ) => Promise<void>
    const host = Object.assign(Object.create(ChipMateProvider.prototype), {
      confirmations,
      retryAbortControllers: new Map(),
      postMessage: () => undefined,
    }) as { withRetry: Retry }
    await host.withRetry(() => disconnected.session.command(request), session.id, messageID, { command: true })
    expect(attempt).toBe(2)
    const { data: replay } = await client.session.command(request, { throwOnError: true })
    const { data: history } = await client.session.messages({ sessionID: session.id }, { throwOnError: true })
    expect(await executions()).toEqual(["执行"])
    expect(replay).toEqual(first)
    expect(history.find(({ info }) => info.id === messageID)?.parts).toHaveLength(1)
    expect(history.filter(({ info }) => info.role === "assistant" && info.parentID === messageID)).toHaveLength(1)
    await expect(host.withRetry(() => client.session.command({ ...request, arguments: "另一份内容" }),
      session.id, messageID, { command: true },
    )).rejects.toMatchObject({ code: "command_id_conflict" })
    const { data: other } = await client.session.create({ title: "另一会话" }, { throwOnError: true })
    const inOtherSession = await client.session.command({ ...request, sessionID: other.id })
    expect(inOtherSession.error).toMatchObject({ code: "command_id_conflict" })
    expect(await executions()).toHaveLength(1)

    const concurrentRequest = { ...request, messageID: "msg_command_concurrent", arguments: "等待受控回复" }
    paused = gate()
    const droppedConnection = new AbortController()
    const original = client.session.command(concurrentRequest, { signal: droppedConnection.signal })
    await expect.poll(() => paused?.ready, { timeout: 15_000 }).toBe(true)
    droppedConnection.abort()
    const follower = client.session.command(concurrentRequest)
    await expect.poll(async () => {
      const saved = await snapshot(join(logs, "conversation"), anonymous(workspace, salt), 0, Date.now(), AbortSignal.timeout(2500))
      return saved.records.some((row) => {
        const data = row.data as { stage?: string; result?: string; messageID?: string } | undefined
        return data?.stage === "command-replay" && data.result === "running" &&
          data.messageID === anonymous(concurrentRequest.messageID, salt)
      })
    }, { timeout: 10_000 }).toBe(true)
    paused.release.resolve()
    const [owner, duplicate] = await Promise.all([original, follower])
    expect(owner.response).toBeUndefined()
    expect(duplicate.response?.status).toBe(200)
    expect((await client.session.command(concurrentRequest)).data).toEqual(duplicate.data)
    expect(await executions()).toHaveLength(2)

    const explicit = await client.session.command({ ...request, messageID: "msg_command_explicit" }, { throwOnError: true })
    expect(explicit.data.info.id).not.toBe(replay.info.id)
    expect(await executions()).toHaveLength(3)

    const interruptedRequest = { ...concurrentRequest, messageID: "msg_command_interrupted" }
    paused = gate()
    const interrupted = client.session.command(interruptedRequest)
    await expect.poll(() => paused?.ready, { timeout: 15_000 }).toBe(true)
    cli.child.kill("SIGKILL")
    await cli.child.exited
    paused.release.resolve()
    await interrupted
    cli = start()
    const restarted = await cli.client()
    const afterRestart = await restarted.session.command(request, { throwOnError: true })
    expect(afterRestart.data).toEqual(first)
    const unknown = await restarted.session.command(interruptedRequest)
    expect(unknown.response?.status).toBe(409)
    expect(unknown.error).toMatchObject({ code: "command_result_unknown" })
    expect(await executions()).toHaveLength(4)

    const staticRequest = { ...request, messageID: "msg_command_static", command: "local-review" }
    const staticReply = (await restarted.session.command(staticRequest, { throwOnError: true })).data
    expect((await restarted.session.command(staticRequest, { throwOnError: true })).data).toEqual(staticReply)
  } finally {
    paused?.release.resolve()
    cli.child.kill("SIGKILL")
    await cli.child.exited
    model.stop(true)
    await rm(root, { recursive: true, force: true })
  }
}, 60_000)
