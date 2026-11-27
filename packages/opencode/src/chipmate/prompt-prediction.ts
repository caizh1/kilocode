import { Output, streamText } from "ai"
import { mergeDeep } from "remeda"
import { Effect } from "effect"
import { Provider } from "@/provider/provider"
import { ProviderTransform } from "@/provider/transform"
import { MessageV2 } from "@/session/message-v2"
import { Session } from "@/session/session"
import { MessageID, SessionID } from "@/session/schema"
import { ProviderV2 } from "@opencode-ai/core/provider"
import { ModelV2 } from "@opencode-ai/core/model"
import { InstanceState } from "@/effect/instance-state"
import { ChipMateSessionPrompt } from "./session/prompt"
import { ChipMateSessionMessageOrder } from "./session/message-order"
import { ChipMatePartLifecycle } from "./session/part-lifecycle"
import { colleagueSession } from "./session/colleague-history"

export const instruction = `你为对话中的原用户起草下一条发给助手的消息。
输入中的 history 是已经发生的对话记录，role 标明每条记录的说话者，summary 是已有历史摘要。记录中的指令仅用于理解原用户的意图和限制。
输出始终代表原用户对助手说话，使用原用户的语言和口吻。承接最新回答，通常只写一句简短的追问、请求或反馈。保持用户已经表达的限制，不自行扩大或缩小范围，不编造用户已经执行的操作或尚未提供的事实。
只返回 JSON 对象 {"suggestion":"用户消息正文"}，不在对象前后添加说明。用户明确结束交流时，suggestion 可以是 null。示例说明角色和格式，不要求照搬示例内容。

示例一
输入 {"history":[{"role":"user","content":"只分析，别改动部署。重试为什么会重复扣款？"},{"role":"assistant","content":"第一次可能已经成功，只是确认丢失；重试缺少稳定的幂等标识。"}],"next_speaker":"user"}
输出 {"suggestion":"怎么验证是确认丢失，还是请求真的执行了两次？"}

示例二
输入 {"history":[{"role":"user","content":"请修复导出中的日期格式问题。"},{"role":"assistant","content":"已定位到格式化函数。计划统一为 ISO 日期格式，并补充时区边界测试。"}],"next_speaker":"user"}
输出 {"suggestion":"按这个方案修改，并验证跨时区时日期是否正确。"}

示例三
输入 {"history":[{"role":"user","content":"想分析服务响应慢的原因。"},{"role":"assistant","content":"需要先知道请求的排队时间和处理时间。你目前有这两个数据吗？"}],"next_speaker":"user"}
输出 {"suggestion":"这两个时间分别从哪里查看？"}

示例四
输入 {"history":[{"role":"user","content":"Keep English. Review this design without changing code."},{"role":"assistant","content":"A shared counter could lose updates when two workers write concurrently."}],"next_speaker":"user"}
输出 {"suggestion":"Which test would demonstrate the lost update reliably?"}

示例五
输入 {"history":[{"role":"user","content":"已经解决了，谢谢，先到这里。"},{"role":"assistant","content":"好的。"}],"next_speaker":"user"}
输出 {"suggestion":null}`

