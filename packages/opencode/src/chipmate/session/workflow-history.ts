import { Effect } from "effect"
import { Database } from "@opencode-ai/core/database/database"
import { sql } from "drizzle-orm"
import { SessionID } from "../../session/schema"
import * as Guard from "../skill/workflow-guard"

/** 只读取工作流恢复字段，旧工具正文与附件不进入 JS 堆。 */
export const syncWorkflowHistory = Effect.fn("ChipMate.syncWorkflowHistory")(function* (sessionID: SessionID) {
  const { db } = yield* Database.Service
  const reducer = Guard.recovery()
  const whitespace =
    " \t\n\v\f\r\u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff"
  const project = Effect.fn(function* (messages: { id: string }[]) {
    const parts = yield* db
      .all<{ messageID: string; data: string }>(
        sql`
        SELECT message_id AS messageID, json_object(
          'type', json_extract(data, '$.type'),
          'ignored', json_extract(data, '$.ignored'),
          'text', CASE
            WHEN instr(json_extract(data, '$.text'), 'SBDD_JOB_REVISION=2026-08-chunked-v1') > 0 THEN 'SBDD_JOB_REVISION=2026-08-chunked-v1'
            WHEN lower(trim(json_extract(data, '$.text'), ${whitespace})) IN ('继续', 'continue', '')
              THEN lower(trim(json_extract(data, '$.text'), ${whitespace}))
            ELSE '非继续输入' END,
          'tool', json_extract(data, '$.tool'),
          'state', json_object('status', json_extract(data, '$.state.status'),
            'input', json_object('name', json_extract(data, '$.state.input.name')),
            'metadata', json_object('artifactDir', json_extract(data, '$.state.metadata.artifactDir'),
              'jobId', json_extract(data, '$.state.metadata.jobId'), 'name', json_extract(data, '$.state.metadata.name'),
              'failed', json(CASE WHEN json_type(data, '$.state.metadata.failed') = 'true' THEN 'true' ELSE 'false' END)))) AS data
        FROM part WHERE message_id IN (${sql.join(
          messages.map((message) => sql`${message.id}`),
          sql`, `,
        )}) ORDER BY message_id, id
      `,
      )
      .pipe(Effect.orDie)
    const grouped = new Map<string, Guard.Message["parts"]>()
    for (const part of parts) {
      const items = grouped.get(part.messageID) ?? []
      items.push(JSON.parse(part.data))
      grouped.set(part.messageID, items)
    }
    return grouped
  })
  const latest = yield* db
    .all<{ id: string; role: string }>(
      sql`
    SELECT message.id, 'user' AS role FROM message
    WHERE session_id = ${sessionID} AND json_extract(data, '$.role') = 'user'
      AND EXISTS (SELECT 1 FROM part WHERE message_id = message.id AND json_extract(data, '$.type') != 'compaction')
    ORDER BY time_created DESC, id DESC LIMIT 1
  `,
    )
    .pipe(Effect.orDie)
  if (!latest.length) {
    Guard.sync(sessionID, [])
    return
  }
  const recent = yield* project(latest)
  const user = { info: latest[0]!, parts: recent.get(latest[0]!.id) ?? [] }
  if (!Guard.continuation(user)) {
    Guard.sync(sessionID, [user])
    return
  }
  // 先定位最后一个有效工作流声明，声明之前的历史正文不参与恢复。
  const declaration = yield* db.all<{ id: string; time: number; role: string }>(sql`
    SELECT message.id, message.time_created AS time, json_extract(message.data, '$.role') AS role
    FROM message WHERE session_id = ${sessionID} AND EXISTS (
      SELECT 1 FROM part WHERE message_id = message.id
        AND json_extract(data, '$.type') = 'tool'
        AND json_extract(data, '$.state.status') = 'completed'
        AND coalesce(json_type(data, '$.state.metadata.failed'), '') != 'true'
        AND json_type(data, '$.state.metadata.artifactDir') = 'text'
        AND length(trim(json_extract(data, '$.state.metadata.artifactDir'), ${whitespace})) > 0
        AND (json_extract(data, '$.tool') = 'declare_artifact' OR (
          json_extract(data, '$.tool') = 'source_backed_design_job'
          AND json_type(data, '$.state.metadata.jobId') = 'text'
          AND length(trim(json_extract(data, '$.state.metadata.jobId'), ${whitespace})) > 0)))
    ORDER BY time_created DESC, id DESC LIMIT 1
  `).pipe(Effect.orDie)
  if (!declaration.length) {
    Guard.sync(sessionID, [user])
    return
  }
  const loaded = yield* db.all<{ id: string; role: string }>(sql`
    SELECT message.id, json_extract(message.data, '$.role') AS role FROM message
    WHERE session_id = ${sessionID} AND EXISTS (
      SELECT 1 FROM part WHERE message_id = message.id AND (
        (json_extract(message.data, '$.role') = 'user' AND json_extract(data, '$.type') = 'text'
          AND instr(json_extract(data, '$.text'), 'SBDD_JOB_REVISION=2026-08-chunked-v1') > 0)
        OR (json_extract(data, '$.type') = 'tool' AND json_extract(data, '$.tool') = 'skill'
          AND json_extract(data, '$.state.status') = 'completed'
          AND (json_extract(data, '$.state.input.name') = 'source-backed-detail-design'
            OR json_extract(data, '$.state.metadata.name') = 'source-backed-detail-design'))))
    ORDER BY time_created DESC, id DESC LIMIT 1
  `).pipe(Effect.orDie)
  if (!loaded.length) {
    Guard.sync(sessionID, [user])
    return
  }
  const evidence = yield* project([loaded[0]!, declaration[0]!])
  reducer.push({ info: loaded[0]!, parts: evidence.get(loaded[0]!.id) ?? [] })
  reducer.push({ info: declaration[0]!, parts: evidence.get(declaration[0]!.id) ?? [] })
  let time = declaration[0]!.time
  let id = declaration[0]!.id
  while (true) {
    const messages = yield* db
      .all<{ id: string; time: number; role: string }>(
        sql`
      SELECT id, time_created AS time, json_extract(data, '$.role') AS role FROM message
      WHERE session_id = ${sessionID} AND (time_created > ${time} OR (time_created = ${time} AND id > ${id}))
        AND json_extract(data, '$.role') = 'user'
        AND EXISTS (SELECT 1 FROM part WHERE message_id = message.id AND json_extract(data, '$.type') != 'compaction')
      ORDER BY time_created, id LIMIT 100
    `,
      )
      .pipe(Effect.orDie)
    if (!messages.length) break
    const grouped = yield* project(messages)
    for (const message of messages) {
      reducer.push({ info: message, parts: grouped.get(message.id) ?? [] })
      time = message.time
      id = message.id
    }
  }
  reducer.sync(sessionID)
})
