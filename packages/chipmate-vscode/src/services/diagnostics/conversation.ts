import { anonymous } from "@opencode-ai/core/chipmate/diagnostics/redact"
import { realpath } from "node:fs/promises"
import { retention, snapshot, type DiagnosticRecord } from "@opencode-ai/core/chipmate/diagnostics/store"
import { conversationStages, type ConversationTrace, type WebviewTraceBatch } from "../../shared/conversation-trace"
import { conversationStore } from "./record"

const stages = new Set<string>(conversationStages)
const ident = (value: unknown) =>
  typeof value === "string" && /^[a-zA-Z0-9_:-]{1,100}$/.test(value) ? value : undefined
const amount = (value: unknown) =>
  typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.round(value) : undefined

type WebviewStamp = { runId: string; sequence: number; time: string; timeZone?: string }
function webviewMetadata(stamp: WebviewStamp | undefined, hash: (value: unknown) => string | undefined) {
  if (!stamp) return
  return {
    webviewRunId: hash(stamp.runId), sequence: stamp.sequence, recordedAt: stamp.time,
    timeZone: stamp.timeZone?.match(/^[A-Za-z0-9_+\-/]{1,80}$/) ? stamp.timeZone : undefined,
  }
}

export function conversationDiagnostic(
  event: ConversationTrace,
  directory?: string,
  source = "conversation.host",
  stamp?: WebviewStamp,
) {
  const store = conversationStore()
  if (!store || !stages.has(event.stage)) return
  const hash = (value: unknown) => {
    const id = ident(value)
    return id && anonymous(id, store.context.salt)
  }
  store.append(
    "对话诊断",
    {
      directory: directory || undefined,
      stage: event.stage,
      operationId: hash(event.operationId),
      sessionID: hash(event.sessionID),
      targetSessionID: hash(event.targetSessionID),
      messageID: hash(event.messageID),
      parentID: hash(event.parentID),
      resultMessageID: hash(event.resultMessageID),
      requestId: hash(event.requestId),
      partID: hash(event.partID),
      surfaceId: hash(event.surfaceId),
      draftKind: event.draftKind === "write" || event.draftKind === "barrier" ? event.draftKind : undefined,
      observesWrite: typeof event.observesWrite === "boolean" ? event.observesWrite : undefined,
      streamEvidence: event.streamEvidence === "delta" || event.streamEvidence === "snapshot" ? event.streamEvidence : undefined,
      visibility: ["visible", "hidden", "background", "unknown"].includes(event.visibility ?? "") ? event.visibility : undefined,
      trigger: ["button", "enter", "voice", "programmatic"].includes(event.trigger ?? "") ? event.trigger : undefined,
      clientSeq: amount(event.clientSeq),
      revision: amount(event.revision),
      elapsed: amount(event.elapsed),
      count: amount(event.count),
      attempt: amount(event.attempt),
      role: event.role === "user" || event.role === "assistant" ? event.role : undefined,
      result:
        source === "conversation.webview" &&
        !["超时", "只读", "可写", "拒绝", "已忽略过期回执", "界面已处理历史快照"].includes(event.result ?? "")
          ? undefined
          : event.result,
      ...webviewMetadata(stamp, hash),
    },
    "INFO",
    source,
  )
}

export function measureHostStall(operationId: string, sessionID: string) {
  let previous = performance.now()
  let longest = 0
  const tick = () => {
    const now = performance.now()
    longest = Math.max(longest, now - previous - 100)
    previous = now
  }
  const timer = setInterval(tick, 100)
  return () => {
    tick()
    clearInterval(timer)
    if (longest >= 50) conversationDiagnostic({ stage: "host-stall", operationId, sessionID, elapsed: longest })
  }
}

export function validateTraceBatch(input: unknown): WebviewTraceBatch | undefined {
  const batch = input as Partial<WebviewTraceBatch> | undefined
  if (
    batch?.type !== "diagnostics.conversation" ||
    !ident(batch.runId) ||
    !Array.isArray(batch.records) ||
    batch.records.length === 0 ||
    batch.records.length > 64
  )
    return
  let last = 0
  for (const record of batch.records) {
    if (
      !record ||
      !stages.has(record.stage) ||
      !Number.isSafeInteger(record.sequence) ||
      record.sequence <= last ||
      typeof record.time !== "string" ||
      record.time.length !== 24 ||
      !Number.isFinite(Date.parse(record.time))
    )
      return
    last = record.sequence
  }
  if (batch.lostThrough !== undefined && (!Number.isSafeInteger(batch.lostThrough) || batch.lostThrough < 1)) return
  return batch as WebviewTraceBatch
}

