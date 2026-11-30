import { afterAll, expect, test } from "bun:test"
import { Effect, ManagedRuntime } from "effect"
import { eq } from "drizzle-orm"
import { memoMap } from "@opencode-ai/core/effect/memo-map"
import { Database } from "@opencode-ai/core/database/database"
import { MessageTable, PartTable } from "@opencode-ai/core/session/sql"
import { AppNodeBuilderV1 } from "../../src/effect/app-node-builder-v1"
import { ProviderV2 } from "@opencode-ai/core/provider"
import { ModelV2 } from "@opencode-ai/core/model"
import { HttpRouter } from "effect/unstable/http"
import { createChipMateClient } from "@chipmate/sdk/v2/client"
import { HttpApiApp } from "../../src/server/routes/instance/httpapi/server"
import { ChipMateSessionPromptQueue } from "../../src/chipmate/session/prompt-queue"
import type { MessageV2 } from "../../src/session/message-v2"
import { MessageID, PartID, SessionID } from "../../src/session/schema"
import { disposeAllInstances, tmpdir } from "../fixture/fixture"

const directoryOptions = { throwOnError: true } as const

function chunk(delta: Record<string, unknown>, finish: string | null = null) {
  return `data: ${JSON.stringify({
    id: "side-chat-test",
    object: "chat.completion.chunk",
    choices: [{ index: 0, delta, finish_reason: finish }],
  })}\n\n`
}

function response(content: string, wait?: Promise<void>, call?: { name: string; arguments: string }) {
  const encoder = new TextEncoder()
  let cancelled = false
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
                  function: call,
                },
              ],
            })
          : chunk({ content })
        const finish = () => {
          if (cancelled) return
          stream.enqueue(encoder.encode(body + chunk({}, call ? "tool_calls" : "stop") + "data: [DONE]\n\n"))
          stream.close()
        }
        if (wait) void wait.then(finish)
        else finish()
      },
      cancel() { cancelled = true },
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

