import { createHash } from "node:crypto"
import { Database } from "@opencode-ai/core/database/database"
import { and, desc, eq, sql } from "drizzle-orm"
import { MessageTable, PartTable } from "@opencode-ai/core/session/sql"
import { Effect } from "effect"
import type { ContextMarker } from "./context-page"
import type { MessageV2 } from "@/session/message-v2"
import { type SessionID, MessageID, PartID } from "@/session/schema"
import { ChipMateSessionPromptQueue } from "./prompt-queue"
import { sideChatPart } from "./side-chat"

type DB = Database.Interface["db"]
export type Scope = { excluded: { ids: string[]; parents: string[] }; orderedLast: string[]; active: boolean }
export type Snapshot = {
  source: string
  generation: number
  excluded: string
  ordered_last: string
  active: number
}
export type HistoricalRow = {
  id: string
  data: string
  time_created: number
  time_updated: number
}
export type HistoricalPart = HistoricalRow & { message_id: string }

function readSnapshot(db: DB, id: SessionID) {
  return db.get<Snapshot>(sql`SELECT source, generation, excluded, ordered_last, active
    FROM chipmate_side_snapshot WHERE id = ${id}`).pipe(Effect.orDie)
}

export const getSnapshot = Effect.fnUntraced(function* (id: SessionID) {
  const { db } = yield* Database.Service
  return yield* readSnapshot(db, id)
})

export function pin(db: DB, input: { id: SessionID; source: SessionID; operation?: string; scope: Scope }) {
  return Effect.gen(function* () {
    yield* db.run(sql`INSERT INTO chipmate_side_source (id, generation) VALUES (${input.source}, 1)
      ON CONFLICT(id) DO UPDATE SET generation = generation + 1`)
    const excluded = input.scope.excluded.ids.length ? JSON.stringify(input.scope.excluded) : "[]"
    yield* db.run(sql`INSERT INTO chipmate_side_snapshot (id, source, operation, generation, excluded, ordered_last, active)
      SELECT ${input.id}, id, ${input.operation ?? null}, generation - 1, ${excluded},
        ${JSON.stringify(input.scope.orderedLast)}, ${input.scope.active ? 1 : 0}
      FROM chipmate_side_source WHERE id = ${input.source}`)
  }).pipe(Effect.orDie)
}

export function sourceHead(db: DB, source: SessionID) {
  return Effect.gen(function* () {
    const view = ChipMateSessionPromptQueue.historyVisibility(source, true)
    const parent = eq(MessageTable.session_id, source)
    const chronology = [desc(MessageTable.time_created), desc(MessageTable.id)] as const
    const userRole = sql`json_extract(${MessageTable.data}, '$.role') = 'user'`
    const parents: string[] = []
    if (view.base) {
      const base = view.reserved.has(view.base) ? undefined : yield* db.select({ time: MessageTable.time_created })
        .from(MessageTable).where(and(parent, eq(MessageTable.id, view.base))).get()
      const later = base
        ? sql`(${MessageTable.time_created}, ${MessageTable.id}) > (${base.time}, ${view.base})`
        : sql`${MessageTable.id} > ${view.base}`
      const scan = (condition: ReturnType<typeof sql>) => db.select({ id: MessageTable.id, time: MessageTable.time_created })
        .from(MessageTable).where(and(parent, userRole, condition)).all()
      const recent = yield* scan(later)
      const pending = view.pending.size ? yield* scan(sql`${MessageTable.id} IN
        (SELECT value FROM json_each(${JSON.stringify([...view.pending])}))`) : []
      const hidden = new Set<string>()
      for (const row of [...recent, ...pending]) {
        if (!view.reserved.has(row.id) && view.hides(row.id, row.time, base?.time)) hidden.add(row.id)
      }
      parents.push(...hidden)
    }
    const ids = [...view.reserved, ...parents]
    const visible = ids.length
      ? sql`${MessageTable.id} NOT IN (SELECT value FROM json_each(${JSON.stringify(ids)}))`
      : undefined
    const head = (condition?: ReturnType<typeof sql>) => db.select({ data: MessageTable.data }).from(MessageTable)
      .where(and(parent, userRole, visible, condition)).orderBy(...chronology).limit(1).get()
    // 正在处理的轮次优先，查询只访问该轮次或会话时间索引。
    const ordered = view.orderedLast.size ? yield* head(sql`${MessageTable.id} IN
      (SELECT value FROM json_each(${JSON.stringify([...view.orderedLast])}))`) : undefined
    const row = ordered ?? (yield* head())
    return {
      user: row?.data as MessageV2.User | undefined,
      scope: { excluded: { ids, parents }, orderedLast: [...view.orderedLast], active: Boolean(view.base) },
    }
  }).pipe(Effect.orDie)
}