type Row = ConversationTrace & {
  source: string
  time: string
  observedAt: string
  runId: string
  storeSequence?: number
  sequence?: number
  recordedAt?: string
  webviewRunId?: string
  timeZone?: string
  dropped?: number
}

const names: Partial<Record<ConversationTrace["stage"], string>> = {
  "switch-click": "点击标签",
  "switch-save-skipped": "旧草稿已确认",
  "switch-skipped": "所选标签已是当前标签",
  "switch-save-failed": "旧草稿保存失败",
  "switch-request": "请求绑定",
  "binding-received": "宿主收到绑定",
  "binding-queue": "宿主绑定排队",
  "binding-delivery": "宿主投递绑定结果",
  "binding-cache-hit": "命中草稿缓存",
  "binding-loaded": "宿主读取草稿",
  "binding-failed": "绑定失败",
  "binding-applied": "界面完成绑定",
  "input-ready": "输入框可编辑",
  "first-input": "收到首次输入",
  "switch-superseded": "已被新切换替代",
  "send-click": "触发发送",
  "send-duplicates": "拦截重复操作",
  "draft-skipped": "此输入框无需共享草稿",
  "draft-request": "请求保存草稿",
  "draft-received": "宿主收到草稿请求",
  "draft-queue": "宿主草稿排队",
  "draft-write": "草稿落盘",
  "draft-linked-write": "关联到已有草稿落盘",
  "draft-ack": "宿主确认草稿",
  "draft-rejected": "宿主拒绝草稿",
  "draft-delivery": "宿主投递回执",
  "draft-consumed": "界面消费草稿回执",
  "draft-timeout": "草稿等待超时",
  "send-posted": "界面发出消息",
  "send-abandoned": "界面结束提交",
  "send-received": "宿主收到提交",
  "send-accepted": "宿主确认发送",
  "send-failed": "发送失败",
  "send-cli-start": "扩展提交给 CLI",
  "send-cli-retry": "扩展等待传输重试",
  "command-received": "CLI 接收命令",
  "command-replay": "CLI 收到同号命令重试",
  "command-result": "CLI 命令结果",
  "cli-received": "CLI 开始接收用户消息",
  "user-created": "创建用户消息",
  "assistant-linked": "关联助手回合",
  "child-linked": "关联子会话",
  "queue-enter": "CLI 收到并登记消息",
  "queue-start": "CLI 开始执行",
  "queue-finished": "CLI 执行结束",
  "provider-start": "模型请求开始",
  "provider-headers": "收到模型响应头",
  "provider-first-byte": "收到模型首字节",
  "provider-first-content": "收到首段模型内容",
  "provider-finished": "模型请求结束",
  "provider-failed": "模型请求失败",
  "stream-received": "扩展收到首段流式回复",
  "stream-rendered": "界面显示首段回复",
  "stream-visibility": "界面暂不可见",
  "stream-finished": "流式回复结束",
  "stream-interrupted": "流式观测中断",
  "cancel-request": "界面请求停止",
  "cancel-received": "宿主收到停止请求",
  "cli-cancel-received": "CLI 收到停止请求",
  "cli-cancel-result": "CLI 停止请求结果",
  "cancel-result": "停止请求结果",
  connection: "连接状态变化",
  "reconcile-start": "开始恢复会话",
  "reconcile-end": "完成恢复会话",
  "host-start": "扩展宿主启动",
  "webview-stall": "界面主线程停顿",
  "host-stall": "扩展宿主事件循环停顿",
  "host-event-loop": "同期宿主事件循环停顿",
  "resize-observer": "布局通知告警汇总",
  "trace-gap": "诊断序号存在缺口",
}

type Stage = ConversationTrace["stage"]
const stagesOf = (rows: Row[]) => new Set(rows.map((row) => row.stage))
const deliveryFailed = (row: Row) => /^(未投递|通道拒收|投递失败)/.test(row.result ?? "")
const isSwitchStage = (stage: Stage) =>
  stage.startsWith("switch") || stage.startsWith("binding") || stage === "input-ready"
const isCancelStage = (stage: Stage) => stage.startsWith("cancel") || stage.startsWith("cli-cancel")

