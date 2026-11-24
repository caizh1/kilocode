import { afterAll, expect, test } from "bun:test"
import { HttpRouter } from "effect/unstable/http"
import { createChipMateClient } from "@chipmate/sdk/v2/client"
import { HttpApiApp } from "../../src/server/routes/instance/httpapi/server"
import { ChipMateSessionPromptQueue } from "../../src/chipmate/session/prompt-queue"
import { SessionID } from "../../src/session/schema"
import { disposeAllInstances, tmpdir } from "../fixture/fixture"

const directoryOptions = { throwOnError: true } as const

function chunk(delta: Record<string, unknown>, finish: string | null = null) {
  return `data: ${JSON.stringify({
    id: "side-chat-test",
    object: "chat.completion.chunk",
    choices: [{ index: 0, delta, finish_reason: finish }],
  })}\n\n`
}

function response(content: string, wait?: Promise<void>, call = false) {
  const encoder = new TextEncoder()
  return new Response(
    new ReadableStream<Uint8Array>({
      start(stream) {
        stream.enqueue(encoder.encode(chunk({ role: "assistant" })))
        const body = call
          ? chunk({
              tool_calls: [
                {
                  index: 0,
                  id: "call_side_chat",
                  type: "function",
                  function: { name: "send_message_to_thread", arguments: JSON.stringify({ text: content }) },
                },
              ],
            })
          : chunk({ content })
        const finish = () => {
          stream.enqueue(encoder.encode(body + chunk({}, call ? "tool_calls" : "stop") + "data: [DONE]\n\n"))
          stream.close()
        }
        if (wait) void wait.then(finish)
        else finish()
      },
    }),
    { headers: { "content-type": "text/event-stream" } },
  )
}

async function eventually<T>(query: () => Promise<T | undefined>, label: string): Promise<T> {
  const until = Date.now() + 12_000
  while (Date.now() < until) {
    const result = await query()
    if (result !== undefined) return result
    await Bun.sleep(40)
  }
  throw new Error(`未观察到${label}`)
}

afterAll(disposeAllInstances)