test.each(["当前轮", "已有排队", "主轮已结束", "连续回传", "原轮停止", "原审批等待", "原提问等待", "双主会话", "拒绝"])("侧聊回传：%s", async (scenario) => {
  const queued = scenario === "已有排队"
  const twice = scenario === "连续回传"
  const secondPrompt = "回传第二条补充说明"
  const secondText = "保留原轮次，校验标记 QA48"
  const questionWait = scenario === "原提问等待"
  const approvalWait = scenario === "原审批等待"
  const idle = scenario === "主轮已结束"
  const parentStarted = Promise.withResolvers<void>()
  const finishParent = Promise.withResolvers<void>()
  const received = Promise.withResolvers<{ active?: string; body: string }>()
  const otherPrompt = "另一主会话独立检查"
  const otherText = "只交给另一主会话的指令 QA62"
  const otherStarted = Promise.withResolvers<void>()
  const finishOther = Promise.withResolvers<void>()
  const otherRequests: string[] = []
  const receivedText = "跳过 B，改写 C，校验标记 ZK17"
  const parentPrompt = "主会话的背景材料 ORIGIN-K3"
  const sidePrompt = "把验证结论发给主会话"
  let parentID: string | undefined
  let sideFirst: string | undefined
  let deliveries = 0
  let parentCalls = 0
  let folder = ""
  const provider = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(request) {
      if (!request.url.endsWith("/chat/completions")) return new Response(null, { status: 404 })
      const body = (await request.json()) as { messages: Array<{ role: string; content: unknown }> }
      const raw = JSON.stringify(body)
      const last = body.messages.findLast((item) => item.role !== "system")
      if (raw.includes(otherPrompt)) {
        if (raw.includes(sidePrompt)) {
          if (last?.role === "tool") return response("另一侧聊已收到回执")
          return response("", undefined, { name: "send_message_to_thread", arguments: JSON.stringify({ text: otherText }) })
        }
        otherRequests.push(raw)
        otherStarted.resolve()
        if (raw.includes(otherText)) return response("另一主会话已执行")
        return response("", finishOther.promise, { name: "read", arguments: JSON.stringify({ filePath: folder + "/a.txt" }) })
      }
      if (JSON.stringify(last?.content)?.includes(secondPrompt)) return response("", undefined, { name: "send_message_to_thread", arguments: JSON.stringify({ text: secondText }) })
      if (JSON.stringify(last?.content)?.includes(sidePrompt)) {
        sideFirst = raw
        return response("", undefined, { name: "send_message_to_thread", arguments: JSON.stringify({ text: receivedText }) })
      }
      if (raw.includes(sidePrompt)) return response("侧聊收到发送回执")
      if (JSON.stringify(last?.content)?.includes("普通任务 D")) return response("普通任务完成")
      if (raw.includes("执行写入")) return response("主会话已经采用这条结论")
      if (raw.includes(receivedText)) {
        deliveries++
        received.resolve({
          active: (parentID && ChipMateSessionPromptQueue.active(SessionID.make(parentID))) || undefined,
          body: raw,
        })
        return response("", undefined, { name: "write", arguments: JSON.stringify({ filePath: folder + "/c.txt", content: "执行写入" }) })
      }
      if (raw.includes(parentPrompt)) {
        parentCalls++
        parentStarted.resolve()
        if (parentCalls > 1 && idle) return response("原任务自然结束")
        if (parentCalls > 1) return response("", undefined, { name: "write", arguments: JSON.stringify({ filePath: folder + "/b.txt", content: "执行写入" }) })
        if (questionWait) return response("", finishParent.promise, { name: "question", arguments: JSON.stringify({
          questions: [{ header: "原任务", question: "是否继续？", options: [{ label: "是", description: "继续原任务" }] }],
        }) })
        return response("", finishParent.promise, { name: "read", arguments: JSON.stringify({ filePath: folder + "/a.txt" }) })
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
            permission: approvalWait ? { "*": "allow", read: "ask" } : "allow",
            provider: { alibaba: { options: { apiKey: "test-key", baseURL: `${provider.url.origin}/v1` } } },
          }),
        )
      },
    })
    const directory = dir.path
    folder = directory
    await Bun.write(folder + "/a.txt", "主会话检查 A")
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

    if (scenario === "拒绝") {
      await client.permission.reply({ requestID: approval.id, directory, reply: "reject", interactive: true }, directoryOptions)
      await eventually(async () => ChipMateSessionPromptQueue.active(SessionID.make(side.id)) === undefined || undefined, "侧聊处理拒绝")
      expect(JSON.stringify(await readParent())).not.toContain(receivedText)
      expect(deliveries).toBe(0)
      return
    }
    if (idle) {
      finishParent.resolve()
      await eventually(async () => !ChipMateSessionPromptQueue.active(SessionID.make(parent.id)) || undefined, "主轮自然结束")
    }
    const pendingRead = async () => (await client.permission.list({ directory }, directoryOptions)).data
      .find((item) => item.sessionID === parent.id && item.permission === "read")
    const pendingQuestion = async () => (await client.question.list({ directory }, directoryOptions)).data.find((item) => item.sessionID === parent.id)
    if (approvalWait || questionWait) finishParent.resolve()
    const originalQuestion = questionWait ? await eventually(pendingQuestion, "原提问") : undefined
    const originalApproval = approvalWait ? await eventually(pendingRead, "主会话读取审批") : undefined
    if (scenario === "双主会话") {
      const other = (await client.session.create({ directory, title: "另一主会话" }, directoryOptions)).data
      await client.session.promptAsync({ sessionID: other.id, directory, agent: "code", parts: [{ type: "text", text: otherPrompt }] }, directoryOptions)
      await otherStarted.promise
      const panel = (await client.session.sideChat({ sessionID: other.id, directory, operationID: crypto.randomUUID() }, directoryOptions)).data
      await client.session.promptAsync({ sessionID: panel.id, directory, agent: "code", parts: [{ type: "text", text: sidePrompt }] }, directoryOptions)
      const request = await eventually(async () => (await client.permission.list({ directory }, directoryOptions)).data.find(
        (item) => item.sessionID === panel.id && item.permission === "send_message_to_thread"), "另一侧聊确认")
      expect(request.metadata.sessionID).toBe(other.id)
      expect(request.metadata.message).toBe(otherText)
      await client.permission.reply({ requestID: request.id, directory, reply: "once", interactive: true }, directoryOptions)
      expect((await findApproval())?.id).toBe(approval.id)
      finishOther.resolve()
      await eventually(async () => otherRequests.some((body) => body.includes(otherText)) || undefined, "另一主会话读取回传")
      expect(otherRequests.join("")).not.toContain(receivedText)
      expect(JSON.stringify(await readParent())).not.toContain(otherText)
    }
    const waiting = MessageID.ascending()
    if (queued) {
      await client.session.promptAsync({ sessionID: parent.id, directory, messageID: waiting,
        parts: [{ type: "text", text: "普通任务 D" }] }, directoryOptions)
      await eventually(async () => ChipMateSessionPromptQueue.snapshot(SessionID.make(parent.id)).includes(waiting) || undefined, "普通任务排队")
    }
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
    if (scenario === "原轮停止") {
      await client.session.stopPromptSubmission({ sessionID: parent.id, directory, messageID: active! }, directoryOptions)
      finishParent.resolve()
      await eventually(async () => !ChipMateSessionPromptQueue.active(SessionID.make(parent.id)) || undefined, "原轮停止")
      expect(deliveries).toBe(0)
      expect(await Bun.file(folder + "/c.txt").exists()).toBe(false)
      return
    }
    if (originalQuestion) {
      expect((await pendingQuestion())?.id).toBe(originalQuestion.id)
      expect(deliveries).toBe(0)
      await client.question.reply({ requestID: originalQuestion.id, directory, answers: [["是"]] }, directoryOptions)
    }
    if (originalApproval) {
      expect((await pendingRead())?.id).toBe(originalApproval.id)
      expect(deliveries).toBe(0)
      await client.permission.reply({ requestID: originalApproval.id, directory, reply: "once", interactive: true }, directoryOptions)
    }
    if (queued) {
      await client.permission.reply({ requestID: approval.id, directory, reply: "once", interactive: true })
    }
    if (twice) {
      await client.session.promptAsync({ sessionID: side.id, directory, agent: "code",
        parts: [{ type: "text", text: secondPrompt }] }, directoryOptions)
      const second = await eventually(findApproval, "第二条回传确认")
      expect(second.metadata.message).toBe(secondText)
      await client.permission.reply({ requestID: second.id, directory, reply: "once", interactive: true }, directoryOptions)
      await eventually(async () => (await readParent()).find((item) => item.parts.some((part) =>
        part.type === "text" && part.text.includes(secondText) && part.metadata?.sideChatDelivery === "current")), "第二条回执")
    }
    expect(ChipMateSessionPromptQueue.snapshot(SessionID.make(parent.id))).toEqual(queued ? [waiting] : [])
    finishParent.resolve()
    const actual = await received.promise
    if (idle) {
      expect(actual.active).toBeDefined()
      expect(actual.active).not.toBe(active)
    } else expect(actual.active).toBe(active)
    expect(actual.body).toContain(receivedText)
    expect(actual.body).not.toContain(otherText)
    if (twice) expect(actual.body.indexOf(secondText)).toBeGreaterThan(actual.body.indexOf(receivedText))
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
              part.state.output === (idle ? "已开始新一轮" : "已送达当前轮"),
          ),
        ),
      "侧聊发送回执",
    )
    if (queued) await eventually(async () => (await readParent()).find((item) =>
      item.parts.some((part) => part.type === "text" && part.text === "普通任务完成")), "普通任务完成")
    expect(await Bun.file(folder + "/b.txt").exists()).toBe(false)
    expect(await Bun.file(folder + "/c.txt").text()).toBe("执行写入")
    expect((await readParent()).flatMap((item) => item.parts).filter((p) => p.type === "tool" && p.tool === "write")).toHaveLength(1)
    expect(deliveries).toBe(1)
    expect((await readParent()).filter((item) => item.info.role === "user")).toHaveLength(queued || twice ? 3 : 2)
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
    finishOther.resolve()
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
        enabled_providers: ["alibaba"], model: "alibaba/qwen-plus", permission: { "*": "allow" },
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