function groupRows(rows: Row[], key: (row: Row) => string | undefined) {
  const groups = new Map<string, Row[]>()
  for (const row of rows) {
    const id = key(row)
    if (id === undefined) continue
    const group = groups.get(id) ?? []
    group.push(row)
    groups.set(id, group)
  }
  return groups
}

type Coverage = ReturnType<typeof coverage>

function coverage() {
  const missing = new Set<string>()
  const skipped = new Set<string>()
  const failedDelivery = new Set<string>()
  return {
    missing, skipped, failedDelivery,
    need(observed: Set<Stage>, stages: Stage[], context = "") {
      for (const stage of stages) if (!observed.has(stage)) missing.add(context + names[stage])
    },
  }
}

function checkSwitch(rows: Row[], seen: Set<Stage>, check: Coverage) {
  check.need(seen, ["switch-click"])
  if (seen.has("switch-skipped")) {
    check.skipped.add(names["switch-skipped"]!)
    return
  }
  if (seen.has("switch-superseded") || seen.has("switch-save-failed")) {
    check.skipped.add(seen.has("switch-superseded") ? "切换已被后续操作替代" : "保存失败后未发起切换")
    return
  }
  check.need(seen, ["switch-request", "binding-received", "binding-queue"])
  const applied = seen.has("binding-applied")
  if (applied || !seen.has("binding-failed")) {
    check.need(seen, ["binding-delivery", "binding-applied"])
    if (!seen.has("binding-loaded") && !seen.has("binding-cache-hit")) check.missing.add("宿主读取草稿或确认缓存")
    if (rows.some((row) => row.stage === "binding-applied" && row.result === "只读"))
      check.skipped.add("此标签为只读，输入框无需进入可写状态")
    else check.need(seen, ["input-ready"])
  } else if (rows.some((row) => row.stage === "binding-failed" && row.source === "conversation.webview")) {
    if (!seen.has("binding-delivery")) check.missing.add("绑定结果未观察到宿主投递")
    check.missing.add("绑定结果未观察到界面处理")
  }
  if (!applied && rows.some((row) => row.stage === "binding-delivery" && deliveryFailed(row)))
    check.failedDelivery.add("绑定结果")
  if (seen.has("switch-save-skipped")) check.skipped.add("旧草稿已确认，省去保存往返")
  if (seen.has("binding-cache-hit")) check.skipped.add("复用了版本匹配的草稿")
}

function checkPromptQueue(rows: Row[], seen: Set<Stage>, check: Coverage) {
  check.need(seen, ["user-created", "queue-enter"])
  if (rows.some((row) => row.stage === "queue-finished" && row.result === "排队时取消")) {
    check.skipped.add("排队时取消，无需启动模型请求")
    return
  }
  check.need(seen, ["queue-start"])
  if (seen.has("queue-start") && !seen.has("cli-cancel-result")) check.need(seen, ["provider-start"])
}

function checkSubmission(rows: Row[], seen: Set<Stage>, check: Coverage) {
  check.need(seen, ["send-click"])
  const cliReceived = ["cli-received", "command-received", "user-created"].some((stage) => seen.has(stage as Stage))
  const sent = cliReceived || ["send-posted", "send-received", "send-cli-start"].some((stage) => seen.has(stage as Stage))
  if (!sent) {
    check.need(seen, ["send-abandoned"])
    return
  }
  check.need(seen, ["send-posted", "send-received"])
  if (seen.has("draft-skipped")) check.skipped.add(names["draft-skipped"]!)
  else check.need(seen, ["draft-request"])
  if (!cliReceived && seen.has("send-failed") && !seen.has("send-cli-start")) {
    check.skipped.add("宿主拒绝后无需提交 CLI")
    return
  }
  check.need(seen, ["send-cli-start"])
  if (seen.has("command-received") || seen.has("command-replay") || seen.has("command-result")) {
    check.need(seen, ["command-received", "command-result"])
    if (seen.has("command-result") && !seen.has("cli-received"))
      check.skipped.add("命令在 CLI 内完成或结束，模型队列视命令分支执行")
  } else check.need(seen, ["cli-received"])
  if (seen.has("cli-received")) checkPromptQueue(rows, seen, check)
  if (!seen.has("send-failed") && (seen.has("user-created") || seen.has("command-result"))) check.need(seen, ["send-accepted"])
}

