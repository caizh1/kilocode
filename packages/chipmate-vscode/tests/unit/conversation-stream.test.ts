import { expect, test } from "bun:test"
import { ConversationStreams } from "../../src/services/diagnostics/stream"
import type { ConversationTrace } from "../../src/shared/conversation-trace"

const sessionID = "ses_b"
const messageID = "msg_b"
const partID = "prt_b"
const part = (id: string, type: string, text = "", message = messageID) => ({
  type: "message.part.updated" as const,
  properties: { part: { id, messageID: message, sessionID, type, text } },
})
const delta = (partID: string, message = messageID) => ({
  type: "message.part.delta" as const,
  properties: { partID, sessionID, messageID: message, field: "text", delta: "测试正文" },
})
const message = (id: string, role: "user" | "assistant", completed?: number) => ({
  type: "message.updated" as const,
  properties: { sessionID, info: { id, role, parentID: "msg_user", time: { completed } } },
})

test("在最终快照之前识别真正的助手正文，并测量 221 毫秒增量停顿", () => {
  let time = 10
  const trace = new ConversationStreams(() => time)
  const rows: ConversationTrace[] = []
  const offer = (event: Parameters<ConversationStreams["observe"]>[0]) =>
    trace.observe(event, "visible", (row) => rows.push(row))

  offer(message("msg_user", "user"))
  offer(part("prt_user", "text", "用户输入", "msg_user"))
  offer(delta("prt_user", "msg_user"))
  offer(message(messageID, "assistant"))
  offer(part("prt_reasoning", "reasoning"))
  offer(delta("prt_reasoning"))
  offer(part(partID, "text"))
  expect(rows.filter((row) => row.stage === "stream-received")).toHaveLength(0)
  offer(delta(partID))
  expect(rows.filter((row) => row.stage === "stream-received")).toEqual([
    expect.objectContaining({ messageID, partID, parentID: "msg_user", streamEvidence: "delta" }),
  ])
  time += 221
  offer(delta(partID))
  time += 800
  offer(part(partID, "text", "完成快照"))
  offer(message(messageID, "assistant", 1031))
  expect(rows.at(-1)).toMatchObject({ stage: "stream-finished", messageID, count: 2, elapsed: 221 })
  offer(message(messageID, "assistant", 1031))
  expect(rows.filter((row) => row.stage === "stream-finished")).toHaveLength(1)
  expect(JSON.stringify(rows)).not.toMatch(/用户输入|测试正文|完成快照/)
})

test("先到的增量等待角色和内容块类型，重连后的单一快照没有可测间隔", () => {
  const trace = new ConversationStreams()
  const rows: ConversationTrace[] = []
  const write = (row: ConversationTrace) => rows.push(row)
  trace.observe(delta(partID), "background", write)
  trace.observe(message(messageID, "assistant"), "background", write)
  expect(rows.filter((row) => row.stage === "stream-received")).toHaveLength(0)
  trace.observe(part(partID, "text"), "background", write)
  expect(rows.at(-1)).toMatchObject({ stage: "stream-received", visibility: "background", streamEvidence: "delta" })
  trace.clear(write, "连接中断")
  expect(rows.at(-1)).toMatchObject({ stage: "stream-interrupted", count: 1, elapsed: undefined })
  trace.observe(message(messageID, "assistant"), "visible", write)
  trace.observe(part(partID, "text", "受控快照"), "visible", write)
  expect(rows.at(-1)).toMatchObject({ stage: "stream-received", streamEvidence: "snapshot" })
  trace.observe(message(messageID, "assistant", 5), "visible", write)
  expect(rows.at(-1)).toMatchObject({ stage: "stream-finished", count: 0, elapsed: undefined })
})

test("同一回复的最长停顿覆盖两个正文块之间的五秒", () => {
  let now = 0
  const stream = new ConversationStreams(() => now)
  const rows: ConversationTrace[] = []
  const offer = (event: Parameters<ConversationStreams["observe"]>[0]) =>
    stream.observe(event, "visible", (record) => rows.push(record))
  offer(message(messageID, "assistant"))
  for (const [id, start] of [["first", 0], ["second", 5620]] as const) {
    offer(part(id, "text"))
    now = start
    offer(delta(id))
    now += 20
    offer(delta(id))
  }
  offer(message(messageID, "assistant", now))
  expect(rows.at(-1)).toMatchObject({ stage: "stream-finished", elapsed: 5600, count: 4 })
})

test("交错的正文增量按消息到达顺序计时", () => {
  let now = 0
  const stream = new ConversationStreams(() => now)
  const rows: ConversationTrace[] = []
  const offer = (event: Parameters<ConversationStreams["observe"]>[0]) =>
    stream.observe(event, "visible", (record) => rows.push(record))
  offer(message(messageID, "assistant"))
  offer(part("first", "text"))
  offer(part("second", "text"))
  offer(delta("first"))
  now = 100
  offer(delta("second"))
  now = 200
  offer(delta("first"))
  offer(message(messageID, "assistant", now))
  expect(rows.at(-1)).toMatchObject({ elapsed: 100, count: 3 })
})
