import path from "node:path"
import { afterAll, expect, spyOn, test } from "bun:test"
import { Effect } from "effect"
import * as TurnRecovery from "../../src/chipmate/session/turn-recovery"
import { Server } from "../../src/server/server"
import { ChipMateSessionPromptQueue } from "../../src/chipmate/session/prompt-queue"
import { MessageID, SessionID } from "../../src/session/schema"
import { disposeTestRuntime, tmpdir } from "../fixture/fixture"

afterAll(disposeTestRuntime)

test("手动精简已显示完成但执行器仍收尾时，新输入必须排队并单独执行", async () => {
  const release = Promise.withResolvers<void>()
  const calls: string[] = []
  const provider = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
    const data = await request.json() as { messages: { role: string; content: unknown }[] }
    const user = JSON.stringify(data.messages.findLast((message) => message.role === "user")?.content)
    const followup = user.includes("收尾期间的新任务")
    calls.push(followup ? "新任务" : "精简")
    return response({ content: followup ? "新任务已独立完成" : "原任务摘要，保留约束。" }, "stop")
  } })
  await using directory = await tmpdir({ git: true, init: async (dir) => {
    await Bun.write(path.join(dir, "chipmate.json"), JSON.stringify({
      enabled_providers: ["alibaba"], provider: { alibaba: { options: { apiKey: "test-key", baseURL: `${provider.url.origin}/v1` } } },
      agent: { code: { model: "alibaba/qwen-plus" } }, permission: "allow",
    }))
  } })
  async function api(url: string, body?: unknown) {
    const result = await Server.Default().app.request(url, { method: body === undefined ? "GET" : "POST",
      headers: { "x-chipmate-directory": directory.path, "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    if (!result.ok) throw new Error(`接口失败：${result.status}`)
    const text = await result.text()
    return text ? JSON.parse(text) : undefined
  }
  const session = await api("/session", { title: "手动精简收尾时序回归" })
  const id = SessionID.make(session.id)
  const model = { providerID: "alibaba", modelID: "qwen-plus" }
  await api(`/session/${id}/message`, { agent: "code", model, noReply: true, parts: [{ type: "text", text: "需要精简的既有任务" }] })
  const original = TurnRecovery.finish
  let held = false
  const finish = spyOn(TurnRecovery, "finish").mockImplementation((input) => original(input).pipe(Effect.andThen(Effect.promise(async () => {
    if (input.sessionID !== id || held) return
    held = true
    await release.promise
  }))))
  const compact = api(`/session/${id}/summarize`, model)
  try {
    await wait(() => held)
    const target = MessageID.ascending()
    await api(`/session/${id}/prompt_async`, { messageID: target, agent: "code", model, parts: [{ type: "text", text: "收尾期间的新任务" }] })
    await wait(async () => (await api(`/session/${id}/message?limit=10`)).some((item: { info: { id: string } }) => item.info.id === target))
    release.resolve()
    await compact
    await wait(() => calls.includes("新任务"))
    await wait(async () => !(await api("/session/status"))[id])
    const messages = await api(`/session/${id}/message?limit=10`) as { info: { role: string; parentID?: string; finish?: string }; parts: { type: string; text?: string }[] }[]
    expect(calls).toEqual(["精简", "新任务"])
    expect(messages.find((message) => message.info.parentID === target)).toMatchObject({ info: { role: "assistant", finish: "stop" }, parts: expect.arrayContaining([expect.objectContaining({ type: "text", text: "新任务已独立完成" })]) })
    expect(ChipMateSessionPromptQueue.snapshot(id)).toEqual([])
  } finally {
    release.resolve()
    await compact.catch(() => undefined)
    finish.mockRestore()
    await api(`/session/${id}/abort`, {})
    await provider.stop(true)
  }
}, 60_000)

async function wait(check: () => boolean | Promise<boolean>, timeout = 20_000) {
  const deadline = Date.now() + timeout
  while (Date.now() < deadline) {
    if (await check()) return
    await Bun.sleep(10)
  }
  throw new Error("等待排队验收状态超时")
}

function response(delta: Record<string, unknown>, finish: string, gate?: Promise<void>) {
  const frame = (choice: unknown) =>
    new TextEncoder().encode(
      `data: ${JSON.stringify({ id: "queue-probe", object: "chat.completion.chunk", choices: [choice] })}\n\n`,
    )
  return new Response(
    new ReadableStream<Uint8Array>({
      async start(controller) {
        controller.enqueue(frame({ delta: { role: "assistant", ...delta } }))
        if (gate) await gate
        controller.enqueue(frame({ delta: {}, finish_reason: finish }))
        controller.enqueue(new TextEncoder().encode("data: [DONE]\n\n"))
        controller.close()
      },
    }),
    { headers: { "Content-Type": "text/event-stream" } },
  )
}

test("主动聊天在工具执行后持续重试，其他会话和同一会话中的自动化请求按各自策略运行", async () => {
  const interactive = "执行一次写入并继续回答"
  const automated = "自动化请求保持有界重试"
  const isolated = "另一个会话立即回答"
  const stopped = "等待长限流时取消"
  const calls: Record<string, number[]> = {}
  let file = ""
  const provider = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const { messages } = await request.json() as { messages: { role: string; content: unknown }[] }
      const user = JSON.stringify(messages.findLast((item) => item.role === "user")?.content)
      const turn = [interactive, automated, isolated, stopped].find((text) => user.includes(text))!
      const times = calls[turn] ??= []
      times.push(Date.now())
      if (turn === isolated) return response({ content: "另一个会话已经完成" }, "stop")
      if (turn === interactive && times.length === 1) {
        return response({ tool_calls: [{ index: 0, id: "call_rate_limit_write", type: "function", function: {
          name: "write", arguments: JSON.stringify({ filePath: file, content: "只写入一次\n" }),
        } }] }, "tool_calls")
      }
      if (turn === interactive && times.length === 7) return response({ content: "限流后继续完成" }, "stop")
      if (turn === interactive && times.length === 4) {
        return new Response(
          `data: ${JSON.stringify({ error: { code: "rate_limit_exceeded", message: "模型请求限流" } })}\n\n`,
          { headers: { "content-type": "text/event-stream" } },
        )
      }
      return Response.json({ error: { message: "模型请求限流", code: "rate_limit_exceeded" } }, {
        status: 429,
        headers: turn === automated ? { "retry-after-ms": "1" } : turn === stopped ? { "retry-after": "90" } : {},
      })
    },
  })
  const model = { providerID: "alibaba", modelID: "qwen-plus" }
  await using directory = await tmpdir({ git: true, init: async (dir) => {
    file = path.join(dir, "rate-limit-result.txt")
    await Bun.write(path.join(dir, "chipmate.json"), JSON.stringify({
      enabled_providers: [model.providerID],
      provider: { alibaba: { options: { apiKey: "test-key", baseURL: `${provider.url.origin}/v1` } } },
      agent: { code: { model: "alibaba/qwen-plus" } },
      permission: "allow",
    }))
  } })
  async function api(url: string, body?: unknown) {
    const result = await Server.Default().app.request(url, {
      method: body === undefined ? "GET" : "POST",
      headers: { "x-chipmate-directory": directory.path, "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    if (!result.ok) throw new Error(`接口失败：${result.status}`)
    return result.status === 204 ? undefined : result.json()
  }
  const chat = await api("/session", { title: "主动聊天限流验收" })
  const other = await api("/session", { title: "并行会话限流隔离验收" })
  async function send(session: string, prompt: string, enabled: boolean) {
    const messageID = MessageID.ascending()
    await api(`/session/${session}/prompt_async`, { model, agent: "code", messageID, parts: [{
      type: "text", text: prompt, metadata: enabled ? { chipmateRetryModelRateLimit: true } : undefined,
    }] })
    return messageID
  }
  const status = async (session: string) => (await api("/session/status"))[session]
  const messages = (session: string) => api(`/session/${session}/message?limit=30`)
  try {
    // 消息 ID 由发送顺序决定；后台任务按同一会话中的下一个位置执行。
    const first = await send(chat.id, interactive, true)
    await wait(async () => (await status(chat.id))?.type === "retry")
    const firstWait = await status(chat.id)
    expect(firstWait.attempt).toBe(1)
    expect(firstWait.next - Date.now()).toBeGreaterThan(4000)
    const background = await send(chat.id, automated, false)
    await wait(() => ChipMateSessionPromptQueue.snapshot(chat.id).includes(background))
    const second = await send(other.id, isolated, false)
    await wait(async () => (await messages(other.id)).some((item: any) => item.info.parentID === second && item.info.finish === "stop"))
    expect(calls[automated]).toBeUndefined()
    await wait(async () => (await status(chat.id))?.attempt === 5, 30_000)
    await wait(() => calls[automated]?.length === 4)
    await wait(async () => !(await status(chat.id)) && !ChipMateSessionPromptQueue.active(chat.id))
    const history = await messages(chat.id)
    const answers = history.filter((item: any) => item.info.parentID === first)
    expect(history.filter((item: any) => item.info.role === "user")).toHaveLength(2)
    expect(JSON.stringify(history)).not.toContain("chipmateRetryModelRateLimit")
    expect(answers.flatMap((item: any) => item.parts).filter((part: any) => part.type === "tool" && part.tool === "write"))
      .toEqual([expect.objectContaining({ state: expect.objectContaining({ status: "completed" }) })])
    expect(await Bun.file(file).text()).toBe("只写入一次\n")
    expect(answers.flatMap((item: any) => item.parts).filter((part: any) => part.text === "限流后继续完成")).toHaveLength(1)
    expect(calls[interactive]).toHaveLength(7)
    for (let index = 2; index < 7; index++) expect(calls[interactive]![index]! - calls[interactive]![index - 1]!).toBeGreaterThanOrEqual(4900)
    expect(history.find((item: any) => item.info.role === "assistant" && item.info.parentID === background && item.info.error)?.info.error.data.statusCode).toBe(429)

    const cancel = await send(chat.id, stopped, true)
    await wait(async () => (await status(chat.id))?.type === "retry")
    expect((await status(chat.id)).next - Date.now()).toBeGreaterThan(89_000)
    await api(`/session/${chat.id}/abort`, {})
    await wait(async () => !(await status(chat.id)) && !ChipMateSessionPromptQueue.active(chat.id))
    expect((await messages(chat.id)).find((item: any) => item.info.parentID === cancel).info.error.name).toBe("MessageAbortedError")
    expect(calls[stopped]).toHaveLength(1)
  } finally {
    await api(`/session/${chat.id}/abort`, {})
    await api(`/session/${other.id}/abort`, {})
    await provider.stop(true)
  }
}, 65_000)

test("真实异步提示入口：前一个任务的所有工具轮次和最终答复结束后才执行队列", async () => {
  const release = Promise.withResolvers<void>()
  const finish = Promise.withResolvers<void>()
  const calls: string[] = []
  let filepath = ""
  let steps = 0
  const provider = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const body: { messages: { role: string; content: unknown }[] } = await request.json()
      const user = JSON.stringify(body.messages.findLast((message) => message.role === "user")?.content)
      const turn = user.includes("第三个任务")
        ? "第三个任务"
        : user.includes("第二个任务")
          ? "第二个任务"
          : "第一个任务"
      calls.push(turn)
      if (turn !== "第一个任务") return response({ content: `${turn}完成` }, "stop")
      steps++
      if (steps === 1) await release.promise
      if (steps <= 2)
        return response(
          {
            tool_calls: [
              {
                index: 0,
                id: `call_write_${steps}`,
                type: "function",
                function: {
                  name: "write",
                  arguments: JSON.stringify({ filePath: filepath, content: `第 ${steps} 步完成\n` }),
                },
              },
            ],
          },
          "tool_calls",
        )
      return response({ content: "第一个任务全部完成" }, "stop", finish.promise)
    },
  })
  await using directory = await tmpdir({
    git: true,
    init: async (dir) => {
      filepath = path.join(dir, "result.txt")
      await Bun.write(
        path.join(dir, "chipmate.json"),
        JSON.stringify({
          enabled_providers: ["alibaba"],
          provider: { alibaba: { options: { apiKey: "test-key", baseURL: `${provider.url.origin}/v1` } } },
          agent: { code: { model: "alibaba/qwen-plus" } },
          permission: "allow",
        }),
      )
    },
  })
  async function api(url: string, body?: unknown) {
    const result = await Server.Default().app.request(url, {
      method: body === undefined ? "GET" : "POST",
      headers: { "x-chipmate-directory": directory.path, "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    if (!result.ok) throw new Error(`接口失败：${result.status}`)
    const text = await result.text()
    return text ? JSON.parse(text) : undefined
  }
  const session = await api("/session", { title: "排队执行固定基准" })
  const id = SessionID.make(session.id)
  const ids = [MessageID.ascending(), MessageID.ascending(), MessageID.ascending()]
  try {
    async function send(index: number, text: string) {
      await api(`/session/${id}/prompt_async`, {
        messageID: ids[index],
        agent: "code",
        model: { providerID: "alibaba", modelID: "qwen-plus" },
        parts: [{ type: "text", text }],
      })
    }
    await send(0, "第一个任务：写入两次，再汇报结果")
    await wait(() => calls.length === 1)
    await send(1, "第二个任务：等前一个任务全部完成再执行")
    await wait(() => ChipMateSessionPromptQueue.snapshot(id).length === 1)
    await send(2, "第三个任务：等第二个任务完成再执行")
    await wait(() => ChipMateSessionPromptQueue.snapshot(id).length === 2)
    expect(calls).toEqual(["第一个任务"])
    release.resolve()
    await wait(() => steps === 3 || calls.includes("第二个任务"))
    expect(calls).toEqual(["第一个任务", "第一个任务", "第一个任务"])
    // 最终文本已经发出，但 SSE 还未结束，后两条必须继续留在队列中。
    await Bun.sleep(50)
    expect(ChipMateSessionPromptQueue.snapshot(id)).toEqual(ids.slice(1))
    finish.resolve()
    await wait(async () => calls.includes("第三个任务") && (await api("/session/status"))[id]?.type !== "busy")
    expect(calls).toEqual(["第一个任务", "第一个任务", "第一个任务", "第二个任务", "第三个任务"])
    expect(await Bun.file(filepath).text()).toBe("第 2 步完成\n")
    const messages = await api(`/session/${id}/message`)
    const first = messages.filter((message: { info: { parentID?: string } }) => message.info.parentID === ids[0])
    expect(first).toHaveLength(3)
    expect(first.at(-1).info.finish).toBe("stop")
    expect(
      first
        .at(-1)
        .parts.some(
          (part: { type: string; text?: string }) => part.type === "text" && part.text === "第一个任务全部完成",
        ),
    ).toBe(true)
  } finally {
    release.resolve()
    finish.resolve()
    await api(`/session/${id}/abort`, {})
    await provider.stop(true)
  }
}, 60_000)

test("上下文超限后精简并恢复原任务，后续两条消息按序执行且工具只执行一次", async () => {
  const release = Promise.withResolvers<void>()
  const entered = Promise.withResolvers<void>()
  const calls: string[] = []
  let first = true
  let summarized = false
  let wrote = false
  let filepath = ""
  const provider = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const body = (await request.json()) as { messages: { role: string; content: unknown }[] }
      const last = JSON.stringify(body.messages.findLast((message) => message.role === "user")?.content)
      if (first) {
        first = false
        calls.push("首次超限")
        entered.resolve()
        await release.promise
        return Response.json(
          {
            error: {
              type: "invalid_request_error",
              code: "context_length_exceeded",
              message:
                "This model's maximum context length is 262144 tokens. However, you requested 32000 output tokens and your prompt contains at least 230145 input tokens, for a total of at least 262145 tokens.",
            },
          },
          { status: 400 },
        )
      }
      if (last.includes("第二条继续") || last.includes("第三条继续")) {
        const label = last.includes("第二条继续") ? "第二条继续" : "第三条继续"
        calls.push(label)
        return response({ content: `${label}完成` }, "stop")
      }
      if (!summarized) {
        summarized = true
        calls.push("生成摘要")
        return response({ content: "保留原任务恢复标识，尚未写入文件，继续完成任务。" }, "stop")
      }
      calls.push(wrote ? "原任务完成" : "恢复工具")
      if (wrote) return response({ content: "原任务完成" }, "stop")
      wrote = true
      return response(
        {
          tool_calls: [
            {
              index: 0,
              id: "call_recovery",
              type: "function",
              function: {
                name: "write",
                arguments: JSON.stringify({ filePath: filepath, content: "仅执行一次\n" }),
              },
            },
          ],
        },
        "tool_calls",
      )
    },
  })
  await using directory = await tmpdir({
    git: true,
    init: async (dir) => {
      filepath = path.join(dir, "recovery.txt")
      await Bun.write(
        path.join(dir, "chipmate.json"),
        JSON.stringify({
          enabled_providers: ["alibaba"],
          provider: { alibaba: { options: { apiKey: "test-key", baseURL: `${provider.url.origin}/v1` } } },
          agent: { code: { model: "alibaba/qwen-plus" } },
          permission: "allow",
        }),
      )
    },
  })
  async function api(url: string, body?: unknown) {
    const result = await Server.Default().app.request(url, {
      method: body === undefined ? "GET" : "POST",
      headers: { "x-chipmate-directory": directory.path, "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    if (!result.ok) throw new Error(`接口失败：${result.status}`)
    const text = await result.text()
    return text ? JSON.parse(text) : undefined
  }
  const session = await api("/session", { title: "超限恢复固定基准" })
  const id = SessionID.make(session.id)
  const ids = [MessageID.ascending(), MessageID.ascending(), MessageID.ascending()]
  const send = (index: number, text: string) =>
    api(`/session/${id}/prompt_async`, {
      messageID: ids[index],
      agent: "code",
      model: { providerID: "alibaba", modelID: "qwen-plus" },
      parts: [{ type: "text", text }],
    })
  try {
    await send(0, "原任务恢复标识：写入文件后汇报完成")
    await entered.promise
    await send(1, "第二条继续")
    await send(2, "第三条继续")
    await wait(() => ChipMateSessionPromptQueue.snapshot(id).length === 2)
    // 已排队之后再连接 SSE，必须收到服务端当前快照，不能依赖浏览器推断。
    const replay = await Server.Default().app.request("/global/event", {
      headers: { "x-chipmate-directory": directory.path },
    })
    const reader = replay.body!.getReader()
    try {
      const event = await Promise.race([
        (async () => {
          let text = ""
          const decoder = new TextDecoder()
          while (true) {
            const chunk = await reader.read()
            if (chunk.done) throw new Error("队列快照之前连接已关闭")
            text += decoder.decode(chunk.value, { stream: true })
            for (const frame of text.split("\n\n")) {
              const line = frame.split("\n").find((line) => line.startsWith("data: "))
              if (!line) continue
              const item = JSON.parse(line.slice(6))
              if (item.payload?.type === "session.queue.changed" && item.payload.properties.sessionID === id)
                return item.payload.properties
            }
          }
        })(),
        Bun.sleep(3000).then(() => {
          throw new Error("SSE 未重放队列快照")
        }),
      ])
      expect(event).toMatchObject({ sessionID: id, active: ids[0], queued: ids.slice(1) })
      expect(event.revision).toBeNumber()
    } finally {
      await reader.cancel()
    }
    release.resolve()
    await wait(async () => calls.includes("第三条继续") && !(await api("/session/status"))[id]).catch(async (error) => {
      console.error(
        "超限恢复现场",
        JSON.stringify({
          calls,
          queue: ChipMateSessionPromptQueue.snapshot(id),
          status: await api("/session/status"),
          messages: await api(`/session/${id}/message`),
        }),
      )
      throw error
    })
    expect(calls).toEqual(["首次超限", "生成摘要", "恢复工具", "原任务完成", "第二条继续", "第三条继续"])
    expect(await Bun.file(filepath).text()).toBe("仅执行一次\n")
    expect(ChipMateSessionPromptQueue.snapshot(id)).toEqual([])
    const messages = (await api(`/session/${id}/message`)) as {
      info: { role: string; time: { completed?: number }; finish?: string }
      parts: { type: string; tool?: string }[]
    }[]
    expect(messages.filter((item) => item.info.role === "assistant" && !item.info.time.completed)).toEqual([])
    expect(
      messages.flatMap((item) => item.parts).filter((part) => part.type === "tool" && part.tool === "write"),
    ).toHaveLength(1)
  } finally {
    release.resolve()
    await api(`/session/${id}/abort`, {})
    await provider.stop(true)
  }
}, 60_000)