function checkDraft(draft: Row[], check: Coverage) {
  const { clientSeq, draftKind } = draft[0]!
  const kind = draftKind === "write" ? " 写入" : draftKind === "barrier" ? " 保存屏障" : ""
  const title = `草稿 ${clientSeq}${kind} `
  const observed = stagesOf(draft)
  check.need(observed, ["draft-request", "draft-received", "draft-queue", "draft-delivery", "draft-consumed"], title)
  if (observed.has("draft-request") && !observed.has("draft-received"))
    check.missing.add(title + "已发送，未观察到宿主接收")
  if (observed.has("draft-rejected")) check.skipped.add(title + "已拒绝")
  else {
    check.need(observed, ["draft-ack"], title)
    if (draftKind === "write") check.need(observed, ["draft-write"], title)
    if (draftKind === "barrier") {
      if (draft.some((row) => row.observesWrite)) check.need(observed, ["draft-linked-write"], title)
      else check.skipped.add(title + "只等待已提交的草稿")
    }
    if (!draftKind && !observed.has("draft-write")) check.missing.add(title + "旧记录缺少请求种类，无法核实落盘")
  }
  if (observed.has("draft-consumed")) return
  const delivery = draft.filter((row) => row.stage === "draft-delivery")
  if (delivery.some(deliveryFailed)) check.failedDelivery.add(title + "回执")
  else if (delivery.length) check.missing.add(title + "回执已发出，未观察到界面接收")
}

function checkModelRequest(request: Row[], rows: Row[], check: Coverage) {
  const { requestId, messageID } = request[0]!
  const title = `模型请求 ${requestId} `
  const observed = stagesOf(request)
  check.need(observed, ["provider-start"], title)
  const hasText = observed.has("provider-first-content") || request.some((row) => row.hasText === true)
  if (hasText) {
    check.need(observed, ["provider-first-content"], title)
    if (!messageID) check.missing.add(title + "助手消息关联")
  }
  if (!observed.has("provider-failed") || observed.has("provider-first-byte") || hasText)
    check.need(observed, ["provider-headers", "provider-first-byte"], title)
  if (!observed.has("provider-failed")) check.need(observed, ["provider-finished"], title)
  if (!hasText && observed.has("provider-finished")) {
    if (request.some((row) => row.hasText === false)) check.skipped.add(title + "未产生正文，无需正文回显")
    else if (!rows.some((row) => row.messageID === messageID && row.stage === "stream-received"))
      check.missing.add(title + "旧记录缺少正文产出状态")
  }
  return hasText ? messageID : undefined
}

function checkStream(id: string, root: Row, related: Row[], completed: boolean, check: Coverage) {
  const stream = related.filter((row) => row.messageID === id && row.stage.startsWith("stream-") && sameSurface(root, row))
  const observed = stagesOf(stream)
  const title = `助手消息 ${id} `
  check.need(observed, ["stream-received"], title)
  const delivery = stream.filter((row) => row.stage === "stream-received" || row.stage === "stream-visibility")
  const hidden = delivery.length > 0 && delivery.every((row) =>
    row.visibility === "background" || row.visibility === "hidden",
  )
  if (hidden && !observed.has("stream-rendered")) check.skipped.add(title + "标签当时不可见")
  else check.need(observed, ["stream-rendered"], title)
  if (completed && observed.has("stream-received") && !observed.has("stream-interrupted"))
    check.need(observed, ["stream-finished"], title)
}

function sameSurface(root: Row, row: Row) {
  return !root.surfaceId || !row.surfaceId || root.surfaceId === row.surfaceId
}

