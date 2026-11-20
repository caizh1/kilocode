import { Database } from "@opencode-ai/core/database/database"
import { MessageTable, PartTable } from "@opencode-ai/core/session/sql"
import { and, desc, eq, lt, or, sql } from "drizzle-orm"
import { Effect } from "effect"
import z from "zod"
import { MessageID, PartID, type SessionID } from "@/session/schema"
import type { Session } from "@/session/session"
import { readHistoryBody, recallText } from "./history-body"
import { RecallSearch } from "./recall-search"

const cursorSchema = z.object({
  sessionID: z.string(),
  messageID: z.string(),
  time: z.number().finite(),
  partID: z.string().optional(),
  revision: z.number().optional(),
  revert: z.string().optional(),
})
type Cursor = z.infer<typeof cursorSchema>

const role = sql<"user" | "assistant">`json_extract(${MessageTable.data}, '$.role')`
const parent = sql<MessageID | null>`json_extract(${MessageTable.data}, '$.parentID')`
const turn = sql<MessageID>`coalesce(${parent}, ${MessageTable.id})`
const kind = sql<string>`json_extract(${PartTable.data}, '$.type')`
const tool = sql<string | null>`json_extract(${PartTable.data}, '$.tool')`
const state = sql<string | null>`json_extract(${PartTable.data}, '$.state.status')`
const stale = "历史记录已变化，请从第一页重新读取。"

function decode(token: string | undefined, session: Session.Info) {
  if (!token) return undefined
  const data = cursorSchema.safeParse(decodeCursor(token))
  if (!data.success || data.data.sessionID !== session.id) throw new Error("游标不属于该会话。")
  if (data.data.revert !== revertKey(session)) throw new Error(stale)
  return data.data
}

function decodeCursor(token: string): unknown {
  try {
    return JSON.parse(Buffer.from(token, "base64url").toString("utf8"))
  } catch {
    throw new Error("游标无效，请从第一页重新读取。")
  }
}

function revertKey(session: Session.Info) {
  if (session.revert) return JSON.stringify([session.revert.messageID, session.revert.partID])
}

function encode(value: Cursor | undefined) {
  return value ? Buffer.from(JSON.stringify(value)).toString("base64url") : null
}

function visible(session: Session.Info, boundary?: MessageID) {
  const reverted = session.revert?.messageID
  return and(
    eq(MessageTable.session_id, session.id),
    boundary ? lt(turn, boundary) : undefined,
    reverted ? or(lt(MessageTable.id, reverted), session.revert?.partID ? eq(MessageTable.id, reverted) : undefined) : undefined,
  )
}

function partVisible(session: Session.Info) {
  const revert = session.revert
  if (!revert?.partID) return undefined
  return or(sql`${PartTable.message_id} != ${revert.messageID}`, lt(PartTable.id, revert.partID))
}

type Item = {
  messageID: MessageID
  turnID: MessageID
  role: "user" | "assistant"
  status: string | null
  partID?: PartID
  kind?: string
  tool?: string | null
  toolStatus?: string | null
  text?: string | null
  total?: number
  nextOffset?: number | null
  revision?: number
  outputOmitted?: boolean
}

type Budget = { maxBytes: number; maxLines: number }

