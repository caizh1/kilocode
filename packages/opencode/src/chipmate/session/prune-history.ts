import { Effect } from "effect"
import { Database } from "@opencode-ai/core/database/database"
import { sql } from "drizzle-orm"
import { MessageV2 } from "../../session/message-v2"
import type { Session } from "../../session/session"
import type { MessageID, PartID, SessionID } from "../../session/schema"
import { Token } from "../../util/token"

/** 逆序扫描元数据，越过保护轮次后才读工具正文；遇摘要立即停止，不保留已检查的正文。 */
export const pruneHistory = Effect.fn("ChipMate.pruneHistory")(function* (input: {
  sessionID: SessionID
  protect: number
  minimum: number
  protectedTools: readonly string[]
  updatePart: Session.Interface["updatePart"]
}) {
  const { db } = yield* Database.Service
  const selected = new Map<MessageID, Set<PartID>>()
  let before: { id: MessageID; time: number } | undefined
  let turns = 0
  let total = 0
  let pruned = 0
  scan: while (true) {
    const cursor = before ? sql`AND (time_created < ${before.time} OR (time_created = ${before.time} AND id < ${before.id}))` : sql``
    const rows = yield* db.all<{ id: MessageID; time: number; role: string; summary: number }>(sql`
      SELECT id, time_created AS time, json_extract(data, '$.role') AS role,
        coalesce(json_type(data, '$.summary') = 'true', 0) AS summary
      FROM message WHERE session_id = ${input.sessionID} ${cursor}
      ORDER BY time_created DESC, id DESC LIMIT 50
    `).pipe(Effect.orDie)
    if (!rows.length) break
    for (const row of rows) {
      if (row.role === "user") turns++
      if (turns < 2) continue
      if (row.role === "assistant" && row.summary) break scan
      const parts = yield* MessageV2.parts(row.id)
      for (const part of parts.reverse()) {
        if (part.type !== "tool" || part.state.status !== "completed" || input.protectedTools.includes(part.tool)) continue
        if (part.state.time.compacted) break scan
        const estimate = Token.estimate(part.state.output)
        total += estimate
        if (total <= input.protect) continue
        pruned += estimate
        const ids = selected.get(row.id) ?? new Set<PartID>()
        ids.add(part.id)
        selected.set(row.id, ids)
      }
    }
    before = rows.at(-1)!
    if (rows.length < 50) break
  }
  let count = 0
  if (pruned > input.minimum) {
    for (const [messageID, ids] of selected) {
      const parts = yield* MessageV2.parts(messageID)
      for (const part of parts.reverse()) {
        if (!ids.has(part.id) || part.type !== "tool" || part.state.status !== "completed" || part.state.time.compacted) continue
        part.state.time.compacted = Date.now()
        yield* input.updatePart(part)
        count++
      }
    }
  }
  return { pruned, total, count }
})
