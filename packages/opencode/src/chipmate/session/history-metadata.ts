import { Effect } from "effect"
import { Database } from "@opencode-ai/core/database/database"
import { sql } from "drizzle-orm"
import type { MessageID, PartID, SessionID } from "../../session/schema"

/** 手动压缩只需要最后一条用户消息的 agent，不读取正文或附件。 */
export const lastUserAgent = Effect.fn("ChipMate.lastUserAgent")(function* (sessionID: SessionID) {
  const { db } = yield* Database.Service
  const rows = yield* db.all<{ agent: string | null }>(sql`
    SELECT json_extract(data, '$.agent') AS agent FROM message
    WHERE session_id = ${sessionID} AND json_extract(data, '$.role') = 'user'
    ORDER BY time_created DESC, id DESC LIMIT 1
  `).pipe(Effect.orDie)
  return rows[0]?.agent ?? undefined
})

export type PlanWriteCursor = { message: MessageID; time: number; part: PartID }

/** 计划恢复只读取已完成写入的路径，避免工具的大正文、diff 与附件进入内存。 */
export const planWrites = Effect.fn("ChipMate.planWrites")(function* (input: {
  sessionID: SessionID; agent: string; before?: PlanWriteCursor
}) {
  const { db } = yield* Database.Service
  const before = input.before
  const cursor = before ? sql`AND (m.time_created < ${before.time} OR (m.time_created = ${before.time}
    AND (m.id < ${before.message} OR (m.id = ${before.message} AND p.id < ${before.part}))))` : sql``
  return yield* db.all<PlanWriteCursor & { path: string }>(sql`
    SELECT m.id AS message, m.time_created AS time, p.id AS part, json_extract(p.data, '$.state.input.filePath') AS path
    FROM message m JOIN part p ON p.message_id = m.id WHERE m.session_id = ${input.sessionID}
      AND (lower(json_extract(m.data, '$.agent')) IN ('plan', 'architect') OR json_extract(m.data, '$.agent') = ${input.agent})
      AND json_extract(p.data, '$.type') = 'tool' AND json_extract(p.data, '$.state.status') = 'completed'
      AND json_extract(p.data, '$.tool') IN ('write', 'edit')
      AND json_type(p.data, '$.state.input.filePath') = 'text'
      AND lower(substr(json_extract(p.data, '$.state.input.filePath'), -3)) = '.md' ${cursor}
    ORDER BY m.time_created DESC, m.id DESC, p.id DESC LIMIT 50
  `).pipe(Effect.orDie)
})
