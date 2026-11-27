import { Effect, Schema } from "effect"
import { sql } from "drizzle-orm"
import type { Database } from "@opencode-ai/core/database/database"
import { redactText } from "@opencode-ai/core/chipmate/diagnostics/redact"
import type { Session } from "@/session/session"
import type { SessionStatus } from "@/session/status"
import type { Permission } from "@/permission"
import type { Question } from "@/question"
import { InstanceState } from "@/effect/instance-state"
import { ShellID } from "@/tool/shell/id"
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

// 凭据参数可能含引号、换行或变量展开，整条命令及其回显一起隐藏。
const sensitiveCommand = /(?:^|[\s"';&|])(?:-u|-U|--(?:user|proxy-user|password|passwd|token|access-token|api-key|secret|oauth2-bearer|header|cookie)|-H|-b)(?=[\s="'\x60:]|$)|(?:^|\s)-[uU][^\s]+:|\b(?:password|passwd|secret|api[_-]?key|token|credential|authorization|cookie)\s*[:=]/i

// Windows 凭据参数及环境变量读取同样可能直接回显明文。
const credentialSource = /(?:^|[\s"';&|])(?:cmdkey(?:\.exe)?|printenv|env|set)(?=\s|["';&|]|$)|(?:^|\s)\/(?:pass(?:word)?|pwd|token|secret|user):|\b(?:env:|get-childitem\s+env:)|(?:password|passwd|secret|api[_-]?key|access[_-]?token|auth[_-]?token|credential|private[_-]?key)/i

function preview(row: Row, source: string) {
  if (row.tool !== ShellID.ToolID) return { command: "", output: "" }
  const command = typeof row.command === "string" ? row.command : ""
  if (sensitiveCommand.test(command) || credentialSource.test(command)) return { command: "[命令含凭据参数，已隐藏]", output: "" }
  const tail = row.output ?? ""
  const output = sensitiveCommand.test(tail) || credentialSource.test(tail) ? "[输出含凭据参数，已隐藏]" : redactText(tail, source, Number.MAX_SAFE_INTEGER)
  return { command: redactText(command, source, 320), output: output.slice(-1500) }
}

export const readActivity = Effect.fn("SideChat.activity")(function* (side: Session.Info, deps: {
  sessions: Session.Interface; db: Database.Interface["db"]; status: SessionStatus.Interface
  permission: Permission.Interface; question: Question.Interface
}) {
  const source = sideChatSource(side.metadata)
  if (!source || !sideChatCutoff(side.metadata) || side.time.archived) return
  const context = yield* InstanceState.context
  if (context.project.id !== side.projectID || context.directory !== side.directory ||
      (yield* InstanceState.workspaceID) !== side.workspaceID) return
  const parent = yield* deps.sessions.get(source).pipe(Effect.catchTag("NotFoundError", () => Effect.succeed(undefined)))
  if (!parent || parent.time.archived || parent.projectID !== side.projectID ||
      parent.directory !== side.directory || parent.workspaceID !== side.workspaceID) return
  const revision = ++sequence
  const permissions = (yield* deps.permission.list()).filter(item => item.sessionID === source)
  const questions = (yield* deps.question.list()).filter(item => item.sessionID === source)
  const status = yield* deps.status.get(source)
  const rows = yield* deps.db.all<Row>(sql`
    WITH tools AS (
      SELECT id, time_updated AS updated,
        json_extract(data,'$.state.status') AS status
      FROM part WHERE session_id = ${source} AND json_extract(data,'$.type') = 'tool'
    ), selected AS (
      SELECT * FROM tools WHERE status IN ('running','pending')
      UNION ALL SELECT * FROM (SELECT * FROM tools WHERE status IN ('completed','error') ORDER BY updated DESC, id DESC LIMIT 8)
    )
    SELECT selected.id, part.message_id AS message, updated, status, json_extract(data,'$.callID') AS call,
      json_extract(data,'$.tool') AS tool, json_extract(data,'$.state.input.command') AS command,
      coalesce(json_extract(data,'$.state.time.start'), updated) AS start,
      json_extract(data,'$.metadata.activityInstance') AS instance,
      CASE WHEN json_extract(data,'$.tool') = ${ShellID.ToolID} AND json_type(data,'$.state.metadata.processStarted') = 'integer'
        THEN json_extract(data,'$.state.metadata.processStarted') END AS spawned,
      CASE WHEN json_extract(data,'$.state.metadata.interrupted') = 1 THEN '已取消'
        WHEN json_extract(data,'$.state.metadata.endReason') IN ('已超时','已取消','已拒绝','状态待确认')
        THEN json_extract(data,'$.state.metadata.endReason') END AS endReason,
      CASE WHEN json_extract(data,'$.tool') = ${ShellID.ToolID} AND json_type(data,'$.state.metadata.exit') = 'integer'
        THEN json_extract(data,'$.state.metadata.exit') END AS exit,
      CASE WHEN json_extract(data,'$.tool') = ${ShellID.ToolID} AND json_type(data,'$.state.metadata.outputAt') = 'integer'
        THEN json_extract(data,'$.state.metadata.outputAt') END AS outputAt,
      substr(json_extract(data,'$.state.metadata.output'),-2500) AS output
    FROM selected JOIN part ON part.id = selected.id ORDER BY status IN ('pending','running') DESC, updated DESC, selected.id DESC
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
        ...preview(row, source),
        start: row.spawned ?? row.start, updated: row.updated, exit: row.exit ?? undefined, outputAt: row.outputAt ?? undefined }
    }),
  }
})
