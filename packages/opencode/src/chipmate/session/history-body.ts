import { Effect } from "effect"
import { Database } from "@opencode-ai/core/database/database"
import { PartTable } from "@opencode-ai/core/session/sql"
import { and, eq, getTableColumns, inArray, sql, type SQL } from "drizzle-orm"
import { type MessageID, PartID, type SessionID } from "../../session/schema"
import { NotFoundError } from "../../storage/storage"

/** 在 SQLite 中折叠大正文，避免先把完整 JSON 载入 JS 再截断。完整磁盘记录不变。 */
export function historyPartColumns(limit?: number) {
  const columns = getTableColumns(PartTable)
  if (!limit) return columns
  return {
    ...columns,
    data: sql`CASE WHEN length(${PartTable.data}) > ${limit} THEN json_object(
      'type', 'text', 'text', '较大内容已折叠，可按页查看完整内容。',
      'metadata', json_object('chipmateBody', json_object('characters', length(${PartTable.data}), 'type', json_extract(${PartTable.data}, '$.type')))
    ) ELSE ${PartTable.data} END`.mapWith(PartTable.data),
  }
}

export type HistoryParts = { limit?: number; projection?: "snapshots" | "prediction" }

export const readHistoryParts = Effect.fn("ChipMate.readHistoryParts")(function* (ids: MessageID[], { limit, projection }: HistoryParts = {}) {
  const { db } = yield* Database.Service
  if (projection) {
    return yield* db.select().from(PartTable).where(and(
      inArray(PartTable.message_id, ids),
      projection === "prediction"
        ? sql`json_extract(${PartTable.data}, '$.type') IN ('text', 'compaction')`
        : sql`json_extract(${PartTable.data}, '$.type') IN ('step-start', 'step-finish')`,
    )).orderBy(PartTable.message_id, PartTable.id).all().pipe(Effect.orDie)
  }
  if (!limit) return yield* db.select().from(PartTable).where(inArray(PartTable.message_id, ids)).orderBy(PartTable.message_id, PartTable.id).all().pipe(Effect.orDie)
  const groups = yield* db.select({
    id: PartTable.message_id,
    first: sql<string>`min(${PartTable.id})`,
    count: sql<number>`count(*)`,
    size: sql<number>`sum(octet_length(${PartTable.data}))`,
  }).from(PartTable).where(inArray(PartTable.message_id, ids)).groupBy(PartTable.message_id).all().pipe(Effect.orDie)
  const folded = new Map(groups.filter((group) => group.count > 64 || (group.count > 1 && group.size > 256 * 1024)).map((group) => [group.id, group]))
  const normal = ids.filter((id) => !folded.has(id))
  const rows = normal.length ? yield* db.select(historyPartColumns(limit)).from(PartTable).where(inArray(PartTable.message_id, normal)).orderBy(PartTable.message_id, PartTable.id).all().pipe(Effect.orDie) : []
  if (folded.size) {
    const { data: _data, ...keys } = getTableColumns(PartTable)
    const heads = yield* db.select(keys).from(PartTable).where(inArray(PartTable.id, [...folded.values()].map((group) => PartID.make(group.first)))).all().pipe(Effect.orDie)
    for (const head of heads) {
      const data = { type: "text" as const, text: "此消息内容较多，可按页查看完整片段。", metadata: { chipmateBody: { type: "message", parts: folded.get(head.message_id)!.count } } }
      rows.push({ ...head, data })
    }
  }
  return rows
})

// 只投影可见正文，避免把工具入参、元数据或推理送给模型。
export const recallText = sql<string | null>`CASE
  WHEN json_extract(${PartTable.data}, '$.type') = 'text'
    AND coalesce(json_extract(${PartTable.data}, '$.synthetic'), 0) = 0
    AND coalesce(json_extract(${PartTable.data}, '$.ignored'), 0) = 0
    THEN coalesce(json_extract(${PartTable.data}, '$.text'), '')
  WHEN json_extract(${PartTable.data}, '$.type') = 'tool' THEN
    CASE json_extract(${PartTable.data}, '$.state.status')
      WHEN 'completed' THEN json_extract(${PartTable.data}, '$.state.output')
      WHEN 'error' THEN json_extract(${PartTable.data}, '$.state.error')
    END
END`

export const readHistoryBody = Effect.fn("ChipMate.readHistoryBody")(function* (input: {
  sessionID: SessionID; messageID: MessageID; partID: PartID; offset: number; limit: number; format?: "json" | "text" | "parts" | "recall"; filter?: SQL
}) {
  const { db } = yield* Database.Service
  if (input.format === "parts") {
    const where = and(eq(PartTable.session_id, input.sessionID), eq(PartTable.message_id, input.messageID))
    const count = yield* db.select({ total: sql<number>`count(*)` }).from(PartTable).where(where).get().pipe(Effect.orDie)
    if (!count?.total) return yield* new NotFoundError({ message: "聊天消息不存在" })
    const size = Math.min(32, input.limit)
    const rows = yield* db.select(historyPartColumns(1024)).from(PartTable).where(where).orderBy(PartTable.id).offset(input.offset).limit(size).all().pipe(Effect.orDie)
    return { text: JSON.stringify(rows.map((row) => ({ ...row.data, id: row.id, messageID: row.message_id, sessionID: row.session_id }))), total: count.total, offset: input.offset, next: input.offset + size < count.total ? input.offset + size : null }
  }
  const body = input.format === "recall" ? recallText : input.format === "text"
    ? sql`CASE WHEN json_extract(${PartTable.data}, '$.type') IN ('text', 'reasoning') THEN coalesce(json_extract(${PartTable.data}, '$.text'), '') ELSE ${PartTable.data} END`
    : PartTable.data
  const row = yield* db.select({
    text: sql<string>`substr(${body}, ${input.offset + 1}, ${input.limit})`,
    total: sql<number>`length(${body})`,
    revision: PartTable.time_updated,
  }).from(PartTable).where(and(eq(PartTable.session_id, input.sessionID), eq(PartTable.message_id, input.messageID), eq(PartTable.id, input.partID), input.filter, input.format === "recall" ? sql`${body} IS NOT NULL` : undefined)).get().pipe(Effect.orDie)
  if (!row) return yield* new NotFoundError({ message: "聊天正文不存在" })
  const result = { text: row.text, total: row.total, offset: input.offset, next: input.offset + input.limit < row.total ? input.offset + input.limit : null }
  return { ...result, ...(input.format === "recall" ? { revision: row.revision } : {}) }
})
