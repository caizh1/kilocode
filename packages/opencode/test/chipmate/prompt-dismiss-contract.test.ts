import { expect, test } from "bun:test"
import { Effect } from "effect"
import { markTurn, releaseTurn } from "../../src/chipmate/scheduler/execution"
import { ChipMateSessionPromptQueue as Queue } from "../../src/chipmate/session/prompt-queue"
import { Suggestion } from "../../src/chipmate/suggestion"
import { MessageID, SessionID } from "../../src/session/schema"
import { provideTestInstance, tmpdir } from "../fixture/fixture"

function offer(sessionID: SessionID, blocking?: boolean, signal?: AbortSignal) {
  return Suggestion.show({
    sessionID, blocking, signal, text: "审查改动", actions: [{ label: "审查", prompt: "/review uncommitted" }],
  }).then((action) => action.label, (error: unknown) => {
    if (error instanceof Suggestion.DismissedError) return "已跳过"
    throw error
  })
}

test("新消息只跳过本会话的可选建议，过期的点击不能启动审查", async () => {
  await using tmp = await tmpdir({ git: true })
  const current = SessionID.descending()
  const other = SessionID.descending()
  const pending = await provideTestInstance({ directory: tmp.path, fn: async () => {
    return { optional: offer(current, false), required: offer(current, true), legacy: offer(current), other: offer(other, false) }
  } })
  try {
    const requests = await Suggestion.list()
    const optional = requests.find((item) => item.sessionID === current && item.blocking === false)!
    await Effect.runPromise(Queue.enqueue(current, MessageID.ascending(), Effect.void, Effect.void))
    expect(await pending.optional).toBe("已跳过")
    expect(await Suggestion.accept({ requestID: optional.id, index: 0 })).toBe(false)
    const rest = (await Suggestion.list()).filter((item) => item.sessionID === current || item.sessionID === other)
    expect(rest).toHaveLength(3)
    for (const item of rest) expect(await Suggestion.accept({ requestID: item.id, index: 0 })).toBe(true)
    expect(await Promise.all([pending.required, pending.legacy, pending.other])).toEqual(["审查", "审查", "审查"])
  } finally {
    await Suggestion.dismissAll(current)
    await Suggestion.dismissAll(other)
  }
})

test("后台调度不代表用户跳过建议，撤回排队消息后也不再跳过迟到的建议", async () => {
  await using tmp = await tmpdir({ git: true })
  const sid = SessionID.descending()
  const active = Promise.withResolvers<void>()
  const reserved = Promise.withResolvers<void>()
  const finish = Promise.withResolvers<void>()
  const scheduled = MessageID.ascending()
  const human = MessageID.ascending()
  const tasks: Promise<unknown>[] = []
  try {
    const first = Effect.sync(() => active.resolve()).pipe(Effect.andThen(Effect.promise(() => finish.promise)))
    tasks.push(Effect.runPromise(Queue.enqueue(sid, MessageID.ascending(), first, Effect.void)))
    await active.promise
    const offered = await provideTestInstance({ directory: tmp.path, fn: async () => ({ answer: offer(sid, false) }) })
    markTurn(sid, scheduled)
    tasks.push(Effect.runPromise(Queue.enqueue(sid, scheduled, Effect.void, Effect.void, Effect.sync(() => reserved.resolve()))))
    await reserved.promise
    expect(Queue.hasWaitingInput(sid)).toBe(false)
    expect((await Suggestion.list()).some((item) => item.sessionID === sid)).toBe(true)

    const waiting = Promise.withResolvers<void>()
    tasks.push(Effect.runPromise(Queue.enqueue(sid, human, Effect.void, Effect.void, Effect.sync(() => waiting.resolve()))))
    await waiting.promise
    expect(await offered.answer).toBe("已跳过")
    expect(Queue.hasWaitingInput(sid)).toBe(true)
    expect(await Effect.runPromise(Queue.drop(sid, human))).toBe(true)
    expect(Queue.hasWaitingInput(sid)).toBe(false)
  } finally {
    finish.resolve()
    await Promise.all(tasks)
    releaseTurn(sid)
    await Suggestion.dismissAll(sid)
  }
})

test("中断已显示或尚未显示的建议，只关闭该请求", async () => {
  await using tmp = await tmpdir({ git: true })
  const sid = SessionID.descending()
  await provideTestInstance({ directory: tmp.path, fn: async () => {
    const controller = new AbortController()
    const first = offer(sid, false, controller.signal)
    const second = offer(sid, false)
    try {
      controller.abort()
      expect(await first).toBe("已跳过")
      expect(await offer(sid, false, controller.signal)).toBe("已跳过")
      const requests = (await Suggestion.list()).filter((item) => item.sessionID === sid)
      expect(requests).toHaveLength(1)
      expect(await Suggestion.accept({ requestID: requests[0]!.id, index: 0 })).toBe(true)
      expect(await second).toBe("审查")
    } finally {
      await Suggestion.dismissAll(sid)
    }
  } })
})