function checkStages(root: Row, rows: Row[], related: Row[]) {
  const seen = stagesOf(rows)
  const check = coverage()
  if (isSwitchStage(root.stage)) checkSwitch(rows, seen, check)
  else if (isCancelStage(root.stage))
    check.need(seen, ["cancel-request", "cancel-received", "cli-cancel-received", "cli-cancel-result", "cancel-result"])
  else checkSubmission(rows, seen, check)

  const drafts = groupRows(rows, (row) => row.stage.startsWith("draft-") && row.clientSeq !== undefined
    ? JSON.stringify([row.sessionID, row.surfaceId, row.clientSeq, row.draftKind]) : undefined)
  for (const draft of drafts.values()) checkDraft(draft, check)

  const requests = groupRows(related, (row) => row.requestId && row.stage.startsWith("provider-")
    ? JSON.stringify([row.requestId, row.attempt]) : undefined)
  const visible = new Set<string>()
  for (const request of requests.values()) {
    const id = checkModelRequest(request, related, check)
    if (id) visible.add(id)
  }
  for (const row of rows) {
    if ((row.stage === "stream-received" || row.stage === "stream-rendered") && row.messageID) visible.add(row.messageID)
    if (row.stage === "command-result" && row.hasText && row.resultMessageID) visible.add(row.resultMessageID)
  }
  for (const id of visible) {
    const assistant = related.find((row) => row.messageID === id && row.parentID)
    const completed = related.some((row) => (row.stage === "queue-finished" && row.messageID === assistant?.parentID) ||
      (row.stage === "command-result" && row.result === "completed" && row.resultMessageID === id))
    checkStream(id, root, related, completed, check)
  }
  return { ...check, requests }
}

function traceRows(records: DiagnosticRecord[]) {
  const seen = new Set<string>()
  const gaps = new Set<string>()
  const sequences = new Map<string, Set<number>>()
  const rows = records.flatMap((record): Row[] => {
    if (!record.source.startsWith("conversation.")) return []
    const data = record.data as Row | undefined
    if (!data || !stages.has(data.stage)) return []
    const add = (producer: string, sequence: number) => {
      const list = sequences.get(producer) ?? new Set<number>()
      list.add(sequence)
      sequences.set(producer, list)
    }
    if (record.sequence) add(record.runId, record.sequence)
    if (data.webviewRunId && data.sequence) {
      const key = `${data.webviewRunId}:${data.sequence}`
      if (seen.has(key)) return []
      seen.add(key)
      add(data.webviewRunId, data.sequence)
    }
    return [{
      ...data, source: record.source, time: data.recordedAt ?? record.time, observedAt: record.time,
      runId: record.runId, storeSequence: record.sequence, dropped: record.dropped,
    }]
  })
  for (const [producer, list] of sequences) {
    let prior: number | undefined
    for (const sequence of [...list].sort((a, b) => a - b)) {
      if (prior !== undefined && sequence > prior + 1) gaps.add(`${producer} ${prior + 1}–${sequence - 1}`)
      prior = sequence
    }
  }
  return { rows, gaps }
}

function relatedChildSessions(links: Row[], assistants: Set<string>) {
  const sessions = new Set<string>()
  let changed = true
  while (changed) {
    changed = false
    for (const row of links) {
      if (!row.targetSessionID || sessions.has(row.targetSessionID)) continue
      if ((!row.messageID || !assistants.has(row.messageID)) && (!row.sessionID || !sessions.has(row.sessionID))) continue
      sessions.add(row.targetSessionID)
      changed = true
    }
  }
  return sessions
}

const switchPhases: Stage[] = [
  "first-input", "input-ready", "binding-applied", "switch-skipped", "switch-superseded", "binding-failed", "binding-delivery",
  "binding-cache-hit", "binding-loaded", "binding-queue", "binding-received", "switch-request", "switch-save-failed",
]
const sendPhases: Stage[] = [
  "command-result", "queue-finished", "provider-finished", "provider-failed", "provider-first-content",
  "provider-first-byte", "provider-headers", "provider-start", "queue-start", "queue-enter", "user-created",
  "cli-received", "command-received", "send-failed", "send-accepted", "send-cli-start", "send-received", "send-posted",
  "draft-timeout", "draft-consumed", "draft-ack", "draft-write", "draft-queue", "draft-request", "send-abandoned",
]
const cancelPhases: Stage[] = ["cancel-result", "cli-cancel-result", "cli-cancel-received", "cancel-received", "cancel-request"]
const streamPhases: Stage[] = ["stream-finished", "stream-interrupted", "stream-rendered", "stream-received"]
const providerPhases: Stage[] = [
  "provider-failed", "provider-finished", "provider-first-content", "provider-first-byte", "provider-headers", "provider-start",
]
const lastPhase = (rows: Row[], phases: Stage[]) => {
  const seen = stagesOf(rows)
  return phases.find((stage) => seen.has(stage))
}

