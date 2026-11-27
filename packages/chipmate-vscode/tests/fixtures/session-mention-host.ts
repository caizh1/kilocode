import "../setup/vscode-mock"
import { mkdtemp, mkdir, rm } from "node:fs/promises"
import { randomUUID } from "node:crypto"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { SdkSSEAdapter } from "../../src/services/cli-backend/sdk-sse-adapter"
import { resolveEventSessionId } from "../../src/services/cli-backend/connection-utils"
import { createChipMateClient } from "@chipmate/sdk/v2/client"
const { ChipMateProvider, unwrapSyncEvent } = await import("../../src/ChipMateProvider")

const scratch = await mkdtemp(join(tmpdir(), "chipmate-session-mention-"))
const directory = join(scratch, "project")
const sourceID = `ses_${randomUUID().replaceAll("-", "")}`
const expected = `验收证据=${randomUUID()}`
const official = process.env.CHIPMATE_RECALL_TEST_BREAK === "official"
const password = official ? process.env.DEEPSEEK_API_KEY : undefined
if (official && !password) throw new Error("官方模型验收未提供进程认证")
const cases = [
  "仓库归属", "目标分支", "基线版本", "补丁版本", "构建序号",
  "发布批次", "兼容等级", "回滚版本", "最终校验", "归档编号",
  "节点标识", "审批编号", "数据源代号", "迁移任务号", "验收工单",
  "备用方案", "保留策略", "恢复点", "重跑批次", "未确认项",
].map((label, index) => ({ label, index, value: index === 19 ? null : `确认值-${randomUUID().slice(0, 12)}` }))
const mode = process.env.CHIPMATE_RECALL_TEST_BREAK
const requests: Array<{ mode: string; cursor?: string; offset?: number }> = []
const events: unknown[] = []
const checks = { reference: false, paged: false, body: false, sourceUnchanged: false }
const model = Bun.serve({
  hostname: "127.0.0.1", port: 0,
  async fetch(request) {
    const input = await request.json() as {
      messages: Array<{ role: string; content: unknown; tool_calls?: Array<{ function: { arguments: string } }> }>
      tools?: Array<{ function: { name: string } }>
    }
    if (official) {
      const upstream = await fetch("https://api.deepseek.com/chat/completions", {
        method: "POST",
        headers: { Authorization: `Bearer ${password}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          ...input,
          tools: input.tools?.filter((tool) => tool.function.name === "chipmate_local_recall"),
          model: "deepseek-flash",
          thinking: { type: "disabled" },
          max_tokens: 2048,
        }),
        signal: request.signal,
      })
      if (!upstream.ok) {
        const error = await upstream.json().catch(() => null)
        return Response.json({ error: { message: `官方 API 请求失败（HTTP ${upstream.status}，${error?.error?.type ?? "无类型"}）` } }, { status: upstream.status })
      }
      return new Response(upstream.body, { headers: { "Content-Type": upstream.headers.get("Content-Type") ?? "text/event-stream" } })
    }
    const toolMessages = input.messages.filter((message) => message.role === "tool")
    const reference = input.messages.some((message) => message.role === "user" && JSON.stringify(message.content)?.includes(sourceID))
    checks.reference ||= reference
    let args: Record<string, unknown> | undefined
    let content = "历史会话验证未完成"
    if (reference && input.tools?.some((tool) => tool.function.name === "chipmate_local_recall")) {
      const last = toolMessages.at(-1)?.content
      if (!last) args = { mode: "read", sessionID: sourceID }
      else if (typeof last === "string") {
        try {
          const value = JSON.parse(last.startsWith("# Session: ") ? last.split("\n")[1]! : last)
          if (typeof value.text === "string" && value.text.includes(expected)) {
            checks.body = true
            content = value.text.match(/验收证据=[a-f0-9-]+/)![0]
          } else if (value.items?.some((item: { text?: string }) => item.text?.startsWith("正文定位"))) {
            const target = value.items.find((item: { text?: string }) => item.text?.startsWith("正文定位"))
            if (target.nextOffset !== null && mode !== "body") {
              args = {
                mode: "read_part", sessionID: sourceID,
                messageID: target.messageID, partID: target.partID, offset: target.nextOffset, revision: target.revision,
              }
            }
          } else if (value.nextCursor && mode !== "cursor") {
            checks.paged = true
            args = { mode: "read", sessionID: sourceID, cursor: value.nextCursor }
          }
        } catch {
          content = "历史会话工具返回无效"
        }
      }
    }
    if (args) requests.push(args as (typeof requests)[number])
    const delta = args ? { tool_calls: [{
      index: 0, id: `call_${requests.length}`, type: "function",
      function: { name: "chipmate_local_recall", arguments: JSON.stringify(args) },
    }] } : { content }
    const chunk = { id: "chatcmpl-recall", object: "chat.completion.chunk", model: "selection-model", created: 1 }
    return new Response([
      { ...chunk, choices: [{ index: 0, delta: { role: "assistant", ...delta }, finish_reason: null }] },
      { ...chunk, choices: [{ index: 0, delta: {}, finish_reason: args ? "tool_calls" : "stop" }], usage: { prompt_tokens: 2000, completion_tokens: 100, total_tokens: 2100 } },
    ].map((data) => `data: ${JSON.stringify(data)}\n\n`).join("") + "data: [DONE]\n\n", {
      headers: { "Content-Type": "text/event-stream" },
    })
  },
})

await mkdir(directory, { recursive: true })
const credentials = randomUUID()
const config = {
  enabled_providers: ["selection-test"],
  provider: { "selection-test": {
    name: "历史会话协议验证", npm: "@ai-sdk/openai-compatible",
    options: { baseURL: `${model.url.origin}/v1`, apiKey: "fixture" },
    models: { "selection-model": { name: "历史会话协议验证模型", limit: { context: 131072, output: 2048 } } },
  } },
  indexing: { enabled: false },
  permission: {
    chipmate_local_recall: "allow", recall: "allow",
    bash: "deny", read: "deny", grep: "deny", glob: "deny", edit: "deny",
    write: "deny", webfetch: "deny", websearch: "deny", task: "deny",
  },
}
await Bun.write(join(directory, "chipmate.json"), JSON.stringify(config))
const timestamp = Date.now() - 60_000
const corpus = official ? cases.filter((item) => item.value !== null) : []
const messages = Array.from({ length: 9 + corpus.length }, (_, index) => {
  const suffix = String(index).padStart(12, "0")
  const id = `msg_${suffix}HISTORY`
  const item = corpus[index - 9]
  const text = item
    ? `迁移交接。条目：${item.label}。旧记录已作废。最终确认：${item.value}。对应工作树：验收工作树。`
    : index === 2
    ? `正文定位${"中".repeat(2150)}${expected}`
    : `第 ${index} 轮\n${"讨论记录".repeat(4000)}`
  return {
    info: {
      id, role: "user", sessionID: sourceID, time: { created: timestamp + index },
      agent: "ask", model: { providerID: "selection-test", modelID: "selection-model" },
    },
    parts: [{ id: `prt_${suffix}HISTORY`, messageID: id, sessionID: sourceID, type: "text", text }],
  }
})
const exportFile = join(scratch, "history.json")
await Bun.write(exportFile, JSON.stringify({
  info: {
    id: sourceID, slug: "recall-fixture", version: "1.0.0",
    title: mode === "layout" ? "早期迁移讨论与跨项目兼容性验收".repeat(15) : "早期迁移讨论",
    time: { created: timestamp, updated: timestamp, archived: mode === "layout" ? timestamp + 1 : undefined },
  },
  messages,
}))
const entry = new URL("../../../opencode/src/index.ts", import.meta.url).pathname
const preload = Bun.resolveSync("@opentui/solid/preload", dirname(entry))
const env = {
  ...process.env,
  DEEPSEEK_API_KEY: undefined,
  CHIPMATE_DB: join(scratch, "history.db"),
  CHIPMATE_TEST_HOME: join(scratch, "home"),
  CHIPMATE_CONFIG_DIR: join(scratch, "config"),
  CHIPMATE_CONFIG: join(directory, "chipmate.json"),
  CHIPMATE_DISABLE_DEFAULT_PLUGINS: "true",
  CHIPMATE_TELEMETRY_LEVEL: "off",
  CHIPMATE_CLIENT: "vscode",
  CHIPMATE_SERVER_PASSWORD: credentials,
}
function cli(args: string[]) {
  return Bun.spawn([process.execPath, "--preload", preload, "--conditions=node", entry, ...args], {
    cwd: directory, env, stdout: "pipe", stderr: "inherit",
  })
}
const imported = cli(["import", exportFile])
if (await imported.exited) throw new Error(`历史导入失败：${await new Response(imported.stdout).text()}`)
const backend = cli(["serve", "--port", "0"])
const baseUrl = await (async () => {
  let output = ""
  for await (const chunk of backend.stdout) {
    output += Buffer.from(chunk).toString()
    const url = output.match(/http:\/\/127\.0\.0\.1:\d+/)?.[0]
    if (url) return url
  }
  throw new Error("源码后端未启动")
})()
const client = createChipMateClient({
  baseUrl, directory, headers: { Authorization: `Basic ${Buffer.from(`chipmate:${credentials}`).toString("base64")}` },
})
const current = (await client.session.create({ directory, title: "历史会话引用验收" }, { throwOnError: true })).data
const sourceBefore = (await client.session.get({ directory, sessionID: sourceID }, { throwOnError: true })).data
type HostBridge = {
  setupWebviewMessageHandler(webview: unknown): void
  getRootDirectory(): string
  handleEvent(event: unknown, directory?: string): void
  postMessage(message: unknown): void
}
const messageSessions = new Map<string, string>()
const provider = new ChipMateProvider(
  { subscriptions: [] } as never,
  {
    getClient: () => client, unregisterVisible() {}, unregisterAttached() {},
    recordMessageSessionId(messageID: string, sessionID: string) { messageSessions.set(messageID, sessionID) },
    resolveEventSessionId(event: Parameters<typeof resolveEventSessionId>[0]) {
      return resolveEventSessionId(event, (id) => messageSessions.get(id), (id, session) => messageSessions.set(id, session))
    },
    getConnectionState: () => "connected", registerVisible() {}, registerAttached() {},
  } as never,
)
const bridge = provider as unknown as HostBridge
bridge.getRootDirectory = () => directory
bridge.postMessage = (message) => { events.push(message) }
provider.setSessionDirectory(current.id, directory)
provider.registerSession(current)
let receive: ((message: Record<string, unknown>) => Promise<unknown>) | undefined
bridge.setupWebviewMessageHandler({
  onDidReceiveMessage(handler: typeof receive) {
    receive = handler
    return { dispose() {} }
  },
})
const stream = new SdkSSEAdapter(client)
stream.onEvent((payload, eventDirectory) => {
  const event = unwrapSyncEvent(payload)
  if (event && resolveEventSessionId(payload, (id) => messageSessions.get(id)) === current.id) {
    bridge.handleEvent(event, eventDirectory)
  }
})
await new Promise<void>((resolve, reject) => {
  const timer = setTimeout(() => reject(new Error("源码后端事件订阅超时")), 5000)
  const unsubscribe = stream.onStateChange((state) => {
    if (state !== "connected") return
    clearTimeout(timer)
    unsubscribe()
    resolve()
  })
  stream.connect()
})

async function runBenchmark() {
  const results = []
  const work = cases.flatMap((item) => Array.from({ length: 3 }, (_, round) => ({ item, round })))
  for (let start = 0; start < work.length; start += 8) {
    const batch = await Promise.all(work.slice(start, start + 8).map(async ({ item, round }) => {
      const begin = performance.now()
      let sessionID: string | undefined
      try {
        const session = (await client.session.create({ directory, title: "历史会话基准验收" }, { throwOnError: true })).data
        sessionID = session.id
        const answer = await client.session.prompt({
          directory, sessionID: session.id, agent: "ask",
          model: { providerID: "selection-test", modelID: "selection-model" },
          parts: [
            { type: "text", text: `在引用的历史会话中查找迁移交接条目「${item.label}」的最终确认值。给出精确值和在工具结果中看到的消息 ID。先按条目名查找相关消息，没有记录时回答“未找到”。` },
            { type: "file", mime: "text/plain", url: `session:${sourceID}`, filename: "handoff.md" },
          ],
        }, { throwOnError: true, signal: AbortSignal.timeout(35000) })
        const stored = (await client.session.messages({ directory, sessionID: session.id, limit: 50 }, { throwOnError: true })).data
        const text = answer.data.parts.flatMap((part) => part.type === "text" ? [part.text] : []).join("\n")
        const read = stored.flatMap((message) => message.parts.flatMap((part) => part.type === "tool" &&
          part.tool === "chipmate_local_recall" && part.state.status === "completed" ? [part.state.output] : []))
        const source = item.value ? messages[item.index + 9]?.info.id : undefined
        const cited = text.match(/msg_[A-Za-z0-9_-]+/g) ?? []
        return {
          条目: item.label, 轮次: round + 1, 耗时毫秒: Math.round(performance.now() - begin),
          事实正确: item.value ? text.includes(item.value) : text.includes("未找到"),
          证据覆盖: item.value ? read.some((result) => result.includes(item.value!) && result.includes(source!)) : read.length > 0,
          来源正确: source ? cited.includes(source) && cited.every((citation) => read.some((result) => result.includes(citation))) : cited.length === 0,
          伪造来源: cited.some((citation) => !read.some((result) => result.includes(citation))),
          漏标来源: Boolean(source && cited.length === 0),
          错配来源: Boolean(source && cited.length > 0 && !cited.includes(source)),
          工具调用数: read.length, 错误: answer.data.info.error?.name,
        }
      } catch (error) {
        if (sessionID) await client.session.abort({ directory, sessionID }).catch(() => undefined)
        return { 条目: item.label, 轮次: round + 1, 耗时毫秒: Math.round(performance.now() - begin), 错误: error instanceof Error ? error.name : "请求失败" }
      }
    }))
    results.push(...batch)
    console.log(`已评分 ${results.length}/${work.length} 次`)
  }
  return results
}

const host = Bun.serve({
  hostname: "127.0.0.1", port: 0, idleTimeout: 255,
  async fetch(request) {
    const url = new URL(request.url)
    const headers = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "content-type" }
    if (request.method === "OPTIONS") return new Response(null, { headers })
    if (url.pathname === "/bootstrap") return Response.json({ current, directory, expected }, { headers })
    if (url.pathname === "/events") return Response.json(events.slice(Number(url.searchParams.get("after") ?? 0)), { headers })
    if (url.pathname === "/message") {
      const message = await request.json() as Record<string, unknown>
      if (mode === "attachment" && message.type === "sendMessage") message.files = []
      await receive?.(message)
      return Response.json({ ok: true }, { headers })
    }
    if (url.pathname === "/benchmark" && official && request.method === "POST") {
      return Response.json(await runBenchmark(), { headers })
    }
    if (url.pathname === "/checks") {
      const source = (await client.session.get({ directory, sessionID: sourceID }, { throwOnError: true })).data
      checks.sourceUnchanged = JSON.stringify(source) === JSON.stringify(sourceBefore)
      const state = await client.session.status({ directory })
      const stored = await client.session.messages({ directory, sessionID: current.id, limit: 10 })
      return Response.json({
        ...checks, requests, status: state.data?.[current.id]?.type,
        messages: stored.data?.map(({ info, parts }) => ({
          role: info.role, error: info.role === "assistant" ? info.error : undefined,
          agent: info.agent, files: parts.filter((part) => part.type === "file").length,
        })),
        eventTypes: [...new Set(events.map((event) => (event as { type: string }).type))],
      }, { headers })
    }
    return new Response(null, { status: 404, headers })
  },
})
const stop = async () => {
  stream.dispose()
  host.stop(true)
  model.stop(true)
  try {
    provider.dispose()
  } finally {
    backend.kill()
    const timer = setTimeout(() => backend.kill("SIGKILL"), 4000)
    try {
      await backend.exited
      await rm(scratch, { recursive: true, force: true })
    } finally {
      clearTimeout(timer)
    }
  }
}
process.once("SIGTERM", () => void stop())
process.once("SIGINT", () => void stop())
console.log(`历史会话测试宿主 ${host.url.origin}`)