test("运行中的主会话可分出侧聊，且一次人工确认让结论到达正在运行的模型", async () => {
  const parentStarted = Promise.withResolvers<void>()
  const finishParent = Promise.withResolvers<void>()
  const received = Promise.withResolvers<{ active?: string; body: string }>()
  const receivedText = "唯一的回传结论 ZK17"
  const parentPrompt = "主会话的背景材料 ORIGIN-K3"
  const sidePrompt = "把验证结论发给主会话"
  let parentID: string | undefined
  let sideFirst: string | undefined
  let deliveries = 0
  let parentCalls = 0
  const provider = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(request) {
      if (!request.url.endsWith("/chat/completions")) return new Response(null, { status: 404 })
      const body = (await request.json()) as { messages: Array<{ role: string; content: unknown }> }
      const raw = JSON.stringify(body)
      const last = body.messages.findLast((item) => item.role !== "system")
      if (JSON.stringify(last?.content)?.includes(sidePrompt)) {
        sideFirst = raw
        return response(receivedText, undefined, true)
      }
      if (last?.role === "tool") return response("侧聊收到发送回执")
      if (raw.includes(receivedText)) {
        deliveries++
        received.resolve({
          active: (parentID && ChipMateSessionPromptQueue.active(SessionID.make(parentID))) || undefined,
          body: raw,
        })
        return response("主会话已经采用这条结论")
      }
      if (raw.includes(parentPrompt)) {
        parentCalls++
        parentStarted.resolve()
        return response("主会话第一步", finishParent.promise)
      }
      return response("额外调用")
    },
  })
  const server = HttpRouter.toWebHandler(HttpApiApp.routes, { disableLogger: true })
  try {
    await using dir = await tmpdir({
      git: true,
      init: async (folder) => {
        await Bun.write(
          `${folder}/opencode.json`,
          JSON.stringify({
            enabled_providers: ["alibaba"],
            model: "alibaba/qwen-plus",
            permission: "allow",
            provider: { alibaba: { options: { apiKey: "test-key", baseURL: `${provider.url.origin}/v1` } } },
          }),
        )
      },
    })
    const directory = dir.path
    const client = createChipMateClient({
      baseUrl: "http://localhost",
      directory,
      fetch: ((request: Request) => server.handler(request, HttpApiApp.context)) as unknown as typeof fetch,
    })
    const parent = (await client.session.create({ directory, title: "并行验证" }, directoryOptions)).data
    parentID = parent.id
    const readParent = async () =>
      (await client.session.messages({ sessionID: parent.id, directory }, directoryOptions)).data
    await client.session.promptAsync(
      {
        sessionID: parent.id,
        directory,
        agent: "code",
        parts: [{ type: "text", text: parentPrompt }],
      },
      directoryOptions,
    )
    await parentStarted.promise
    const active = ChipMateSessionPromptQueue.active(SessionID.make(parent.id))
    expect(active).toBeDefined()
    expect((await client.session.fork({ sessionID: parent.id, directory })).response.status).toBe(409)

    const operationID = crypto.randomUUID()
    const open = async () =>
      (await client.session.sideChat({ sessionID: parent.id, directory, operationID }, directoryOptions)).data
    const side = await open()
    expect((await open()).id).toBe(side.id)
    expect(side.parentID).toBeUndefined()
    expect(side.metadata?.["chipmate.sideChat"]).toMatchObject({ sourceSessionID: parent.id })
    const sideHistory = await client.session.messages({ sessionID: side.id, directory }, directoryOptions)
    expect(JSON.stringify(sideHistory.data)).toContain("侧边对话分界")
    expect(parentCalls).toBe(1)

    await client.session.promptAsync(
      {
        sessionID: side.id,
        directory,
        agent: "code",
        // Remote clients may generate IDs with a different clock.
        messageID: "msg_000000000000sidechat-test",
        parts: [{ type: "text", text: sidePrompt }],
      },
      directoryOptions,
    )
    const findApproval = async () =>
      (await client.permission.list({ directory }, directoryOptions)).data.find(
        (item) => item.sessionID === side.id && item.permission === "send_message_to_thread",
      )
    const approval = await eventually(findApproval, "侧聊回传确认")
    expect(approval.metadata.message).toBe(receivedText)
    expect(sideFirst).toContain(parentPrompt)
    expect(sideFirst).toContain("侧边对话分界")
    await client.permission.reply({ requestID: approval.id, directory, reply: "once" }, directoryOptions)
    expect((await findApproval())?.id).toBe(approval.id)
    expect(JSON.stringify(await readParent())).not.toContain(receivedText)

    await client.permission.reply(
      { requestID: approval.id, directory, reply: "once", interactive: true },
      directoryOptions,
    )
    await eventually(
      async () =>
        (await readParent()).find((item) =>
          item.parts.some((part) => part.type === "text" && part.text === `来自侧聊\n\n${receivedText}`),
        ),
      "主会话收到结论",
    )
    finishParent.resolve()
    const actual = await received.promise
    expect(actual.active).toBe(active)
    expect(actual.body).toContain(receivedText)
    await eventually(
      async () =>
        (await readParent()).find((item) =>
          item.parts.some((part) => part.type === "text" && part.text === "主会话已经采用这条结论"),
        ),
      "主模型回复",
    )
    const sideMessages = async () =>
      (await client.session.messages({ sessionID: side.id, directory }, directoryOptions)).data
    await eventually(
      async () =>
        (await sideMessages()).find((item) =>
          item.parts.some(
            (part) =>
              part.type === "tool" &&
              part.tool === "send_message_to_thread" &&
              part.state.status === "completed" &&
              part.state.title === "已发送到主会话",
          ),
        ),
      "侧聊发送回执",
    )
    expect(deliveries).toBe(1)
    expect((await readParent()).filter((item) => item.info.role === "user")).toHaveLength(2)
    const forged = (
      await client.session.update(
        {
          sessionID: side.id,
          directory,
          metadata: { note: "保留侧聊关系", "chipmate.sideChat": { sourceSessionID: "ses_wrong" } },
        },
        directoryOptions,
      )
    ).data
    expect(forged.metadata?.["chipmate.sideChat"]).toEqual(side.metadata?.["chipmate.sideChat"])
  } finally {
    finishParent.resolve()
    await server.dispose()
    provider.stop(true)
  }
}, 30_000)

