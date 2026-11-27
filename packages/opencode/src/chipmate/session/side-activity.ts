import { Effect, Schema } from "effect"
import { sql } from "drizzle-orm"
import type { Database } from "@opencode-ai/core/database/database"
import { redactText } from "@opencode-ai/core/chipmate/diagnostics/redact"
import type { Session } from "@/session/session"
import type { SessionStatus } from "@/session/status"
import type { Permission } from "@/permission"
import type { Question } from "@/question"
import { sideChatCutoff, sideChatSource } from "./side-chat"

export const activityInstance = crypto.randomUUID()
let sequence = 0

export const Activity = Schema.Struct({
  instance: Schema.String, revision: Schema.Int, observed: Schema.Int, status: Schema.String,
  items: Schema.Array(Schema.Struct({
    id: Schema.String, message: Schema.String, call: Schema.String, tool: Schema.String, state: Schema.String,
    command: Schema.String, output: Schema.String, start: Schema.Int, updated: Schema.Int,
    outputAt: Schema.optional(Schema.Int), exit: Schema.optional(Schema.Int),
  })),
})

type Row = {
  id: string; message: string; call: string; tool: string; status: string; command: string | null
  output: string | null; start: number; updated: number; outputAt: number | null; instance: string | null; spawned: number | null
  endReason: string | null; exit: number | null
}

export const readActivity = Effect.fn("SideChat.activity")(function* (side: Session.Info, deps: {
  sessions: Session.Interface; db: Database.Interface["db"]; status: SessionStatus.Interface
  permission: Permission.Interface; question: Question.Interface
}) {
  const source = sideChatSource(side.metadata)
  if (!source || !sideChatCutoff(side.metadata) || side.time.archived) return
  const parent = yield* deps.sessions.get(source).pipe(Effect.catchTag("NotFoundError", () => Effect.succeed(undefined)))
  if (!parent || parent.time.archived || parent.projectID !== side.projectID ||
      parent.directory !== side.directory || parent.workspaceID !== side.workspaceID) return
  const revision = ++sequence
  const permissions = (yield* deps.permission.list()).filter(item => item.sessionID === source)
  const questions = (yield* deps.question.list()).filter(item => item.sessionID === source)
  const status = yield* deps.status.get(source)
  const rows = yield* deps.db.all<Row>(sql`
    WITH tools AS (
      SELECT id, message_id AS message, time_updated AS updated, data,
        json_extract(data,'$.state.status') AS status
      FROM part WHERE session_id = ${source} AND json_extract(data,'$.type') = 'tool'
    ), selected AS (
      SELECT * FROM tools WHERE status IN ('running','pending')
      UNION ALL SELECT * FROM (SELECT * FROM tools WHERE status IN ('completed','error') ORDER BY updated DESC, id DESC LIMIT 8)
    )
    SELECT id, message, updated, status, json_extract(data,'$.callID') AS call,
      json_extract(data,'$.tool') AS tool, json_extract(data,'$.state.input.command') AS command,
      coalesce(json_extract(data,'$.state.time.start'), updated) AS start,
      json_extract(data,'$.metadata.activityInstance') AS instance,
      json_extract(data,'$.state.metadata.processStarted') AS spawned,
      json_extract(data,'$.state.metadata.endReason') AS endReason,
      json_extract(data,'$.state.metadata.exit') AS exit, json_extract(data,'$.state.metadata.outputAt') AS outputAt,
      substr(json_extract(data,'$.state.metadata.output'),-2500) AS output
    FROM selected ORDER BY status IN ('pending','running') DESC, updated DESC, id DESC
  `).pipe(Effect.orDie)
  return {
    instance: activityInstance, revision, observed: Date.now(),
    status: permissions.length ? "等待批准" : questions.length ? "等待回答" :
      ({ idle: "空闲", busy: "处理中", retry: "等待重试", offline: "等待恢复" } as const)[status.type],
    items: rows.map(row => {
      const pending = row.status === "running" || row.status === "pending"
      const state = !pending ? row.endReason ?? (row.status === "error" || (row.exit != null && row.exit !== 0) ? "失败" : "已完成")
        : permissions.some(item => item.tool?.callID === row.call) ? "等待批准"
        : questions.some(item => item.tool?.callID === row.call) ? "等待回答"
        : row.instance !== activityInstance ? "状态待确认"
        : row.spawned ? "命令运行中" : row.status === "pending" ? "工具准备中" : "工具调用中"
      return { id: row.id, message: row.message, call: row.call, tool: row.tool, state,
        command: redactText(row.command ?? "", source, 320), output: redactText(row.output ?? "", source, 1500),
        start: row.spawned ?? row.start, updated: row.updated, exit: row.exit ?? undefined, outputAt: row.outputAt ?? undefined }
    }),
  }
})