export function appendBoundary(
  db: DB, message: MessageV2.User, part: MessageV2.TextPart,
) {
  const { id, sessionID, ...data } = message
  const { id: partID, messageID, sessionID: partSession, ...partData } = part
  const time_created = message.time.created
  return Effect.gen(function* () {
    yield* db.insert(MessageTable).values({ id, session_id: sessionID, time_created, data }).run()
    yield* db.insert(PartTable).values({
      id: partID, message_id: messageID, session_id: partSession, time_created, data: partData,
    }).run()
  }).pipe(Effect.orDie)
}

type Alias = "m" | "a"
type Table = "message" | "part"

function versioned(
  snapshot: Snapshot, table: Table, filter: (alias: Alias) => ReturnType<typeof sql>,
  projection: (alias: Alias) => ReturnType<typeof sql> = (alias) =>
    sql`${field(alias, "data")}, ${field(alias, "time_updated")}`,
) {
  const extras = (alias: Alias) => table === "part" ? sql`, ${field(alias, "message_id")}` : sql.empty()
  // 默认的 session_id 索引需要访问会话的每个分段。快照正文查询已经有精确的消息 ID。
  const lookup = table === "part" ? sql` INDEXED BY part_message_id_id_idx` : sql.empty()
  return sql`
    SELECT m.id, m.time_created, ${projection("m")} ${extras("m")}
    FROM ${sql.identifier(table)} m${lookup}
    LEFT JOIN ${sql.identifier(`chipmate_side_${table}_current`)} c ON c.session_id = m.session_id AND c.id = m.id
    WHERE m.session_id = ${snapshot.source} AND coalesce(c.born, 0) <= ${snapshot.generation} AND (${filter("m")})
    UNION ALL
    SELECT a.id, a.time_created, ${projection("a")} ${extras("a")}
    FROM ${sql.identifier(`chipmate_side_${table}_archive`)} a
    WHERE a.session_id = ${snapshot.source} AND a.born <= ${snapshot.generation} AND a.ended > ${snapshot.generation} AND (${filter("a")})`
}

function field(alias: Alias, key: "id" | "message_id" | "time_created" | "time_updated" | "data") {
  return sql`${sql.identifier(alias)}.${sql.identifier(key)}`
}

type Page = {
  before?: { id: string; time: number }
  limit: number
  messageID?: MessageID
  ids?: MessageID[]
  ordered?: boolean
}

function messageFilter(snapshot: Snapshot, input: Page, alias: Alias) {
  const id = field(alias, "id")
  const time = field(alias, "time_created")
  const data = field(alias, "data")
  const parent = sql`json_extract(${data}, '$.parentID')`
  const bound = input.messageID
    ? sql`${id} = ${input.messageID}`
    : input.ids
      ? sql`${id} IN (SELECT value FROM json_each(${JSON.stringify(input.ids)}))`
      : input.before
        ? sql`(${time}, ${id}) < (${input.before.time}, ${input.before.id})`
        : sql`1`
  const scope = snapshot.excluded === "[]" ? bound : sql`${bound}
    AND ${id} NOT IN (SELECT value FROM json_each(${snapshot.excluded},
      CASE json_type(${snapshot.excluded}) WHEN 'array' THEN '$' ELSE '$.ids' END))
    AND coalesce(${parent}, '') NOT IN (SELECT value FROM json_each(${snapshot.excluded}, '$.parents'))`
  if (input.ordered === undefined) return scope
  const target = sql`coalesce(${parent}, ${id}) IN (SELECT value FROM json_each(${snapshot.ordered_last}))`
  return input.ordered ? sql`${scope} AND ${target}` : sql`${scope} AND NOT (${target})`
}

export function messages(snapshot: Snapshot, input: Page) {
  return Effect.gen(function* () {
    const { db } = yield* Database.Service
    const select = versioned(snapshot, "message", (alias) => messageFilter(snapshot, input, alias))
    return yield* db.all<HistoricalRow>(sql`${select} ORDER BY time_created DESC, id DESC LIMIT ${input.limit}`).pipe(Effect.orDie)
  })
}

type Marker = {
  id: MessageID
  time_created: number
  role: string
  parentID: MessageID | null
  summary: number
  finish: string | null
  error: number
  completed: number
}