test("同一个父会话的两个历史版本在编辑与删除后仍分别可读", async () => {
  const model = Bun.serve({
    port: 0, hostname: "127.0.0.1", fetch: () => response("本次固定历史已写入。"),
  })
  await using dir = await tmpdir({
    git: true,
    init: async (folder) => {
      await Bun.write(`${folder}/opencode.json`, JSON.stringify({
        enabled_providers: ["alibaba"], model: "alibaba/qwen-plus", permission: "allow",
        provider: { alibaba: { options: { apiKey: "test-key", baseURL: `${model.url.origin}/v1` } } },
      }))
    },
  })
  const directory = dir.path
  const server = HttpRouter.toWebHandler(HttpApiApp.routes, { disableLogger: true })
  const client = createChipMateClient({
    baseUrl: "http://localhost", directory,
    fetch: ((request: Request) => server.handler(request, HttpApiApp.context)) as unknown as typeof fetch,
  })
  try {
    const parent = (await client.session.create({ directory, title: "冻结历史测试" }, directoryOptions)).data
    await client.session.promptAsync({
      directory, sessionID: parent.id, agent: "code", parts: [{ type: "text", text: "第一个版本" }],
    }, directoryOptions)
    const first = await eventually(async () => {
      const items = (await client.session.messages({ directory, sessionID: parent.id }, directoryOptions)).data
      if (!items.some(({ info }) => info.role === "assistant" && info.time.completed)) return
      return items.find(({ info }) => info.role === "user")
    }, "主会话完成回复")
    const msg = first.info.id
    const part = first.parts.find((part) => part.type === "text")!
    const open = async () => (await client.session.sideChat({
      directory, sessionID: parent.id, operationID: crypto.randomUUID(),
    }, directoryOptions)).data
    const a = await open()
    await client.part.update({
      directory, sessionID: parent.id, messageID: msg, partID: part.id,
      part: { id: part.id, sessionID: parent.id, messageID: msg, type: "text", text: "第二个版本" },
    }, directoryOptions)
    const b = await open()
    const late = "父会话在侧聊打开后追加的消息"
    await client.session.promptAsync({
      directory, sessionID: parent.id, agent: "code", noReply: true,
      parts: [{ type: "text", text: late }],
    }, directoryOptions)
    await eventually(async () => {
      const items = (await client.session.messages({ directory, sessionID: parent.id }, directoryOptions)).data
      return items.find((message) => message.parts.some((part) => part.type === "text" && part.text === late))
    }, "父会话追加的消息")
    for (const [side, value] of [[a, "第一个版本"], [b, "第二个版本"]] as const) {
      const page = await client.session.messages({ sessionID: side.id, directory, limit: 1 }, directoryOptions)
      expect(page.data[0]?.parts).toMatchObject([{ metadata: { sideChatBoundary: true } }])
      const next = await client.session.messages({
        sessionID: side.id, directory, limit: 2, before: page.response.headers.get("X-Next-Cursor")!,
      }, directoryOptions)
      expect(next.data[0]?.parts).toMatchObject([{ text: value }])
      const own = await client.session.messages({ sessionID: side.id, directory, ownOnly: "true" }, directoryOptions)
      expect(own.data).toHaveLength(1)
      const snapshot = (await client.session.messages({ sessionID: side.id, directory }, directoryOptions)).data
      expect(JSON.stringify(snapshot)).not.toContain(late)
    }
    const edit = await client.part.update({
      directory, sessionID: a.id, messageID: msg, partID: part.id,
      part: { id: part.id, sessionID: a.id, messageID: msg, type: "text", text: "越界修改" },
    })
    expect(edit.response.status).toBe(400)
    await client.session.delete({ sessionID: parent.id, directory }, directoryOptions)
    const left = await client.session.message({ sessionID: a.id, directory, messageID: msg }, directoryOptions)
    const right = await client.session.message({ sessionID: b.id, directory, messageID: msg }, directoryOptions)
    expect(left.data.parts).toMatchObject([{ text: "第一个版本" }])
    expect(right.data.parts).toMatchObject([{ text: "第二个版本" }])
    await client.session.delete({ sessionID: a.id, directory }, directoryOptions)
    const retained = await client.session.message({ sessionID: b.id, directory, messageID: msg }, directoryOptions)
    expect(retained.data.parts).toMatchObject([{ text: "第二个版本" }])
  } finally {
    await server.dispose()
    model.stop(true)
  }
}, 30_000)
