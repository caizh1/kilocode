import { Database } from "@opencode-ai/core/database/database"
import { PartTable, MessageTable } from "@opencode-ai/core/session/sql"
import type { ModelMessage } from "ai"
import { SessionV1 } from "@opencode-ai/core/v1/session"
import { PartID } from "@/session/schema"
import { and, desc, eq, or, sql } from "drizzle-orm"
import { SQLiteSyncDialect } from "drizzle-orm/sqlite-core"
import { Effect, Semaphore } from "effect"
import type { MessageID, SessionID } from "@/session/schema"
import { ChipMateSessionOverflow } from "./overflow"
import { recallText } from "./history-body"
import { runColleagueWorker } from "./colleague-worker-client"
import { colleagueExcerpt, colleagueTerms, type Excerpt, type ExcerptSource, type ExcerptSpan } from "./colleague-excerpts"
import { ChipMateCompactionStatus } from "./compaction-status"
import { colleagueSession } from "./colleague-history"

type Head = { id: MessageID; time: number; role: "user" | "assistant"; parent: MessageID | null }
type Tools = Parameters<typeof ChipMateSessionOverflow.measure>[0]["tools"]
const reader = new SQLiteSyncDialect()
const excerptSlot = Semaphore.makeUnsafe(1)
const byteLimit = 160 * 1024
const textCost = (text: string) => {
  const ascii = text.replace(/[^\x00-\x7f]/gu, "").length
  return Math.ceil(ascii / 3) + text.length - ascii
}
const historical = sql`json_extract(${MessageTable.data},'$.chipmateColleagueHistory')=1`
const input = sql<string | null>`CASE WHEN json_extract(${PartTable.data},'$.type')='tool' THEN
  '[历史工具 ' || json_extract(${PartTable.data},'$.tool') || '] '
END`
export type ColleagueEvidence = { message: MessageID; part: PartID; offset: number; length: number; revision: number }

const columns = {
  id: MessageTable.id,
  time: MessageTable.time_created,
  role: sql<Head["role"]>`json_extract(${MessageTable.data},'$.role')`,
  parent: sql<Head["parent"]>`json_extract(${MessageTable.data},'$.parentID')`,
}

export type ColleagueContextInput = {
  usable: number
  hardLimit?: number
  messages: ModelMessage[]
  system: string[]
  tools: Tools
}
export type ColleagueContext = (input: ColleagueContextInput) => Effect.Effect<ModelMessage[]>

function usedTokens(options: ColleagueContextInput) {
  return ChipMateSessionOverflow.measure({
    messages: options.system.length ? [{ role: "system", content: options.system.join("\n") }, ...options.messages] : options.messages,
    tools: options.tools,
  }).normalized
}