const onProducer = (row: Row) => row.webviewRunId ?? row.runId
const inOrder = (a: Row, b: Row) => {
  const first = a.webviewRunId ? a.sequence : a.storeSequence
  const second = b.webviewRunId ? b.sequence : b.storeSequence
  return first !== undefined && second !== undefined ? first - second : a.observedAt.localeCompare(b.observedAt)
}
const measurable = new Set<Stage>([
  "draft-queue", "draft-write", "draft-linked-write", "draft-timeout", "binding-loaded", "binding-queue",
  "webview-stall", "host-stall", "queue-start", "provider-headers", "provider-first-byte", "provider-first-content",
])
const interruptions = new Set<Stage>([
  "binding-failed", "switch-save-failed", "draft-timeout", "draft-rejected", "send-failed",
  "provider-failed", "stream-interrupted",
])
const surroundings = new Set<Stage>([
  "connection", "host-start", "host-event-loop", "resize-observer", "reconcile-start", "reconcile-end", "trace-gap",
])
const rootOrder: Stage[] = [
  "switch-click", "send-click", "cancel-request", "switch-request", "send-posted", "send-received",
  "cancel-received", "binding-received", "cli-cancel-received", "binding-applied", "input-ready",
]
const orphanOrder: Stage[] = ["send-cli-start", "command-received", "cli-received", "user-created"]
const commandStates: Record<string, string> = {
  running: "原命令仍在执行", completed: "已完成", failed: "执行失败", unknown: "命令结果未确认",
}
const triggers = { button: "按钮", enter: "Enter", voice: "语音转文字", programmatic: "界面代发" }

function evidenceLine(row: Row) {
  const result = row.stage.startsWith("command-") ? commandStates[row.result ?? ""] : row.result
  return [
    row.time, row.source,
    (names[row.stage] ?? row.stage) +
      (row.elapsed === undefined ? "" : ` ${row.elapsed} ms`) +
      (row.count === undefined ? "" : ` ×${row.count}`) +
      (row.clientSeq === undefined ? "" : ` 序号 ${row.clientSeq}`),
    row.streamEvidence === "snapshot" ? "只观察到完整快照" : undefined,
    row.trigger ? triggers[row.trigger] : undefined,
    row.attempt === undefined ? undefined : `第 ${row.attempt} 次`,
    result,
  ].filter(Boolean).join(" ｜ ")
}

type Operation = { id: string; root: Row; own: Row[] }

function findOperations(rows: Row[], byMessage: Map<string, Row[]>, links: Row[]) {
  const operations: Operation[] = []
  const known = new Set<string>()
  for (const [id, own] of groupRows(rows, (row) => row.operationId)) {
    const stage = lastPhase(own, rootOrder)
    const root = stage && own.find((row) => row.stage === stage)
    if (!root) continue
    operations.push({ id, root, own })
    if (stage.startsWith("send")) for (const row of own) if (row.messageID) known.add(row.messageID)
  }
  const childIds = new Set(links.map((row) => row.targetSessionID))
  for (const [id, own] of byMessage) {
    if (known.has(id)) continue
    const stage = lastPhase(own, orphanOrder)
    const root = stage && own.find((row) => row.stage === stage && !childIds.has(row.sessionID))
    if (root) operations.push({ id, root, own })
  }
  return operations.sort((a, b) => b.root.time.localeCompare(a.root.time)).slice(0, 100)
}

function operationEvents(
  operation: Operation,
  byMessage: Map<string, Row[]>,
  byParent: Map<string, Row[]>,
  bySession: Map<string, Row[]>,
  links: Row[],
) {
  const users = new Set(operation.own.flatMap((row) => row.messageID ? [row.messageID] : []))
  const related = new Set(operation.own)
  for (const id of users) for (const row of byMessage.get(id) ?? []) related.add(row)
  const assistants = new Set<string>()
  for (const row of related) if (row.resultMessageID) assistants.add(row.resultMessageID)
  for (const id of users) for (const row of byParent.get(id) ?? []) if (row.messageID) assistants.add(row.messageID)
  for (const id of assistants) for (const row of byMessage.get(id) ?? []) related.add(row)
  const main = [...related]
  const children = relatedChildSessions(links, assistants)
  for (const id of children) for (const row of bySession.get(id) ?? []) related.add(row)
  const linked = [...children].slice(0, 4).map((id) => {
    const phase = lastPhase(bySession.get(id) ?? [], sendPhases)
    return `子会话 ${id} ${phase ? names[phase] : "仅观察到关联"}`
  })
  const count = new Set(main.flatMap((row) => row.stage === "user-created" && row.role === "user" &&
    row.messageID && users.has(row.messageID) ? [row.messageID] : [])).size
  return { main, related, linked, count }
}

