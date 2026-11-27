import { describe, expect, test } from "bun:test"
import type { ChipMateClient } from "@chipmate/sdk/v2/client"
import { ChipMateProvider } from "../../src/ChipMateProvider"
import { PromptPredictions } from "../../src/chipmate-provider/prompt-prediction"
import { qaCases } from "../fixtures/prompt-prediction-cases"

const request = {
  type: "requestPromptPrediction" as const,
  requestId: "request-a",
  sessionID: "session-a",
  sourceMessageID: "answer-a",
  model: { providerID: "test", modelID: "test-model" },
}

describe("提示词预测宿主", () => {
  test("编辑器只允许已经绑定的侧聊获取自己的预测", () => {
    const side = "ses_side"
    const parent = "ses_parent"
    const metadata = { "chipmate.sideChat": { sourceSessionID: parent, boundaryID: "msg_boundary", boundaryTime: 1 } }
    const opts = {
      pendingSideChat: { parent },
      surface: { kind: "main-editor", id: "main:qa", coordinator: { keyForSurface: () => ({ kind: "session", id: side }) } },
    }
    const host = Object.assign(Object.create(ChipMateProvider.prototype), { opts })
    expect(host.canPredictPrompt(side)).toBe(false)
    host.currentSession = { id: side, metadata }
    expect(host.canPredictPrompt(side)).toBe(true)
    expect(host.canPredictPrompt(parent)).toBe(false)
    host.contextSessionID = parent
    expect(host.canPredictPrompt(side)).toBe(false)
    host.contextSessionID = side
    host.currentSession = { id: side }
    expect(host.canPredictPrompt(side)).toBe(false)
    host.opts = {}
    expect(host.canPredictPrompt(side)).toBe(false)
  })
  test("未获允许的入口不会发起模型请求", async () => {
    let calls = 0
    const client = {
      promptPrediction: {
        predict: async () => {
          calls++
          return { data: { text: "下一步" } }
        },
      },
    } as unknown as ChipMateClient
    const service = new PromptPredictions({
      allowed: () => false,
      client: () => client,
      directory: () => "/qa",
      post: () => {},
    })
    await service.handle(request)
    expect(calls).toBe(0)
  })
  test("取消传入 SDK 且迟到响应不回写", async () => {
    const entered = Promise.withResolvers<void>()
    const finish = Promise.withResolvers<void>()
    let signal: AbortSignal | undefined
    const messages: unknown[] = []
    const client = {
      promptPrediction: {
        predict: async (_input: unknown, options: { signal: AbortSignal }) => {
          signal = options.signal
          entered.resolve()
          await finish.promise
          return { data: { text: "已经过期" } }
        },
      },
    } as unknown as ChipMateClient
    const service = new PromptPredictions({
      allowed: () => true,
      client: () => client,
      directory: () => "/qa",
      post: (message) => messages.push(message),
    })
    const running = service.handle(request)
    await entered.promise
    await service.handle({ type: "cancelPromptPrediction", requestId: request.requestId })
    expect(signal?.aborted).toBe(true)
    finish.resolve()
    await running
    expect(messages).toEqual([])
  })
  test("固定基准覆盖六十例和真实长文本", () => {
    expect(qaCases).toHaveLength(60)
    for (const group of ["短对话", "中等对话", "长对话"])
      expect(qaCases.filter((item) => item.group === group)).toHaveLength(20)
    const long = qaCases.filter((item) => item.group === "长对话")
    expect(long.every((item) => item.history.length > 6)).toBe(true)
    expect(long.some((item) => item.history.some((turn) => turn.summary))).toBe(true)
    expect(long.every((item) => item.history.map((turn) => turn.answer).join("").length > 10000)).toBe(true)
  })
})