test("多轮压缩后的侧聊只持久化分界，首发读取最后成功摘要和保留尾部", async () => {
  const question = "验证侧聊的首条请求"
  const prompt = Promise.withResolvers<string>()
  const provider = Bun.serve({
    port: 0, hostname: "127.0.0.1",
    async fetch(request) {
      const raw = JSON.stringify(await request.json())
      if (raw.includes(question)) prompt.resolve(raw)
      return response("已读取固定背景")
    },
  })
  const database = ManagedRuntime.make(AppNodeBuilderV1.build(Database.node), { memoMap })
  const server = HttpRouter.toWebHandler(HttpApiApp.routes, { disableLogger: true, memoMap })
  try {
    await using dir = await tmpdir({
      git: true,
      config: {
        enabled_providers: ["alibaba"], model: "alibaba/qwen-plus", permission: { "*": "allow" },
        provider: { alibaba: { options: { apiKey: "test-key", baseURL: `${provider.url.origin}/v1` } } },
      },
    })
    const directory = dir.path
    const client = createChipMateClient({
      baseUrl: "http://localhost", directory,
      fetch: ((request: Request) => server.handler(request, HttpApiApp.context)) as unknown as typeof fetch,
    })
    const parent = (await client.session.create({ directory, title: "四轮压缩的长会话" }, directoryOptions)).data
    const source = SessionID.make(parent.id)
    const count = 4_000
    const successful = new Set([1_000, 2_000, 3_000, 3_988])
    const failed = 3_996
    const messages = Array.from({ length: count }, () => MessageID.ascending())
    const model = { providerID: ProviderV2.ID.make("alibaba"), modelID: ModelV2.ID.make("qwen-plus") }
    const tokens = { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } }
    await database.runPromise(Database.Service.use(({ db }) =>
      db.transaction((tx) => Effect.gen(function* () {
        for (let start = 0; start < count; start += 100) {
          const chunk = messages.slice(start, start + 100)
          yield* tx.insert(MessageTable).values(chunk.map((id, offset): typeof MessageTable.$inferInsert => {
            const index = start + offset
            const time = index + 1
            const data = index % 2 === 0
              ? ({ role: "user", time: { created: time }, agent: "code", model } satisfies Omit<MessageV2.User, "id" | "sessionID">)
              : ({ role: "assistant", time: { created: time, completed: time }, parentID: messages[index - 1]!,
                  agent: "code", mode: "code", providerID: model.providerID, modelID: model.modelID,
                  summary: successful.has(index - 1) || index - 1 === failed ? true : undefined,
                  finish: index - 1 === failed ? undefined : "stop", tokens, cost: 0,
                  path: { cwd: directory, root: directory } } satisfies Omit<MessageV2.Assistant, "id" | "sessionID">)
            return { id, session_id: source, time_created: time, data }
          })).run()
          yield* tx.insert(PartTable).values(chunk.map((id, offset): typeof PartTable.$inferInsert => {
            const index = start + offset
            const data = successful.has(index) || index === failed
              ? ({ type: "compaction", auto: true, tail_start_id: messages[index - 4] } satisfies Omit<MessageV2.CompactionPart, "id" | "messageID" | "sessionID">)
              : { type: "text" as const, text: index === 3_989 ? "最近成功的摘要" :
                  index === 3_984 ? "摘要保留的首条消息" : index < 3_984 ? "已压缩的旧正文" : `当前内容 ${index}` }
            return { id: PartID.ascending(), session_id: source, message_id: id, time_created: index + 1, data }
          })).run()
        }
      })).pipe(Effect.orDie),
    ))
    const operationID = crypto.randomUUID()
    const open = async () => (await client.session.sideChat({
      directory, sessionID: parent.id, operationID,
    }, directoryOptions)).data
    const [side, duplicate] = await Promise.all([open(), open()])
    expect(side.id).toBe(duplicate.id)
    const id = SessionID.make(side.id)
    const counts = await database.runPromise(Database.Service.use(({ db }) => Effect.all([
      db.select({ id: MessageTable.id }).from(MessageTable).where(eq(MessageTable.session_id, id)).all(),
      db.select({ id: PartTable.id }).from(PartTable).where(eq(PartTable.session_id, id)).all(),
    ]).pipe(Effect.orDie)))
    expect(counts.map((set) => set.length)).toEqual([1, 1])
    await client.session.promptAsync({
      directory, sessionID: id, agent: "code", parts: [{ type: "text", text: question }],
    }, directoryOptions)
    const raw = await prompt.promise
    expect(raw).toContain("最近成功的摘要")
    expect(raw).toContain("摘要保留的首条消息")
    expect(raw).not.toContain("已压缩的旧正文")
    expect(raw.indexOf("最近成功的摘要")).toBeLessThan(raw.indexOf("摘要保留的首条消息"))
    await eventually(async () => {
      const own = await client.session.messages({ directory, sessionID: id, ownOnly: "true" }, directoryOptions)
      return own.data.find((item) => item.parts.some((part) => part.type === "text" && part.text === "已读取固定背景"))
    }, "侧聊自己的回复")
  } finally {
    await server.dispose()
    await database.dispose()
    provider.stop(true)
  }
}, 30_000)

