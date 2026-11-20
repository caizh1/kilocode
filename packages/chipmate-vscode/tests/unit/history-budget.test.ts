import { expect, test } from "bun:test"
import { foldHistoryPart, foldHistoryParts, historySubmissionFits, historyBytes, historyWindow, orphanHistory, SESSION_BODY_BUDGET } from "../../webview-ui/src/context/history-budget"
import type { Message, Part } from "../../webview-ui/src/types/messages"

test("聊天正文按字节裁剪，旧页浏览保持向前推进", () => {
  const parts = new Map<string, Part[]>()
  const messages: Message[] = Array.from({ length: 1000 }, (_, i) => {
    const id = `msg_${String(i).padStart(4, "0")}`
    parts.set(id, [{ id: `part_${i}`, type: "text", text: "正文".repeat(5000) }])
    return { id, sessionID: "ses_test", role: "user", createdAt: new Date(i).toISOString() }
  })
  const recent = historyWindow(messages, (id) => parts.get(id)!, SESSION_BODY_BUDGET)
  expect(recent.bytes).toBeLessThanOrEqual(SESSION_BODY_BUDGET)
  expect(recent.messages.length).toBeLessThan(1000)
  expect(recent.messages.at(-1)?.id).toBe(messages.at(-1)?.id)
  const earlier = historyWindow(messages, (id) => parts.get(id)!, SESSION_BODY_BUDGET, true)
  expect(earlier.messages[0]?.id).toBe(messages[0]?.id)
  expect(earlier.bytes).toBeLessThanOrEqual(SESSION_BODY_BUDGET)
})

test("单消息大量片段折叠为磁盘分页入口，迟到流事件不能再次填满缓存", () => {
  const parts: Part[] = Array.from({ length: 1000 }, (_, index) => ({ id: `part_${index}`, sessionID: "ses_test", messageID: "msg_test", type: "text", text: "内容".repeat(1000) }))
  const folded = foldHistoryParts(parts)
  expect(historyBytes(folded)).toBeLessThan(2048)
  expect(folded).toHaveLength(1)
  expect(folded[0]).toMatchObject({ metadata: { chipmateBody: { type: "message" } } })
  expect(foldHistoryParts([...folded, parts[99]!])).toEqual(folded)
  expect(parts).toHaveLength(1000)
})

test("超大正文只在缓存中折叠，保留完整内容的关联标识", () => {
  const part: Part = { id: "part_test", sessionID: "ses_test", messageID: "msg_test", type: "text", text: "内容".repeat(1000000) }
  const folded = foldHistoryPart(part)
  expect(historyBytes(folded)).toBeLessThan(2048)
  expect(folded).toMatchObject({ id: part.id, sessionID: part.sessionID, messageID: part.messageID, metadata: { chipmateBody: { type: "text" } } })
  expect(part.text.length).toBe(2000000)
})

test("动态缩额时优先显示排队消息，但排队标识不能绕过正文预算", () => {
  const messages: Message[] = Array.from({ length: 12 }, (_, i) => ({ id: `msg_${i}`, sessionID: "ses_test", role: "user", createdAt: new Date(i).toISOString() }))
  const protectedIDs = new Set(messages.slice(-4).map((message) => message.id))
  const parts = (id: string): Part[] => [{ id, type: "text", text: "原始输入".repeat(1000) }]
  const result = historyWindow(messages, parts, 24000, false, protectedIDs)
  expect(result.bytes).toBeLessThanOrEqual(24000)
  expect(result.messages.at(-1)?.id).toBe("msg_11")
  expect(protectedIDs.size).toBe(4)
  expect(messages).toHaveLength(12)
  expect(historyWindow(messages, parts, 0, false, protectedIDs).messages).toEqual([])
})

test("未收到消息元数据的流片段也有总额度，保留最近到达的片段", () => {
  const parts = Object.fromEntries(Array.from({ length: 100 }, (_, i) => [`msg_${i}`, [{ id: `part_${i}`, type: "text" as const, text: "流式正文".repeat(1000) }]]))
  const result = orphanHistory({}, parts, 24000)
  expect(result.bytes).toBeLessThanOrEqual(24000)
  expect(result.removed.length).toBeGreaterThan(90)
  expect(result.removed).not.toContain("msg_99")
  expect(orphanHistory({}, parts, 0).removed).toHaveLength(100)
})

test("过大提交或排队积压拒绝新增缓存，保留现有输入不删除消息", () => {
  const text = "a".repeat(6 * 1024 * 1024)
  const message: Message = { id: "msg_pending", sessionID: "ses_test", role: "user", createdAt: new Date(0).toISOString() }
  const input = { payload: { text: "a".repeat(3 * 1024 * 1024) }, scope: "ses_test", messages: { ses_test: [message] }, parts: () => [{ id: "prt_pending", type: "text" as const, text }], protected: () => new Set([message.id]) }
  expect(historySubmissionFits(input)).toBe(false)
  expect(historySubmissionFits({ ...input, payload: { text: "少量输入" } })).toBe(true)
  expect(historySubmissionFits({ ...input, messages: {}, payload: { text: "a".repeat(8 * 1024 * 1024) } })).toBe(false)
  const messages = Object.fromEntries(Array.from({ length: 6 }, (_, i) => [`ses_${i}`, [message]]))
  expect(historySubmissionFits({ ...input, messages, payload: { text: "少量输入" } })).toBe(false)
  expect(input.messages.ses_test).toEqual([message])
  expect(input.parts()[0]!.text).toBe(text)
  // 正文被动态缩额移出显示缓存后，仍在途的原始提交继续占用准入额度。
  expect(historySubmissionFits({ ...input, messages: {}, pending: [{ scope: "ses_test", bytes: 15 * 1024 * 1024 }] })).toBe(false)
})
