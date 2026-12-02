import { expect, test } from "bun:test"
import { createHistoryBudget, createHistorySurface, foldHistoryPart, foldHistoryParts, historySubmissionFits, historyBytes, historyWindow, orphanHistory, SESSION_BODY_BUDGET } from "../../webview-ui/src/context/history-budget"
import type { Message, Part } from "../../webview-ui/src/types/messages"

test("隐藏侧栏保留当前历史并继续应用额度，恢复时刷新当前会话", () => {
  const cached = new Set(["current", "other"])
  const selected: string[] = []
  const budgets: number[] = []
  const surface = createHistorySurface({
    current: () => "current",
    sessions: () => [...cached],
    release: (id) => cached.delete(id),
    select: (id) => selected.push(id),
    enforce: () => budgets.push(surface.budget()),
  })
  surface.handle({ type: "historyBudget", visible: false, bytes: 1024 })
  expect([...cached]).toEqual(["current"])
  expect(selected).toEqual([])

  surface.handle({ type: "historyBudget", visible: true, bytes: 2048 })
  surface.handle({ type: "historyBudget", visible: true, bytes: 4096 })
  expect(selected).toEqual(["current"])
  expect(budgets).toEqual([1024, 2048, 4096])
})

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

type History = { messages: Record<string, Message[]>; parts: Record<string, Part[]> }

function budgetFixture(state: History, quota = 8 * 1024 * 1024) {
  const reads: string[] = []
  const protectedIDs = new Set<string>()
  const input = {
    messages: () => state.messages,
    parts: (id: string) => { reads.push(id); return state.parts[id] ?? [] },
    protected: () => protectedIDs,
    budget: () => quota,
    orphans: () => state.parts,
    removeOrphans: (ids: string[]) => { for (const id of ids) delete state.parts[id] },
    trim: (scope: string, kept: Message[], removed: string[]) => {
      state.messages[scope] = kept
      for (const id of removed) delete state.parts[id]
    },
  }
  return { check: createHistoryBudget(input), reads, protectedIDs, resize: (bytes: number) => { quota = bytes } }
}

function row(scope: string, id: string): Message {
  return { id, role: "assistant", sessionID: scope, createdAt: new Date(0).toISOString() }
}

test("并发流式批次只重算已变化的消息，同一批重复更新只统计一次", async () => {
  const messages = Object.fromEntries(Array.from({ length: 8 }, (_, i) =>
    [String(i), Array.from({ length: 160 }, (_, j) => row(String(i), `m-${i}-${j}`))]))
  const state: History = { messages, parts: {} }
  const { check, reads } = budgetFixture(state)
  check()
  await Promise.resolve()
  reads.length = 0
  for (let i = 0; i < 4; i++) {
    state.parts["m-2-0"] = [{ type: "text", id: "p", text: "新内容".repeat(i + 1) }]
    check({ part: "m-2-0" })
    check({ part: "m-2-0" })
    await Promise.resolve()
  }
  expect(reads.length).toBe(4)
  expect(new Set(reads)).toEqual(new Set(["m-2-0"]))
})

test("删除一个会话里的消息后，同编号的另一份缓存继续按实际正文大小裁剪", async () => {
  const shared = "shared"
  const state: History = {
    messages: {
      preview: [row("preview", shared)],
      local: [row("local", "keep"), row("local", shared)],
    },
    parts: { [shared]: [{ type: "text", id: "p", text: "原文" }] },
  }
  const { check, reads, resize } = budgetFixture(state)
  check()
  await Promise.resolve()
  expect(reads.filter(id => id === shared)).toHaveLength(1)

  state.messages.preview = []
  check({ session: "preview", removed: shared })
  await Promise.resolve()
  expect(state.messages.local!.map(message => message.id)).toEqual(["keep", shared])

  state.parts[shared] = [{ type: "text", id: "p", text: "新增片段".repeat(3000) }]
  reads.length = 0
  resize(4000)
  check({ part: shared })
  await Promise.resolve()
  expect(state.messages.local!.map(message => message.id)).toEqual(["keep"])
  expect(state.parts[shared]).toBeUndefined()
  expect(reads).toEqual([shared])
})

test("增量计数和全量参考算法在分页、孤立片段转正、缩额、回收及原位修改时保留相同内容", async () => {
  const state: History = { messages: {}, parts: {} }
  let quota = 14000
  const fixture = budgetFixture(state, quota)
  const message = (scope: string, id: string, size: number) => {
    const msg = row(scope, id)
    const list = state.messages[scope] ??= []
    list.push(msg)
    state.parts[id] = [{ type: "text", id: "p-" + id, text: "甲".repeat(size) }]
    fixture.check({ session: scope, message: msg })
  }
  const compare = async (earlier?: string) => {
    const expected = structuredClone(state)
    const orphans = orphanHistory(expected.messages, expected.parts, Math.min(1024 * 1024, Math.floor(quota / 16)))
    for (const id of orphans.removed) delete expected.parts[id]
    const groups = Object.entries(expected.messages).filter(([, list]) => list.length)
    const share = Math.min(SESSION_BODY_BUDGET, Math.floor((quota - orphans.bytes) / Math.max(1, groups.length)))
    for (const [scope, list] of groups) {
      const kept = historyWindow(list, id => expected.parts[id] ?? [], share, scope === earlier, fixture.protectedIDs).messages
      for (const msg of list) if (!kept.includes(msg)) delete expected.parts[msg.id]
      expected.messages[scope] = kept
    }
    await Promise.resolve()
    expect(state).toEqual(expected)
  }
  for (let i = 0; i < 7; i++) message("a", "a-" + i, 240)
  message("b", "b-0", 400)
  await compare()
  for (let i = 0; i < 8; i++) {
    const id = "orphan-" + i
    state.parts[id] = [{ type: "text", id, text: "孤".repeat(100) }]
    fixture.check({ part: id })
  }
  await compare()
  const promoted = row("a", "orphan-7")
  state.messages.a!.push(promoted)
  fixture.check({ session: "a", message: promoted })
  fixture.protectedIDs.add("a-0")
  quota = 6800
  fixture.resize(quota)
  fixture.check()
  await compare()
  const last = state.messages.a!.at(-1)!
  const part = state.parts[last.id]![0]!
  if (part.type === "text") part.text = "追加".repeat(1700)
  fixture.check({ part: last.id })
  await compare()
  state.messages.a!.unshift(row("a", "old"))
  state.parts.old = [{ type: "text", id: "p-old", text: "更早".repeat(400) }]
  fixture.check({ session: "a", older: true })
  await compare("a")
  delete state.messages.b
  delete state.parts["b-0"]
  fixture.check({ session: "b" })
  quota = 0
  fixture.resize(quota)
  fixture.check()
  await compare()
})