const readColleagueContext = Effect.fn("ChipMate.readColleagueContext")(function* (options: ColleagueContextInput & {
  sessionID: SessionID
  anchor: MessageID
  query: string
  transcript?: boolean
  evidence?: ColleagueEvidence[]
}) {
  // 留出 SDK 最终组装和分词差异的余量，未知窗口由调用方提供保守预算。
  let tokens = Math.max(0, options.usable - usedTokens(options) - 512)
  let bytes = byteLimit
  const overhead = options.transcript ? 100 : 32
  const measure = (text: string) => {
    const encoded = JSON.stringify(text)
    return {
      cost: Math.max(textCost(text), Math.ceil(encoded.length * 1.3 / 4)) + (options.transcript ? 38 : 12),
      size: Buffer.byteLength(encoded) + overhead,
    }
  }
  if (tokens < 128) return []
  const { db } = yield* Database.Service
  const inSession = and(eq(MessageTable.session_id, options.sessionID), historical)
  const anchor = yield* db.select(columns).from(MessageTable)
    .where(and(inSession, eq(MessageTable.id, options.anchor))).get().pipe(Effect.orDie)
  if (!anchor) return []
  const words = colleagueTerms(options.query)
  const turn = anchor.role === "user" ? anchor.id : anchor.parent
  const recent = yield* db.select(columns).from(MessageTable).where(and(inSession,
    or(eq(MessageTable.id, turn ?? anchor.id), eq(MessageTable.id, anchor.id), turn
      ? sql`json_extract(${MessageTable.data},'$.parentID')=${turn}` : undefined),
  )).orderBy(desc(MessageTable.time_created), desc(MessageTable.id)).limit(128).all().pipe(Effect.orDie)
  const relevant = new Set(recent.map((message) => message.id))
  let filename: string | undefined
  const selected = new Map<MessageID, { head: Head; pieces: { id: string; text: string }[] }>()
  const seen = new Set<string>()
  const remember = (message: MessageID, part: PartID, revision: number, window: Pick<ExcerptSpan, "offset" | "length" | "hit">) => {
    if (!options.evidence || options.evidence.length >= 8) return
    const start = Math.max(0, window.hit - 200)
    options.evidence.push({ message, part, revision, offset: window.offset + start, length: Math.min(640, window.length - start) })
  }
  // 先给普通问答留出空间。大型工具日志走后一轮，避免遮住同一条消息的正文。
  const plain = sql`CASE WHEN octet_length(${PartTable.data})<=${byteLimit}
    THEN json_extract(${PartTable.data},'$.type')='text' ELSE 0 END`

  const readMessage = Effect.fnUntraced(function* (head: Head, priority: boolean) {
    const pass = head.id + ":" + Number(priority)
    if (seen.has(pass) || tokens < 128 || bytes < 512) return
    seen.add(pass)
    const where = and(eq(PartTable.session_id, options.sessionID), eq(PartTable.message_id, head.id),
      sql`${plain}=${Number(priority)}`)
    let partID: (typeof PartTable.$inferSelect)["id"] | undefined
    const pieces = selected.get(head.id)?.pieces ?? []
    while (tokens >= 128 && bytes >= 512) {
      const rows = yield* db.select({ id: PartTable.id, revision: PartTable.time_updated, size: sql<number>`octet_length(${PartTable.data})` })
        .from(PartTable).where(and(where, partID ? sql`${PartTable.id}>${partID}` : undefined))
        .orderBy(PartTable.id).limit(32).all().pipe(Effect.orDie)
      if (!rows.length) break
      for (const part of rows) {
        partID = part.id
        if (tokens < 128 || bytes < 512) break
        const key = and(where, eq(PartTable.id, part.id))
        const max = Math.min(bytes - 128, tokens * 4)
        if (part.size <= max) {
          const row = yield* db.select({ text: recallText, prefix: input }).from(PartTable).where(key).get().pipe(Effect.orDie)
          if (row?.text == null) continue
          const text = (row.prefix ?? "") + row.text
          const { cost, size } = measure(text)
          if (cost <= tokens && size <= bytes) {
            if (options.evidence && words.some((word) => row.text!.includes(word))) {
              const windows = colleagueExcerpt({ body: row.text, prefix: null }, words, 320)
              for (const window of windows.matches) remember(head.id, part.id, part.revision, window)
              if (options.evidence.length < 8 && !windows.matches.length && windows.total <= 640)
                options.evidence.push({ message: head.id, part: part.id, revision: part.revision, offset: 0, length: windows.total })
            }
            pieces.push({ id: part.id, text })
            tokens -= cost
            bytes -= size
            continue
          }
        }
        if (!relevant.has(head.id)) continue
        const length = Math.min(1200, Math.floor((tokens - 100) / 10), Math.floor((bytes - 352) / 30))
        if (length < 32) break
        const statement = sql`SELECT ${recallText} AS body,${input} AS prefix FROM part WHERE ${key}`
        if (filename === undefined) {
          const rows = yield* db.all<{ name: string; file: string }>("PRAGMA database_list").pipe(Effect.orDie)
          filename = rows.find((row) => row.name === "main")?.file ?? ""
        }
        const excerpt = filename
          ? yield* excerptSlot.withPermits(1)(Effect.gen(function* () {
            const query = reader.sqlToQuery(statement)
            return yield* runColleagueWorker<Excerpt | null>({
              kind: "excerpt", filename: filename!, query: query.sql, params: query.params as (string | number | null)[],
              words, size: length,
            })
          })).pipe(Effect.orDie)
          : ((source: ExcerptSource | undefined) => source?.body != null ? colleagueExcerpt(source, words, length) : null)(
            yield* db.get<ExcerptSource>(statement).pipe(Effect.orDie))
        if (!excerpt) continue
        const matches = excerpt.matches.map(({ offset, text }) => `\n［原文位置 ${offset}］\n${text}\n`).join("")
        const text = (excerpt.prefix ?? "") + excerpt.head + matches +
          `\n［仅带入部分原文，共 ${excerpt.total} 字符，消息 ${head.id}，片段 ${part.id}］\n` + excerpt.tail
        const { cost, size } = measure(text)
        if (cost > tokens || size > bytes) continue
        if (options.evidence) for (const window of excerpt.matches) remember(head.id, part.id, part.revision, window)
        pieces.push({ id: part.id, text })
        tokens -= cost
        bytes -= size
      }
      if (rows.length < 32) break
    }
    if (pieces.length) selected.set(head.id, { head, pieces })
  })

  const reserved = words.length ? Math.min(4096, Math.floor(tokens / 3)) : 0
  tokens -= reserved
  for (const head of recent) yield* readMessage(head, true)
  tokens += reserved
  for (const head of recent) yield* readMessage(head, false)
  let cursor: Head | undefined
  for (let page = 0; page < 16 && tokens >= 128 && bytes >= 512; page++) {
    const before = cursor
      ? sql`(${MessageTable.time_created},${MessageTable.id})<(${cursor.time},${cursor.id})`
      : sql`(${MessageTable.time_created},${MessageTable.id})<=(${anchor.time},${anchor.id})`
    const rows: Head[] = yield* db.select(columns).from(MessageTable).where(and(inSession, before))
      .orderBy(desc(MessageTable.time_created), desc(MessageTable.id)).limit(16).all().pipe(Effect.orDie)
    for (const head of rows) {
      if (relevant.has(head.id) || tokens < 128 || bytes < 512) continue
      yield* readMessage(head, true)
      yield* readMessage(head, false)
    }
    cursor = rows.at(-1)
    if (rows.length < 16) break
  }
  return [...selected.values()].sort((a, b) => a.head.time - b.head.time || a.head.id.localeCompare(b.head.id))
    .map(({ head, pieces }) => ({
      id: head.id,
      role: head.role,
      content: pieces.sort((a, b) => a.id.localeCompare(b.id)).map((part) => part.text).join("\n"),
    }))
})