function operationTiming(main: Row[], root: Row) {
  const observations = main.filter((row) => measurable.has(row.stage) && row.elapsed !== undefined)
    .sort((a, b) => b.elapsed! - a.elapsed!)
  const inputReady = main.find((row) => row.stage === "input-ready")?.elapsed
  const pauses = main.filter((row) => (row.stage === "stream-finished" || row.stage === "stream-interrupted") &&
    sameSurface(root, row))
  const intervals = pauses.flatMap((row) => row.elapsed === undefined ? [] : [row.elapsed])
  const longest = observations.slice(0, 3).map((row) => `${names[row.stage]} ${row.elapsed} ms`).join("、")
  const lines = [`最长已测阶段 ${longest || "暂无样本"}`]
  if (inputReady !== undefined) lines.unshift(`从点击到可输入 ${inputReady} ms`)
  if (pauses.length) lines.push(`扩展观察的正文最长间隔 ${intervals.length ? Math.max(...intervals) + " ms" : "样本不足"}`)
  return { lines, slow: (observations[0]?.elapsed ?? 0) >= 1000 || (inputReady ?? 0) > 300 }
}

function operationEvidence(root: Row, related: Set<Row>, context: Row[], gaps: Set<string>) {
  const from = Date.parse(root.observedAt) - 10_000
  const to = Math.max(...[...related].map((row) => Date.parse(row.observedAt))) + 10_000
  for (const row of context) {
    if (row.sessionID && row.sessionID !== (root.targetSessionID ?? root.sessionID)) continue
    if (!sameSurface(root, row)) continue
    const time = Date.parse(row.observedAt)
    if (from <= time && time <= to) related.add(row)
  }
  const producers = groupRows([...related], onProducer)
  const evidence = [...producers.values()].flatMap((group) => {
    const sorted = group.sort(inOrder)
    return sorted.length <= 12 ? sorted : [...sorted.slice(0, 5), ...sorted.slice(-7)]
  }).slice(0, 36)
  const discontinuities = [...gaps].filter((gap) => producers.has(gap.split(" ", 1)[0]!)).slice(0, 8)
  const stall = Math.max(0, ...[...related].flatMap((row) => row.stage === "host-event-loop" ? [row.elapsed ?? 0] : []))
  return [
    ...(stall ? [`同期宿主事件循环最长停顿 ${stall} ms，操作归因需结合收发证据`] : []),
    ...discontinuities.map((gap) => `序号缺口 ${gap}（所选记录中未观察到，原因待核对）`),
    ...(evidence.length < related.size ? [`下列为证据节选，共观测 ${related.size} 条`] : []),
    ...evidence.map(evidenceLine),
  ]
}

function operationKind(root: Row) {
  if (isSwitchStage(root.stage)) return { label: "切换会话", phases: switchPhases }
  if (isCancelStage(root.stage)) return { label: "停止回复", phases: cancelPhases }
  return { label: root.operationId ? "发送消息" : "发送消息（仅部分链路）", phases: sendPhases }
}

function operationPhase(root: Row, main: Row[], phases: Stage[]) {
  if (phases !== sendPhases) return lastPhase(main, phases) ?? root.stage
  const providers = main.filter((row) => row.stage.startsWith("provider-"))
  const runs = groupRows(providers, onProducer)
  const providerRows = runs.size === 1 ? [...runs.values()][0]!.sort(inOrder) : []
  const latest = providerRows.findLast((row) => row.stage === "provider-start" && row.requestId) ?? providerRows.at(-1)
  const current = latest
    ? providerRows.filter((row) => row.requestId === latest.requestId && row.attempt === latest.attempt)
    : []
  return lastPhase([...main.filter((row) => !row.stage.startsWith("provider-")), ...current], phases) ?? root.stage
}

function requestEvidence(requests: Map<string, Row[]>) {
  const recent = [...requests.values()].slice(-3)
  return recent.map((rows) => {
    const request = rows[0]!
    const phase = lastPhase(rows, providerPhases)
    return `模型请求 ${request.requestId}${request.attempt ? `（第 ${request.attempt} 次）` : ""} ${phase ? names[phase] : "仅观察到元数据"}`
  })
}

