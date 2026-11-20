import { describe, expect, test } from "bun:test"
import { context, options, clean, parse } from "../../src/chipmate/prompt-prediction"
import { MessageID, SessionID, PartID } from "../../src/session/schema"
import type { MessageV2 } from "../../src/session/message-v2"
import type { Provider } from "../../src/provider/provider"

const sid = SessionID.make("ses_prediction")
let sequence = 1
function message(role: "user" | "assistant", text: string, parentID?: string, summary = false): MessageV2.WithParts {
  const id = MessageID.ascending()
  return {
    info: {
      id,
      role,
      sessionID: sid,
      time: { created: sequence++, ...(role === "assistant" ? { completed: sequence } : {}) },
      parentID,
      summary,
      finish: role === "assistant" ? "stop" : undefined,
    } as MessageV2.Info,
    parts: [{ id: PartID.ascending(), sessionID: sid, messageID: id, type: "text", text }],
  }
}

describe("提示词预测上下文", () => {
  test("完整保留长对话和六轮之前的约束，排除工具和思考", () => {
    const history: MessageV2.WithParts[] = []
    for (let i = 0; i < 12; i++) {
      const user = message("user", i === 0 ? "暂时不要发布。" + "历史需求".repeat(5000) : `第${i}轮问题`)
      history.push(user, message("assistant", `第${i}轮回答`, user.info.id))
    }
    const last = history.at(-1)!
    last.parts.push({ ...last.parts[0], type: "reasoning", text: "不应出现的思考" } as MessageV2.Part)
    const messages = context(history, last.info.id)!
    expect(messages.map((item) => item.role)).toEqual(Array.from({ length: 12 }, () => ["user", "assistant"]).flat())
    const result = JSON.stringify(messages)
    expect(result).toContain("暂时不要发布")
    expect(result).toContain("第11轮回答")
    expect(result.length).toBeGreaterThan(20000)
    expect(result).not.toContain("不应出现的思考")
  })
  test("旧来源以及已回退的来源不可使用", () => {
    const user = message("user", "解释问题")
    const answer = message("assistant", "已解释", user.info.id)
    const next = message("user", "继续分析")
    expect(context([user, answer, next], answer.info.id)).toBeNull()
    expect(context([user, answer], answer.info.id, answer.info.id)).toBeNull()
  })
  test("继承已有摘要边界且不重新加入原始历史", () => {
    const old = message("user", "摘要前已淘汰的内容")
    const summaryUser = message("user", "压缩")
    const summary = message("assistant", "既有摘要保留的重要约束", summaryUser.info.id, true)
    const user = message("user", "接着解释")
    const answer = message("assistant", "新的解释", user.info.id)
    const messages = context([old, summaryUser, summary, user, answer], answer.info.id)!
    expect(messages).toContainEqual({ role: "summary", content: "既有摘要保留的重要约束" })
    const result = JSON.stringify(messages)
    expect(result).toContain("既有摘要保留的重要约束")
    expect(result).not.toContain("摘要前已淘汰的内容")
  })
  test("清理外包装但不截断正文", () => {
    expect(clean("```text\n“请解释这一方案”\n```")).toBe("请解释这一方案")
    expect(clean("第一行\n第二行")).toBe("第一行\n第二行")
  })
  test("只提取结构化结果中的用户消息，保留消息本身的引号与多行", () => {
    expect(parse('{"suggestion":"请解释下一步。","explanation":"不能进入输入框的解释"}')).toBe("请解释下一步。")
    expect(parse('```json\n{"suggestion":"\\\"原话\\\"\\n请继续分析。"}\n```')).toBe('"原话"\n请继续分析。')
    expect(parse('{"suggestion":null}')).toBeNull()
    expect(() => parse("这是助手的解释，不能直接显示为用户草稿。")).toThrow()
    expect(() => parse('{"suggestion":{"text":"类型不符合契约"}}')).toThrow()
  })
  test("关闭思考优先于高推理默认值且不注入温度或输出上限", () => {
    const model = {
      providerID: "test",
      api: { npm: "@ai-sdk/openai-compatible", id: "test" },
      options: { thinking: { type: "enabled" }, reasoningEffort: "high", temperature: 0.7, max_tokens: 512 },
      variants: { high: { reasoningEffort: "high" }, none: { thinking: { type: "disabled" } } },
    } as unknown as Provider.Model
    const result = JSON.stringify(options(model))
    expect(result).toContain("disabled")
    expect(result).not.toContain("high")
    expect(result).not.toContain("temperature")
    expect(result).not.toContain("max_tokens")
    expect(model.options.thinking).toEqual({ type: "enabled" })
  })
})
