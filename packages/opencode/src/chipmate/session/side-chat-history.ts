import { createHash } from "node:crypto"
import { Database } from "@opencode-ai/core/database/database"
import { and, desc, eq, sql } from "drizzle-orm"
import { MessageTable, PartTable } from "@opencode-ai/core/session/sql"
import { Deferred, Effect, Exit } from "effect"
import type { MessageV2 } from "@/session/message-v2"
import { type SessionID, MessageID, PartID } from "@/session/schema"
import { ChipMateSessionPromptQueue } from "./prompt-queue"
import { sideChatPart } from "./side-chat"

type DB = Database.Interface["db"]
export type Scope = { excluded: string[]; orderedLast: string[]; active: boolean }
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

export const noScope: Scope = { excluded: [], orderedLast: [], active: false }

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
    yield* db.run(sql`INSERT INTO chipmate_side_snapshot (id, source, operation, generation, excluded, ordered_last, active)
      SELECT ${input.id}, id, ${input.operation ?? null}, generation - 1, ${JSON.stringify(input.scope.excluded)},
        ${JSON.stringify(input.scope.orderedLast)}, ${input.scope.active ? 1 : 0}
      FROM chipmate_side_source WHERE id = ${input.source}`)
  }).pipe(Effect.orDie)
}

export function sourceHead(db: DB, source: SessionID) {
  return Effect.gen(function* () {
    const parent = eq(MessageTable.session_id, source)
    const chronological = [desc(MessageTable.time_created), desc(MessageTable.id)] as const
    const targets = ChipMateSessionPromptQueue.current(source)
    if (ChipMateSessionPromptQueue.hasSnapshotScope(source)) {
      const rows = yield* db.select({ id: MessageTable.id, data: MessageTable.data })
        .from(MessageTable).where(parent).orderBy(...chronological).all()
      const all = rows.reverse().map((row) => ({
        info: { ...row.data, id: row.id, sessionID: source } as MessageV2.Info,
        parts: [],
      }))
      const visible = ChipMateSessionPromptQueue.scope(source, all)
      const ids = new Set(visible.map(({ info }) => info.id))
      return {
        user: visible.findLast(({ info }) => info.role === "user")?.info,
        scope: {
          excluded: all.filter(({ info }) => !ids.has(info.id)).map(({ info }) => info.id),
          orderedLast: [...(targets ?? [])],
          active: visible.some(({ info }) => info.role === "assistant" && !info.time.completed),
        },
      }
    }
    const row = yield* db.select({ data: MessageTable.data }).from(MessageTable)
      .where(and(parent, sql`json_extract(${MessageTable.data}, '$.role') = 'user'`))
      .orderBy(...chronological).get()
    return { user: row?.data as MessageV2.User | undefined, scope: noScope }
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

function versioned(snapshot: Snapshot, table: "message" | "part", filter: (alias: "m" | "a") => ReturnType<typeof sql>) {
  const extras = table === "part" ? sql`, m.message_id` : sql.empty()
  const archiveExtras = table === "part" ? sql`, a.message_id` : sql.empty()
  return sql`
    SELECT m.id, m.time_created, m.time_updated, m.data ${extras}
    FROM ${sql.identifier(table)} m
    LEFT JOIN ${sql.identifier(`chipmate_side_${table}_current`)} c ON c.session_id = m.session_id AND c.id = m.id
    WHERE m.session_id = ${snapshot.source} AND coalesce(c.born, 0) <= ${snapshot.generation} AND (${filter("m")})
    UNION ALL
    SELECT a.id, a.time_created, a.time_updated, a.data ${archiveExtras}
    FROM ${sql.identifier(`chipmate_side_${table}_archive`)} a
    WHERE a.session_id = ${snapshot.source} AND a.born <= ${snapshot.generation} AND a.ended > ${snapshot.generation} AND (${filter("a")})`
}

function field(alias: "m" | "a", key: "id" | "message_id" | "time_created") {
  return sql`${sql.identifier(alias)}.${sql.identifier(key)}`
}

export function messages(
  snapshot: Snapshot,
  input: { before?: { id: string; time: number }; limit: number; messageID?: MessageID },
) {
  return Effect.gen(function* () {
    const { db } = yield* Database.Service
    const select = versioned(snapshot, "message", (alias) => {
      const id = field(alias, "id")
      const time = field(alias, "time_created")
      const bound = input.messageID
        ? sql`${id} = ${input.messageID}`
        : input.before
          ? sql`(${time}, ${id}) < (${input.before.time}, ${input.before.id})`
          : sql`1`
      return snapshot.excluded === "[]" ? bound : sql`${bound} AND ${id} NOT IN (SELECT value FROM json_each(${snapshot.excluded}))`
    })
    return yield* db.all<HistoricalRow>(sql`${select} ORDER BY time_created DESC, id DESC LIMIT ${input.limit}`).pipe(Effect.orDie)
  })
}

export function parts(snapshot: Snapshot, ids: string[]) {
  return Effect.gen(function* () {
    if (!ids.length) return []
    const { db } = yield* Database.Service
    const select = versioned(snapshot, "part", (alias) =>
      sql`${field(alias, "message_id")} IN (SELECT value FROM json_each(${JSON.stringify(ids)}))`)
    return yield* db.all<HistoricalPart>(sql`${select} ORDER BY message_id, id`).pipe(Effect.orDie)
  })
}

// 先在 SQLite 核对正文体积，避免在后台将超大的会话读进扩展宿主。
export const fitsPreload = Effect.fnUntraced(function* (snapshot: Snapshot, bytes: number) {
  const { db } = yield* Database.Service
  const messages = versioned(snapshot, "message", () => sql`1`)
  const parts = versioned(snapshot, "part", () => sql`1`)
  const size = yield* db.get<{ bytes: number }>(sql`
    SELECT (SELECT coalesce(sum(length(CAST(data AS blob))), 0) FROM (${messages}))
      + (SELECT coalesce(sum(length(CAST(data AS blob))), 0) FROM (${parts})) AS bytes
  `).pipe(Effect.orDie)
  return (size?.bytes ?? 0) < bytes
})

export function projectPart(part: MessageV2.Part, id: SessionID) {
  const projected = sideChatPart(part)
  return projected && { ...projected, sessionID: id }
}

export function moveActiveToEnd(items: MessageV2.WithParts[], snapshot: Snapshot) {
  if (snapshot.ordered_last === "[]") return items
  const ids = new Set<string>(JSON.parse(snapshot.ordered_last))
  const rest: MessageV2.WithParts[] = []
  const tail: MessageV2.WithParts[] = []
  for (const item of items) {
    const id = item.info.role === "assistant" ? item.info.parentID : item.info.id
    ;(ids.has(id) ? tail : rest).push(item)
  }
  return rest.concat(tail)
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

const preloads = new Map<SessionID, Deferred.Deferred<MessageV2.WithParts[] | undefined>>()
const preloadLimit = 2

export function preloadContext<R>(id: SessionID, load: Effect.Effect<MessageV2.WithParts[] | undefined, never, R>) {
  return Effect.gen(function* () {
    if (preloads.has(id) || preloads.size >= preloadLimit) return
    const ready = yield* Deferred.make<MessageV2.WithParts[] | undefined>()
    preloads.set(id, ready)
    yield* load.pipe(
      Effect.exit,
      Effect.flatMap((result) => Deferred.succeed(ready, Exit.isSuccess(result) ? result.value : undefined)),
      Effect.ensuring(Effect.sync(() => {
        const timer = setTimeout(() => {
          if (preloads.get(id) === ready) preloads.delete(id)
        }, 15_000)
        timer.unref?.()
      })),
    )
  })
}

export function preparedContext(id: SessionID) {
  const pending = preloads.get(id)
  if (!pending) return Effect.succeed(undefined)
  return Deferred.await(pending).pipe(
    Effect.ensuring(Effect.sync(() => { if (preloads.get(id) === pending) preloads.delete(id) })),
  )
}
