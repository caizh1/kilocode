import { Effect } from "effect"
import { and, desc, eq, getTableColumns, inArray, lt, or, sql } from "drizzle-orm"
import { Database } from "@opencode-ai/core/database/database"
import { MessageTable } from "@opencode-ai/core/session/sql"
import type { MessageID, SessionID } from "../../session/schema"

export type ContextMarker = {
  info: { id: MessageID; role: string; parentID?: MessageID; summary?: unknown; finish?: string; error?: unknown }
  parts: { type: string; tail_start_id?: MessageID }[]
}

/** 先读边界字段，再读取选中消息的完整行；页内越过有效摘要的旧正文也不会进入 JS 堆。 */
export const readContextPage = Effect.fn("ChipMate.readContextPage")(function* (input: {
  sessionID: SessionID
  before?: { id: MessageID; time: number }
  limit: number
  colleague?: boolean
  skipImported?: boolean
  prediction?: boolean
  stop: ((message: ContextMarker) => boolean) & { needsParts(message: ContextMarker): boolean }
}) {
  const { db } = yield* Database.Service
  const before = input.before
  const base = before
    ? and(eq(MessageTable.session_id, input.sessionID), or(lt(MessageTable.time_created, before.time), and(eq(MessageTable.time_created, before.time), lt(MessageTable.id, before.id))))
    : eq(MessageTable.session_id, input.sessionID)
  const imported = sql`coalesce(json_extract(${MessageTable.data},'$.chipmateColleagueHistory'),0)=1`
  const summary = sql`coalesce(json_type(${MessageTable.data}, '$.summary') = 'true', 0)`
  const committed = sql`EXISTS (SELECT 1 FROM part AS status
    WHERE status.message_id=json_extract(${MessageTable.data},'$.parentID')
      AND status.session_id=${MessageTable.session_id}
      AND json_extract(status.data,'$.metadata."chipmate.compaction".state')='succeeded'
      AND json_extract(status.data,'$.metadata."chipmate.compaction".summaryID')=${MessageTable.id})`
  const failed = sql`EXISTS (SELECT 1 FROM part AS status
    WHERE status.message_id=${MessageTable.id} AND status.session_id=${MessageTable.session_id}
      AND json_extract(status.data,'$.metadata."chipmate.compaction".state') IN ('failed','interrupted'))`
  const complete = input.colleague ? sql`(${imported} OR (
    (NOT ${summary} OR ${committed}) AND
    (json_extract(${MessageTable.data},'$.role')<>'user' OR NOT ${failed})
  ))` : undefined
  const where = input.skipImported
    ? and(base, complete, sql`NOT ${imported}`)
    : and(base, complete)
  const markers = yield* db.select({
    id: MessageTable.id,
    time: MessageTable.time_created,
    role: sql<string>`json_extract(${MessageTable.data}, '$.role')`,
    parentID: sql<MessageID | null>`json_extract(${MessageTable.data}, '$.parentID')`,
    // user.summary 可能带大量 diff；这里只需要 assistant.summary 的布尔标记。
    summary: input.colleague && !input.prediction ? sql<number>`${summary} AND NOT ${imported}` : sql<number>`${summary}`,
    finish: sql<string | null>`json_extract(${MessageTable.data}, '$.finish')`,
    error: sql<number>`coalesce(json_type(${MessageTable.data}, '$.error') != 'null', 0)`,
  }).from(MessageTable).where(where).orderBy(desc(MessageTable.time_created), desc(MessageTable.id)).limit(input.limit + 1).all().pipe(Effect.orDie)
  const selected: MessageID[] = []
  let stopped = false
  for (const row of markers.slice(0, input.limit)) {
    const marker: ContextMarker = { info: { id: row.id, role: row.role, parentID: row.parentID ?? undefined, summary: row.summary === 1, finish: row.finish ?? undefined, error: row.error ? true : undefined }, parts: [] }
    if (input.stop.needsParts(marker)) marker.parts = yield* db.all<{ type: string; tail_start_id?: MessageID }>(sql`
      SELECT 'compaction' AS type, json_extract(data, '$.tail_start_id') AS tail_start_id
      FROM part WHERE message_id = ${row.id} AND json_extract(data, '$.type') = 'compaction'
      ORDER BY id LIMIT 1
    `).pipe(Effect.orDie)
    selected.push(row.id)
    if (input.stop(marker)) { stopped = true; break }
  }
  const columns = input.colleague ? {
    ...getTableColumns(MessageTable),
    data: sql`CASE WHEN json_extract(${MessageTable.data}, '$.chipmateColleagueHistory') = 1
      AND json_type(${MessageTable.data}, '$.summary') IN ('object','array')
      THEN json_remove(${MessageTable.data}, '$.summary') ELSE ${MessageTable.data} END`.mapWith(MessageTable.data),
  } : getTableColumns(MessageTable)
  const rows = selected.length ? yield* db.select(columns).from(MessageTable)
    .where(and(eq(MessageTable.session_id, input.sessionID), inArray(MessageTable.id, selected)))
    .orderBy(desc(MessageTable.time_created), desc(MessageTable.id)).all().pipe(Effect.orDie) : []
  const tail = markers[Math.min(input.limit, markers.length) - 1]
  return { rows, stopped, more: markers.length > input.limit, before: tail ? { id: tail.id, time: tail.time } : undefined }
})
