import { expect, test } from "bun:test"
import type { ReasoningPart } from "@chipmate/sdk/v2/client"
import { LiveText } from "../../src/services/cli-backend/live-text"

const part: ReasoningPart = {
  id: "p",
  messageID: "reply",
  sessionID: "chat",
  type: "reasoning",
  text: "",
  time: { start: 1 },
}

function start(stream: LiveText, entry = part) {
  stream.observe({
    type: "sync",
    name: "message.part.updated.1",
    id: "event",
    seq: 1,
    aggregateID: entry.sessionID,
    data: { sessionID: entry.sessionID, part: entry, time: 1 },
  })
}
function delta(stream: LiveText, text: string, sessionID = part.sessionID) {
  stream.observe({
    type: "message.part.delta",
    properties: { sessionID, messageID: part.messageID, partID: part.id, field: "text", delta: text },
  })
}

test("切换窗口时从连接恢复完整推理，迟到的空消息头和其他会话不会污染前缀", () => {
  const stream = new LiveText()
  start(stream)
  for (let i = 1; i <= 70; i++) delta(stream, String(i) + " ")
  start(stream)
  delta(stream, "其他会话", "other")
  const text = Array.from({ length: 70 }, (_, i) => String(i + 1) + " ").join("")
  expect(stream.restore(part)).toMatchObject({ text })
  expect(stream.restore({ ...part, text: "服务端纠正" })).toMatchObject({ text: "服务端纠正" })
  delta(stream, "最后一段")
  expect(stream.restore(part)).toMatchObject({ text: text + "最后一段" })
  start(stream, { ...part, text: "终态", time: { start: 1, end: 2 } })
  expect(stream.restore(part)).toBe(part)
})

test("单段超出显示上限后使用既有分页入口，结束或断线后清理临时前缀", () => {
  const stream = new LiveText()
  start(stream)
  delta(stream, "长".repeat(33_000))
  expect(stream.restore(part)).toMatchObject({ id: part.id, metadata: { chipmateBody: { type: "reasoning" } } })
  stream.observe({ type: "session.status", properties: { sessionID: part.sessionID, status: { type: "idle" } } })
  expect(stream.restore(part)).toBe(part)
  start(stream)
  delta(stream, "未完成")
  stream.clear()
  expect(stream.restore(part)).toBe(part)
})