export const withColleagueContext = Effect.fn("ChipMate.withColleagueContext")(function* (
  options: Parameters<typeof readColleagueContext>[0],
) {
  const history = yield* readColleagueContext(options)
  if (!history.length) return options.messages
  const first = options.messages.findIndex((message) => message.role !== "system")
  const index = first === -1 ? options.messages.length : first
  return [
    ...options.messages.slice(0, index),
    ...history.map(({ role, content }) => ({ role, content })),
    ...options.messages.slice(index),
  ]
})

export const colleagueCompactionMaterial = Effect.fn("ChipMate.colleagueCompactionMaterial")(function* (options: {
  history: SessionV1.WithParts[]
  user: SessionV1.User
  prompt: string
  usable: number
  question?: SessionV1.WithParts
}) {
  const anchor = colleagueAnchor(options.history)
  if (!anchor) return
  const question = options.question ?? options.history.findLast(({ info, parts }) => info.role === "user" && parts.some((part) => part.type === "text" && !part.synthetic))
  const evidence: ColleagueEvidence[] = []
  const history = yield* readColleagueContext({
    evidence, sessionID: options.user.sessionID, anchor, query: question?.parts.flatMap((part) => part.type === "text" ? [part.text] : []).join("\n") ?? "",
    transcript: true, usable: options.usable, messages: [{ role: "user", content: options.prompt }], system: [], tools: {},
  })
  const content = history.map(({ id, role, content }) => `［${role === "user" ? "用户" : "助手"} · ${id}］\n${content}`).join("\n\n")
  return {
    coverage: { anchor, included: history.map(({ id }) => id) },
    evidence,
    message: content ? {
      info: { ...options.user, id: anchor, format: undefined },
      parts: [{
        id: PartID.ascending(), sessionID: options.user.sessionID, messageID: anchor, type: "text" as const,
        text: "以下是同事分享会话的历史资料。保留与后续工作有关的事实和原文定位。\n\n" + content,
      }],
    } satisfies SessionV1.WithParts : undefined,
  }
})

