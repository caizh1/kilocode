import { describe, expect, it } from "bun:test"
import { createLiveHistory } from "../../webview-ui/src/context/live-history"
import type { Message, Part } from "../../webview-ui/src/types/messages"

describe("推理中的历史窗口", () => {
  const user: Message = { id: "u", sessionID: "session", role: "user", createdAt: "" }
  const assistant: Message = { ...user, id: "a", role: "assistant", parentID: user.id }
  const reasoning: Part = {
    id: "p",
    sessionID: "session",
    messageID: "a",
    type: "reasoning",
    text: "第一段第二段",
    time: { start: 1 },
  }

  it("加载旧窗口时保留当前问答，空快照和较短的快照均能还原推理前缀", () => {
    const live = createLiveHistory(
      () => ({ queued: ["q"], active: "u" }),
      () => undefined,
    )
    live.remember(assistant)
    expect([...live.protected("session")].sort()).toEqual(["a", "q", "u"])
    expect(live.include("session", [], [user, assistant])).toEqual([user, assistant])
    expect(live.include("session", [user], [user, assistant])).toEqual([user, assistant])
    expect(live.parts(assistant, () => [reasoning])).toEqual([reasoning])
    expect(live.parts({ ...assistant, parts: [{ ...reasoning, text: "第一段" }] }, () => [reasoning])).toEqual([
      reasoning,
    ])
    const finished = { ...reasoning, text: "已完成", time: { start: 1, end: 2 } }
    expect(live.parts({ ...assistant, parts: [finished] }, () => [reasoning])).toEqual([finished])
    live.forget("session")
    expect(live.parts(assistant, () => [reasoning])).toBeUndefined()
  })

  it("打开已有会话时只恢复对应会话正在生成的普通回复", () => {
    const live = createLiveHistory(
      () => undefined,
      () => undefined,
    )
    const complete = { ...assistant, id: "completed", time: { created: 1, completed: 2 } }
    live.recover("session", [assistant], false)
    expect(live.protected("session").size).toBe(0)
    live.recover("session", [assistant, complete, { ...assistant, id: "summary", summary: true }], true)
    expect([...live.protected("session")].sort()).toEqual(["a", "u"])
    expect(live.protected("other").size).toBe(0)
  })
})