function serialize(value: unknown) {
  return JSON.stringify(value).replace(/[<>&]/g, (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`)
}

function fits(value: string, budget: Budget) {
  return Buffer.byteLength(value) <= budget.maxBytes && value.split("\n").length <= budget.maxLines
}

export const readRecallPage = Effect.fn("ChipMate.readRecallPage")(function* (input: {
  session: Session.Info
  cursor?: string
  turnLimit: number
  includeOutputs: boolean
  maxOutputCharsPerItem: number
  budget: Budget
  boundary?: MessageID
  signal?: AbortSignal
}) {
  const { session, budget } = input
  input.signal?.throwIfAborted()
  const { db } = yield* Database.Service
  const cursor = decode(input.cursor, session)
  const scope = visible(session, input.boundary)
  if (cursor) {
    const anchor = yield* db.select({ time: MessageTable.time_created }).from(MessageTable)
      .where(and(scope, eq(MessageTable.id, MessageID.make(cursor.messageID)))).get().pipe(Effect.orDie)
    if (anchor?.time !== cursor.time) throw new Error(stale)
    if (cursor.partID) {
      const part = yield* db.select({ revision: PartTable.time_updated }).from(PartTable)
        .where(and(eq(PartTable.session_id, session.id), eq(PartTable.message_id, MessageID.make(cursor.messageID)),
          eq(PartTable.id, PartID.make(cursor.partID)), partVisible(session))).get().pipe(Effect.orDie)
      if (!part || part.revision !== cursor.revision) throw new Error(stale)
    }
  }

  const messageLimit = 40
  const messages = yield* db.select({
    id: MessageTable.id,
    time: MessageTable.time_created,
    role,
    turn,
    status: sql<string | null>`CASE WHEN json_extract(${MessageTable.data}, '$.error') IS NOT NULL THEN 'error'
      ELSE json_extract(${MessageTable.data}, '$.finish') END`,
  }).from(MessageTable).where(and(scope, cursor ? or(
    lt(MessageTable.time_created, cursor.time),
    and(eq(MessageTable.time_created, cursor.time), cursor.partID
      ? sql`${MessageTable.id} <= ${cursor.messageID}`
      : lt(MessageTable.id, MessageID.make(cursor.messageID))),
  ) : undefined)).orderBy(desc(MessageTable.time_created), desc(MessageTable.id)).limit(messageLimit + 1).all().pipe(Effect.orDie)

  const items: Item[] = []
  const turns = new Set<MessageID>()
  let last: Cursor | undefined
  const result = (more: boolean) => ({
    sessionID: session.id, items, nextCursor: more ? encode(last) : null,
    complete: !more, order: "newest-first", includeOutputs: input.includeOutputs,
  })
  const title = `# Session: ${RecallSearch.inert(session.title.replace(/\s+/g, " ").slice(0, 240))}`
  const output = (more: boolean) => budget.maxLines <= 1 ? serialize(result(more)) : `${title}\n${serialize(result(more))}`
  function add(item: Item, position: Cursor) {
    const previous = last
    last = position
    items.push(item)
    if (fits(output(true), budget)) return true
    items.pop()
    last = previous
    return false
  }
  const finish = (more: boolean) => {
    if (more && !last) throw new Error("读取预算不足，请缩小单条正文长度或增加工具输出预算。")
    return { output: output(more), nextCursor: result(more).nextCursor, complete: !more }
  }

  const chars = Math.min(input.maxOutputCharsPerItem, Math.max(1, Math.floor((budget.maxBytes - 1000) / 6)))
  for (const message of messages.slice(0, messageLimit)) {
    yield* Effect.yieldNow
    input.signal?.throwIfAborted()
    if (!turns.has(message.turn) && turns.size >= input.turnLimit) return finish(true)
    turns.add(message.turn)
    const following = cursor?.messageID === message.id && cursor.partID ? PartID.make(cursor.partID) : undefined
    const body = recallText
    const preview = input.includeOutputs ? body : sql<string | null>`CASE WHEN ${kind} = 'text' THEN ${body} END`
    const parts = yield* db.select({
      id: PartTable.id,
      revision: PartTable.time_updated,
      kind, tool, state,
      text: sql<string | null>`substr(${preview}, 1, ${chars})`,
      total: sql<number | null>`length(${body})`,
    }).from(PartTable).where(and(
      eq(PartTable.session_id, session.id), eq(PartTable.message_id, message.id), partVisible(session),
      following ? lt(PartTable.id, following) : undefined,
      or(sql`${body} IS NOT NULL`, eq(kind, "tool")),
    )).orderBy(desc(PartTable.id)).limit(33).all().pipe(Effect.orDie)
    const position = { sessionID: session.id, messageID: message.id, time: message.time, revert: revertKey(session) }
    const header = { messageID: message.id, turnID: message.turn, role: message.role, status: message.status }
    if (parts.length === 0 && !following && !add(header, position)) return finish(true)
    for (const [index, part] of parts.slice(0, 32).entries()) {
      const omitted = part.kind === "tool" && !input.includeOutputs
      const total = part.total ?? 0
      const hasMoreParts = index + 1 < parts.length
      const item = {
        ...header, partID: part.id, revision: part.revision, kind: part.kind,
        tool: part.tool, toolStatus: part.state, text: part.text, total,
        outputOmitted: omitted, nextOffset: omitted ? null : total > chars ? chars : null,
      }
      const next = hasMoreParts ? { ...position, partID: part.id, revision: part.revision } : position
      if (!add(item, next)) return finish(true)
    }
    if (parts.length > 32) return finish(true)
  }
  return finish(messages.length > messageLimit)
})

export const readRecallPart = Effect.fn("ChipMate.readRecallPart")(function* (input: {
  session: Session.Info
  messageID: MessageID
  partID: PartID
  offset: number
  revision?: number
  limit: number
  budget: Budget
  boundary?: MessageID
  signal?: AbortSignal
}) {
  const { session, messageID, partID, offset, budget } = input
  input.signal?.throwIfAborted()
  const { db } = yield* Database.Service
  const anchor = yield* db.select({ id: MessageTable.id }).from(MessageTable)
    .where(and(visible(session, input.boundary), eq(MessageTable.id, messageID))).get().pipe(Effect.orDie)
  if (!anchor) throw new Error("消息不存在、已撤回或不属于该会话。")
  const limit = Math.min(input.limit, Math.max(1, Math.floor((budget.maxBytes - 640) / 6)))
  const page = yield* readHistoryBody({ sessionID: session.id, messageID, partID, offset, limit, format: "recall", filter: partVisible(session) })
  if (offset > 0 && input.revision !== undefined && page.revision !== input.revision) throw new Error(stale)
  if (offset > page.total) throw new Error("正文偏移超过实际长度，请从头重新读取。")
  const output = serialize({
    sessionID: session.id, messageID, partID, offset, text: page.text, total: page.total,
    revision: page.revision, nextOffset: page.next, complete: page.next === null,
  })
  if (!fits(output, budget)) throw new Error("读取预算不足，请缩小单条正文长度或增加工具输出预算。")
  return { output, revision: page.revision, nextOffset: page.next, complete: page.next === null }
})