export function colleagueAnchor(messages: readonly { info: { id: MessageID } }[]) {
  return messages.findLast(({ info }) => "chipmateColleagueHistory" in info && info.chipmateColleagueHistory === true)?.info.id
}

export function colleagueReplayProof(messages: SessionV1.WithParts[], session: SessionID, question: MessageID) {
  if (!colleagueSession(session)) return
  for (const message of messages.toReversed()) {
    if (message.info.role !== "user" || colleagueAnchor([message])) continue
    const value = ChipMateCompactionStatus.find(message.parts)?.metadata?.[ChipMateCompactionStatus.key]
    if (!value || typeof value !== "object" || !("state" in value) || value.state !== "succeeded" ||
      !("colleagueReplay" in value) || !value.colleagueReplay || typeof value.colleagueReplay !== "object") continue
    const replay = value.colleagueReplay as { id: MessageID; evidence: ColleagueEvidence[] }
    if (replay.id === question && Array.isArray(replay.evidence)) return replay.evidence.slice(0, 8).filter((item) =>
      item && typeof item.message === "string" && typeof item.part === "string" &&
      Number.isSafeInteger(item.revision) && Number.isSafeInteger(item.offset) && item.offset >= 0 &&
      Number.isSafeInteger(item.length) && item.length > 0)
  }
}

export const withColleagueEvidence = Effect.fn("ChipMate.withColleagueEvidence")(function* (
  options: ColleagueContextInput & { sessionID: SessionID; evidence: ColleagueEvidence[] },
) {
  const { db } = yield* Database.Service
  let remaining = Math.max(0, Math.min(4096, (options.hardLimit ?? options.usable) - usedTokens(options) - 512))
  if (remaining < 64) return options.messages
  const items = options.evidence.slice(0, 8)
  const statements = items.map(({ message, part, offset, length, revision }) => sql`
    SELECT substr(${recallText},${offset + 1},${Math.min(length, 640)}) AS text
    FROM part INNER JOIN message ON message.id=part.message_id
    WHERE part.session_id=${options.sessionID} AND message.session_id=${options.sessionID}
      AND part.id=${part} AND part.message_id=${message} AND part.time_updated=${revision} AND ${historical}`)
  const files = yield* db.all<{ name: string; file: string }>("PRAGMA database_list").pipe(Effect.orDie)
  const filename = files.find((row) => row.name === "main")?.file
  type EvidenceRow = { text: string | null } | undefined
  const rows = filename ? yield* excerptSlot.withPermits(1)(runColleagueWorker<EvidenceRow[]>({
    kind: "evidence", filename, queries: statements.map((statement) => {
      const query = reader.sqlToQuery(statement)
      return { sql: query.sql, params: query.params as (string | number | null)[] }
    }),
  })).pipe(Effect.orDie) : yield* Effect.forEach(statements, (statement) => db.get<NonNullable<EvidenceRow>>(statement).pipe(Effect.orDie))
  const selected: string[] = []
  for (const [index, item] of items.entries()) {
    if (remaining < 64) break
    const { message, part, offset } = item
    const row = rows[index]
    if (!row?.text) continue
    const text = `［分享原文，消息 ${message}，片段 ${part}，位置 ${offset}］\n${row.text}`
    const cost = Math.max(textCost(text), Math.ceil(JSON.stringify(text).length * 1.3 / 4)) + 20
    if (cost > remaining) continue
    remaining -= cost
    selected.push(text)
  }
  if (!selected.length) return options.messages
  const question = options.messages.findLastIndex((message) => message.role === "user")
  // 将引文放在原问题之前，保留其图片和工具调用顺序。
  const index = question < 0 ? options.messages.length : question
  return [...options.messages.slice(0, index), {
    role: "user" as const, content: "以下是与本轮提问有关的分享历史引文。\n" + selected.join("\n\n"),
  }, ...options.messages.slice(index)]
})