export const contextMarkers = Effect.fnUntraced(function* (snapshot: Snapshot, input: Page) {
  const { db } = yield* Database.Service
  const select = versioned(snapshot, "message", (alias) => messageFilter(snapshot, input, alias), (alias) => {
    const data = field(alias, "data")
    return sql`json_extract(${data}, '$.role') AS role,
      json_extract(${data}, '$.parentID') AS parentID,
      coalesce(json_type(${data}, '$.summary') = 'true', 0) AS summary,
      json_extract(${data}, '$.finish') AS finish,
      coalesce(json_type(${data}, '$.error') != 'null', 0) AS error,
      coalesce(json_extract(${data}, '$.time.completed'), 0) AS completed`
  })
  return yield* db.all<Marker>(sql`${select} ORDER BY time_created DESC, id DESC LIMIT ${input.limit}`).pipe(Effect.orDie)
})

export const compactionMarker = Effect.fnUntraced(function* (snapshot: Snapshot, id: MessageID) {
  const { db } = yield* Database.Service
  const select = versioned(snapshot, "part", (alias) => sql`${field(alias, "message_id")} = ${id}
    AND json_extract(${field(alias, "data")}, '$.type') = 'compaction'`, (alias) =>
    sql`'compaction' AS type, json_extract(${field(alias, "data")}, '$.tail_start_id') AS tail_start_id`)
  const row = yield* db.get<{ type: "compaction"; tail_start_id: MessageID | null }>(
    sql`${select} ORDER BY id LIMIT 1`,
  ).pipe(Effect.orDie)
  return row ? [{ type: row.type, tail_start_id: row.tail_start_id ?? undefined }] : []
})

export function parts(snapshot: Snapshot, ids: string[]) {
  return Effect.gen(function* () {
    if (!ids.length) return []
    const { db } = yield* Database.Service
    const select = versioned(snapshot, "part", (alias) =>
      sql`${field(alias, "message_id")} IN (SELECT value FROM json_each(${JSON.stringify(ids)}))`)
    return yield* db.all<HistoricalPart>(sql`${select} ORDER BY message_id, id`).pipe(Effect.orDie)
  })
}

/** 定位快照里的摘要标记，只加载实际入选的消息。 */
export const context = Effect.fnUntraced(function* <T>(
  snapshot: Snapshot,
  stop: ((message: ContextMarker) => boolean) & { needsParts(message: ContextMarker): boolean },
  hydrate: (rows: HistoricalRow[]) => Effect.Effect<T[], never, Database.Service>,
) {
  const result: T[] = []
  const limit = 50
  const groups = snapshot.ordered_last === "[]" ? [undefined] : [true, false]
  for (const ordered of groups) {
    let before: Page["before"]
    while (true) {
      const markers = yield* contextMarkers(snapshot, { before, limit, ordered })
      const ids: MessageID[] = []
      let done = false
      for (const row of markers) {
        const marker: ContextMarker = { info: {
          id: row.id, role: row.role, parentID: row.parentID ?? undefined,
          summary: row.summary === 1, finish: row.completed ? row.finish ?? undefined : undefined,
          error: row.error ? true : undefined,
        }, parts: [] }
        if (stop.needsParts(marker)) marker.parts = yield* compactionMarker(snapshot, row.id)
        ids.push(row.id)
        if (stop(marker)) {
          done = true
          break
        }
      }
      if (ids.length) result.push(...(yield* hydrate(yield* messages(snapshot, { ids, limit }))))
      if (done) return result
      const tail = markers.at(-1)
      if (!tail || markers.length < limit) break
      before = { time: tail.time_created, id: tail.id }
    }
  }
  return result
})

export function projectPart(part: MessageV2.Part, id: SessionID) {
  const projected = sideChatPart(part)
  return projected && { ...projected, sessionID: id }
}

/** 导出的文件可在父会话仍存在的数据库导入，继承项使用独立主键。 */
export function portableMessages(items: MessageV2.WithParts[], marker: MessageID, session: SessionID) {
  const suffix = createHash("sha256").update(session).digest("hex").slice(0, 16)
  const boundary = items.findIndex(({ info }) => info.id === marker)
  if (boundary < 0) return items
  const ids = new Map(items.slice(0, boundary).map(({ info }) => [info.id, MessageID.make(`${info.id}_${suffix}`)]))
  if (!ids.size) return items
  return items.map(({ info, parts }) => {
    const id = ids.get(info.id)
    if (!id) return { info, parts }
    const parent = info.role === "assistant" ? ids.get(info.parentID) : undefined
    const mapped = info.role === "assistant" && parent ? { ...info, id, parentID: parent } : { ...info, id }
    return {
      info: mapped,
      parts: parts.map((part) => ({
        ...part, id: PartID.make(`${part.id}_${suffix}`), messageID: id,
        ...(part.type === "compaction" && part.tail_start_id && { tail_start_id: ids.get(part.tail_start_id) }),
      })),
    }
  })
}