test("中途打开侧聊可观察到真实命令输出，放行后记录非零退出", async () => {
  await using dir = await tmpdir({ git: true })
  const directory = dir.path
  const server = HttpRouter.toWebHandler(HttpApiApp.routes, { disableLogger: true })
  const client = createChipMateClient({ baseUrl: "http://localhost", directory,
    fetch: ((request: Request) => server.handler(request, HttpApiApp.context)) as unknown as typeof fetch })
  const gate = directory + "/release"
  let running: Promise<unknown> | undefined
  try {
    const parent = (await client.session.create({ directory }, directoryOptions)).data
    const command = process.platform === "win32"
      ? 'Write-Output ("x" * 3200); Write-Output "阶段甲"; while (!(Test-Path release)) { Start-Sleep -Milliseconds 100 }; exit 7'
      : 'printf "%03200d\\n" 0; echo 阶段甲; while [ ! -f release ]; do sleep 0.1; done; exit 7'
    running = client.session.shell({ directory, sessionID: parent.id, agent: "code", model: { providerID: "alibaba", modelID: "qwen-plus" }, command }, directoryOptions)
    const side = (await client.session.sideChat({ directory, sessionID: parent.id, operationID: crypto.randomUUID() }, directoryOptions)).data
    const read = async () => (await client.session.sideActivity({ directory, sessionID: side.id }, directoryOptions)).data
    await using other = await tmpdir({ git: true })
    const foreignClient = createChipMateClient({ baseUrl: "http://localhost", directory: other.path,
      fetch: ((request: Request) => server.handler(request, HttpApiApp.context)) as unknown as typeof fetch })
    const foreign = await foreignClient.session.sideActivity({ directory: other.path, sessionID: side.id })
    expect(foreign.response.status).toBe(400)
    const active = await eventually(async () => (await read()).items.find(item =>
      item.state === "命令运行中" && item.output.includes("阶段甲")), "进程退出前的首段输出")
    expect(active.command).toContain("release")
    expect((await client.session.sideActivity({ directory, sessionID: parent.id })).response.status).toBe(400)
    await Bun.write(gate, "继续")
    await running
    const terminal = (await read()).items.find(item => item.id === active.id)
    expect(terminal?.exit).toBe(7)
    expect(terminal?.state).toBe("失败")
    const credential = "虚构测试凭据"
    for (const sample of ["curl -u qa:", "cmdkey /pass:", "printenv DATABASE_PASSWORD "]) {
      await client.session.shell({ directory, sessionID: parent.id, agent: "code",
        model: { providerID: "alibaba", modelID: "qwen-plus" },
        command: `echo "${sample}${credential}"` }, directoryOptions)
      const snapshot = await read()
      expect(snapshot.items[0]?.command).toContain("已隐藏")
      expect(JSON.stringify(snapshot)).not.toContain(credential)
    }
  } finally {
    await Bun.write(gate, "结束")
    await running
    await server.dispose()
  }
}, 30_000)