function operationReport(operation: Operation, events: ReturnType<typeof operationEvents>) {
  const { root } = operation
  const { main, related, count, linked } = events
  const { missing, skipped, failedDelivery, requests } = checkStages(root, main, [...related])
  const timing = operationTiming(main, root)
  const ended = main.some((row) => interruptions.has(row.stage) ||
    (row.stage === "command-result" && row.result !== "completed"))
  const issue = ended || count > 1 || missing.size > 0 || failedDelivery.size > 0 || timing.slow
  const { label, phases } = operationKind(root)
  const last = operationPhase(root, main, phases)
  const stream = lastPhase(main.filter((row) => sameSurface(root, row)), streamPhases)
  const cancel = main.some((row) => row.stage === "cancel-request" ||
    (row.stage === "cancel-received" && row.result === "Webview"))
  const timeZone = root.timeZone
  const session = main.find((row) => row.stage === "cli-received" || row.stage === "command-received")?.sessionID
  const lines = [
    `## ${label} ${operation.id}`,
    `操作时间 ${root.time}${timeZone ? `（界面时区 ${timeZone}）` : "（UTC）"}`,
    `会话 ${session ?? root.sessionID ?? "未知"}${root.targetSessionID ? " → " + root.targetSessionID : ""}`,
    `最后观测到的操作阶段 ${names[last] ?? last}`,
  ]
  if (stream) lines.push(`回显最后确认阶段 ${names[stream]}`)
  lines.push(...linked, `已观察到的后端用户消息数 ${count}`)
  if (requests.size) lines.push(`已关联模型请求 ${requests.size} 次`, ...requestEvidence(requests))
  lines.push(...timing.lines, `取消来源 ${cancel ? "Webview" : "未确认"}`)
  if (failedDelivery.size) lines.push(`明确未送达 ${[...failedDelivery].join("、")}`)
  lines.push(`缺少证据 ${missing.size ? [...missing].join("、") : "当前分支的预期阶段均已观察到"}`)
  if (skipped.size) lines.push(`分支说明 ${[...skipped].join("、")}`)
  return { time: root.time, label, timeZone, issue, lines }
}

export function conversationReports(records: DiagnosticRecord[], notes: string[] = []) {
  const { rows, gaps } = traceRows(records)
  const byMessage = groupRows(rows, (row) => row.messageID)
  const byParent = groupRows(rows, (row) => row.parentID)
  const bySession = groupRows(rows, (row) => row.sessionID)
  const links = rows.filter((row) => row.stage === "child-linked")
  const context = rows.filter((row) => surroundings.has(row.stage))
  return findOperations(rows, byMessage, links).map((operation) => {
    const events = operationEvents(operation, byMessage, byParent, bySession, links)
    const { lines, ...report } = operationReport(operation, events)
    return {
      ...report,
      text: [...lines, ...notes, ...operationEvidence(operation.root, events.related, context, gaps)].join("\n"),
    }
  })
}

export async function readConversation(directory: string, from: number, to: number, signal: AbortSignal) {
  const store = conversationStore()
  if (!store) return { records: [], notes: ["对话诊断尚未初始化"] }
  const status = await store.flush()
  const workspace = directory ? anonymous(directory, store.context.salt) : store.workspaceId
  const workspaces = new Set([workspace, store.workspaceId])
  if (directory) {
    const resolved = await realpath(directory).catch(() => directory)
    workspaces.add(anonymous(resolved, store.context.salt))
  }
  const captured = await snapshot(store.context.root, workspaces, from, to, signal)
  const rotation = await retention(store.context.root).catch(() => undefined)
  const first = captured.records[0]?.time
  const last = captured.records.at(-1)?.time
  return {
    ...captured,
    notes: [
      `实际覆盖 ${first ?? "无"} 至 ${last ?? "无"}（UTC）；区间以外的记录未采集`,
      ...(status.dropped ? [`当前宿主写入丢弃 ${status.dropped} 条`] : []),
      ...(captured.records.some((row) => row.dropped) ? ["部分写入者报告过丢弃记录，具体归属待核对"] : []),
      ...(captured.malformed ? [`有 ${captured.malformed} 条记录或文件无法读取`] : []),
      ...(rotation && rotation.lastPrunedAt >= from
        ? [`已轮转 ${rotation.files} 个日志文件，最近一次 ${new Date(rotation.lastPrunedAt).toISOString()}`]
        : []),
    ],
  }
}