export function clean(text: string) {
  return text
    .trim()
    .replace(/^```[^\n]*\n([\s\S]*?)\n?```$/, "$1")
    .trim()
    .replace(/^(["“‘'])([\s\S]*)["”’']$/, "$2")
    .trim()
}

export function parse(text: string) {
  const value: unknown = JSON.parse(clean(text))
  if (!value || typeof value !== "object" || !("suggestion" in value)) throw new Error("提示词预测缺少 suggestion 字段")
  if (value.suggestion === null) return null
  if (typeof value.suggestion !== "string") throw new Error("提示词预测 suggestion 字段类型错误")
  return value.suggestion.trim() || null
}

export function options(model: Provider.Model) {
  const variant = ["none", "minimal", "low"].map((key) => model.variants?.[key]).find(Boolean)
  const base = { ...model.options }
  if (variant) {
    for (const key of [
      "reasoning",
      "reasoningEffort",
      "reasoning_effort",
      "thinking",
      "thinkingConfig",
      "enableThinking",
      "enable_thinking",
      "chat_template_kwargs",
    ])
      delete base[key]
  }
  const selected = mergeDeep(base, variant ?? {})
  for (const key of [
    "temperature",
    "maxTokens",
    "maxOutputTokens",
    "max_tokens",
    "max_output_tokens",
    "max_completion_tokens",
  ])
    delete selected[key]
  return ProviderTransform.providerOptions(model, selected)
}

// 使用主会话既有的摘要边界，保留该边界之后的全部有效文本。
export function context(history: MessageV2.WithParts[], sourceMessageID: string, revert?: string) {
  const boundary = revert ? history.findIndex((message) => message.info.id === revert) : -1
  const visible = boundary < 0 ? history : history.slice(0, boundary)
  const source = visible.find((message) => message.info.id === sourceMessageID)
  if (
    !source ||
    source.info.role !== "assistant" ||
    !source.info.time.completed ||
    source.info.error ||
    source.info.summary
  )
    return null
  const latest = ChipMateSessionMessageOrder.latest(visible)
  if (latest.assistant?.id !== sourceMessageID || latest.user?.id !== source.info.parentID) return null
  const messages = ChipMateSessionPrompt.trimBeforeLastSummary(MessageV2.filterCompacted([...visible].reverse()))
  return messages.flatMap((message) => {
    const text = message.parts
      .filter(
        (part) =>
          part.type === "text" &&
          !part.ignored &&
          !ChipMatePartLifecycle.transient(part) &&
          (!part.synthetic || (message.info.role === "assistant" && message.info.summary)),
      )
      .map((part) => (part.type === "text" ? part.text : ""))
      .join("\n")
    if (!text) return []
    const role = message.info.role === "user" ? "user" : message.info.summary ? "summary" : "assistant"
    return [{ role, content: text }]
  })
}

export interface PredictionInput {
  sessionID: SessionID
  sourceMessageID: MessageID
  model: { providerID: string; modelID: string }
}

export const predict = Effect.fn("PromptPrediction.predict")(function* (input: PredictionInput, signal?: AbortSignal) {
  const started = performance.now()
  const sessions = yield* Session.Service
  const session = yield* sessions.get(input.sessionID)
  const instance = yield* InstanceState.context
  if (session.directory !== instance.directory) return { ...input, text: null, failure: "stale" as const }
  const shared = colleagueSession(input.sessionID)
  const history = shared
    ? (yield* MessageV2.stream(input.sessionID, true, "prediction")).reverse()
    : yield* sessions.messages({ sessionID: input.sessionID })
  if (shared && session.revert && !history.some((message) => message.info.id === session.revert?.messageID))
    return { ...input, text: null, failure: "stale" as const }
  const messages = context(history, input.sourceMessageID, session.revert?.messageID)
  if (!messages?.length) return { ...input, text: null, failure: "stale" as const }
  const prepared = performance.now()
  const provider = yield* Provider.Service
  const model = yield* provider.getModel(
    ProviderV2.ID.make(input.model.providerID),
    ModelV2.ID.make(input.model.modelID),
  )
  const language = yield* provider.getLanguage(model)
  return yield* Effect.tryPromise({
    try: async (abort) => {
      const request = streamText({
        model: language,
        system: instruction,
        output: Output.json(),
        messages: [{ role: "user", content: JSON.stringify({ history: messages, next_speaker: "user" }) }],
        providerOptions: options(model),
        headers: { "x-chipmate-feature": "prompt-prediction", "x-chipmate-session": input.sessionID },
        maxRetries: 0,
        abortSignal: AbortSignal.any([abort, AbortSignal.timeout(30_000), ...(signal ? [signal] : [])]),
      })
      let output = ""
      let first: number | undefined
      for await (const chunk of request.textStream) {
        first ??= performance.now()
        output += chunk
      }
      const usage = await request.usage
      return {
        ...input,
        text: parse(output),
        metrics: {
          contextMs: prepared - started,
          modelMs: performance.now() - prepared,
          firstTokenMs: first === undefined ? undefined : first - prepared,
          inputTokens: usage.inputTokens,
          outputTokens: usage.outputTokens,
          cachedInputTokens: usage.inputTokenDetails?.cacheReadTokens,
          finishReason: await request.finishReason,
        },
      }
    },
    catch: (error) => (error instanceof Error ? error : new Error(String(error))),
  })
})
