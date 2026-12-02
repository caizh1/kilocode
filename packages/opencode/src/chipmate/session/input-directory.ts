import { Database } from "@opencode-ai/core/database/database"
import { sql, type SQL } from "drizzle-orm"
import { Effect } from "effect"
import type { SessionV1 } from "@opencode-ai/core/v1/session"
import type { MessageID, PartID, SessionID } from "../../session/schema"
import { NotFoundError } from "../../storage/storage"

const pageSize = 80
const large = 64 * 1024
const list = (ids: string[]) => sql.join(ids.map(id => sql`${id}`), sql`, `)
const kind = sql`CASE WHEN json_extract(p.data,'$.type')='text' AND coalesce(json_extract(p.data,'$.synthetic'),0) THEN 'hidden'
  ELSE json_extract(p.data,'$.type') END`
const content = sql`CASE WHEN json_extract(p.data,'$.type')='text' THEN json_extract(p.data,'$.text')
  WHEN json_extract(p.data,'$.type')='file' THEN coalesce(nullif(trim(json_extract(p.data,'$.filename')),''),json_extract(p.data,'$.mime'),'') ELSE '' END`
const preview = sql`substr(ltrim(${content},char(9,10,13,32)),1,96)`

// 用同一次 SELECT 读取正文与版本，迟到的补写不会把旧预览贴到新版本上。
const cache = Effect.fn("InputDirectory.cache")(function* (where: SQL) {
  const { db } = yield* Database.Service
  yield* db.run(sql`INSERT INTO chipmate_input_preview(part_id,revision,kind,preview)
    SELECT p.id,p.time_updated,${kind},${preview} FROM part p WHERE ${where}
    ON CONFLICT(part_id) DO UPDATE SET revision=excluded.revision,kind=excluded.kind,preview=excluded.preview`).pipe(Effect.orDie)
})

export function cacheLargeInputs(parts: SessionV1.Part[]) {
  const ids = parts.filter(p => (p.type === "text" && p.text.length > large) || (p.type === "file" && p.url.length > large)).map(p => p.id)
  return ids.length ? cache(sql`p.id IN (${list(ids)})`) : Effect.void
}

type Head = { id: MessageID; time: number; role: string }
type Row = { id: PartID; message: MessageID; kind: string; preview: string; found: number }
type Input = { sessionID: SessionID; before?: { time: number; id: MessageID }; query?: string; revert?: { messageID: MessageID; partID?: PartID } }

/** 用现有时间索引从目标两侧定位一小页，时间相同的消息仍按 ID 排序。 */
export const aroundInput = Effect.fn("InputDirectory.around")(function* (session: SessionID, message: MessageID, limit: number) {
  const { db } = yield* Database.Service
  const anchor = yield* db.get<{ time: number }>(sql`SELECT time_created AS time FROM message WHERE session_id=${session} AND id=${message}`).pipe(Effect.orDie)
  if (!anchor) return yield* new NotFoundError({ message: "所选提问已不存在" })
  return yield* db.get<{ id: MessageID; time: number }>(sql`SELECT id,time_created AS time FROM message
    WHERE session_id=${session} AND (time_created,id)>(${anchor.time},${message})
    ORDER BY time_created,id LIMIT 1 OFFSET ${Math.floor(limit / 2)}`).pipe(Effect.orDie)
})

export const inputPage = Effect.fn("InputDirectory.page")(function* (input: Input) {
  const { db } = yield* Database.Service
  const before = input.before
  const boundary = before ? sql`AND (time_created,id)<(${before.time},${before.id})` : sql``
  const revert = input.revert
  const visible = revert ? sql`AND id ${revert.partID ? sql`<=` : sql`<`} ${revert.messageID}` : sql``
  const heads = yield* db.all<Head>(sql`SELECT id,time_created AS time,json_extract(data,'$.role') AS role
    FROM message WHERE session_id=${input.sessionID} ${boundary} ${visible}
    ORDER BY time_created DESC,id DESC LIMIT ${pageSize + 1}`).pipe(Effect.orDie)
  const batch = heads.slice(0, pageSize)
  const last = batch.at(-1)
  const next = heads.length > pageSize && last ? { id: last.id, time: last.time } : undefined
  const users = batch.filter(m => m.role === "user")
  const items: { messageID: string; timestamp: number; preview: string }[] = []
  if (!users.length) return { items, next }
  let parts: SQL = sql`p.message_id IN (${list(users.map(m => m.id))})`
  if (revert?.partID) parts = sql`${parts} AND (p.message_id != ${revert.messageID} OR (p.id < ${revert.partID}
    AND EXISTS (SELECT 1 FROM part at WHERE at.id=${revert.partID} AND at.message_id=p.message_id)))`
  const join = sql`LEFT JOIN chipmate_input_preview c ON c.part_id=p.id AND c.revision=p.time_updated`
  const uncached = sql`${parts} AND octet_length(p.data)>${large}
    AND NOT EXISTS(SELECT 1 FROM chipmate_input_preview c WHERE c.part_id=p.id AND c.revision=p.time_updated)`
  const missing = yield* db.get(sql`SELECT 1 FROM part p WHERE ${uncached} LIMIT 1`).pipe(Effect.orDie)
  if (missing) yield* cache(uncached)
  const query = input.query?.trim().toLowerCase()
  const match = query ? sql`instr(lower(${content}),${query})>0` : sql`1`
  const unicode = query && [...query].some(letter => letter.codePointAt(0)! > 127 && letter.toUpperCase() !== letter.toLowerCase())
  const rows = yield* db.all<Row>(sql`SELECT p.id,p.message_id AS message,coalesce(c.kind,${kind}) AS kind,
    coalesce(c.preview,${preview}) AS preview,${match} AS found FROM part p ${join}
    WHERE ${parts} ORDER BY p.message_id,p.id`).pipe(Effect.orDie)
  const groups = new Map<MessageID, Row[]>()
  for (const row of rows) {
    const group = groups.get(row.message)
    if (group) group.push(row)
    else groups.set(row.message, [row])
  }
  for (const user of users) {
    const group = groups.get(user.id) ?? []
    if (group.some(p => p.kind === "compaction")) continue
    const text = group.find(p => p.kind === "text" && p.preview.trim())
    const file = group.find(p => p.kind === "file")
    const first = text ?? file
    if (!first) continue
    const visible = group.filter(p => p.kind === "text" || p.kind === "file")
    let found = visible.some(p => p.found)
    // SQLite 内置 lower 只折叠 ASCII。仅明确筛选带大小写的非 ASCII 字符时逐片读取原文。
    if (!found && unicode) {
      for (const part of visible) {
        const body = yield* db.get<{ text: string }>(sql`SELECT ${content} AS text FROM part p WHERE p.id=${part.id}`).pipe(Effect.orDie)
        if (body?.text?.toLowerCase().includes(query)) { found = true; break }
      }
    }
    if (!found) continue
    items.push({ messageID: user.id, timestamp: user.time, preview: first.preview.split(/\r?\n\s*\n/, 1)[0]!.trim() })
  }
  return { items, next }
})
