import { clientRecord } from "./ai-client-record.ts"
import { randomUUID } from "node:crypto"
import type { DatabaseSync } from "node:sqlite"

export type AiOutcome = "success" | "failed" | "cancelled" | "unknown"
export interface AiQuery {
  userId?: string
  model?: string
  feature?: string
  source?: string
  groupBy?: string
  outcome?: string
  from?: number
  to?: number
  limit?: number
  offset?: number
}
export type AiOperation =
  | { action: "initialize" | "recover" }
  | { action: "batch"; principal: AiPrincipal; installationId: string; records: unknown[] }
  | { action: "summary"; query: AiQuery }
  | { action: "start"; principal: AiPrincipal; metadata: AiMetadata }
  | { action: "reject"; status: number; principal?: AiPrincipal | undefined }
  | { action: "finish"; id: string; result: AiResult }
  | { action: "query"; query: AiQuery }
  | { action: "prune"; days: number }
export interface AiPrincipal {
  user: { id: string; displayName?: string }
  subject: string
}
export interface AiMetadata {
  feature: string
  attempt?: number | undefined
  model?: string | undefined
  operationId?: string | undefined
  sessionId?: string | undefined
  rootSessionId?: string | undefined
  parentSessionId?: string | undefined
}
export interface AiResult {
  outcome: AiOutcome
  status?: number | undefined
  inputTokens?: number | undefined
  outputTokens?: number | undefined
  upstreamRequestId?: string | undefined
}

/** 仅接收已验证身份和显式元数据，不接收凭据、请求正文或错误正文。 */
export class AiAudit {
  constructor(
    private readonly db: DatabaseSync,
    private readonly now = Date.now,
  ) {}

  initialize() {
    this.db.exec("PRAGMA synchronous=FULL")
    this.db.exec(`CREATE TABLE IF NOT EXISTS ai_client_requests (
      user_id TEXT NOT NULL, installation_id TEXT NOT NULL, id TEXT NOT NULL,
      user_name TEXT, subject TEXT NOT NULL, received_at INTEGER NOT NULL, payload TEXT NOT NULL,
      PRIMARY KEY(user_id,installation_id,id));
      CREATE INDEX IF NOT EXISTS ai_client_received ON ai_client_requests(received_at);
      CREATE INDEX IF NOT EXISTS ai_client_user_time ON ai_client_requests(user_id,json_extract(payload,'$.startedAt'));
      CREATE INDEX IF NOT EXISTS ai_client_model_time ON ai_client_requests(json_extract(payload,'$.model'),json_extract(payload,'$.startedAt'));`)

    this.db.exec(`CREATE TABLE IF NOT EXISTS ai_requests (
      id TEXT PRIMARY KEY, user_id TEXT NOT NULL, subject TEXT NOT NULL,
      feature TEXT NOT NULL, model TEXT, operation_id TEXT, session_id TEXT,
      started_at INTEGER NOT NULL, finished_at INTEGER, outcome TEXT NOT NULL,
      http_status INTEGER, input_tokens INTEGER, output_tokens INTEGER,
      upstream_request_id TEXT,
      CHECK(outcome IN ('pending','success','failed','cancelled','unknown'))
    );
    CREATE INDEX IF NOT EXISTS ai_requests_user_time ON ai_requests(user_id, started_at DESC);
    CREATE INDEX IF NOT EXISTS ai_requests_time ON ai_requests(started_at DESC);`)
    // 拒绝记录不假造 LDAP 用户；未认证身份保持 NULL，只有管理员能查询。
    this.db.exec(
      "CREATE TABLE IF NOT EXISTS ai_rejections AS SELECT * FROM ai_requests WHERE 0; CREATE UNIQUE INDEX IF NOT EXISTS ai_rejections_id ON ai_rejections(id); CREATE INDEX IF NOT EXISTS ai_rejections_time ON ai_rejections(started_at DESC);",
    )
    for (const table of ["ai_requests", "ai_rejections"]) {
      const columns = this.db.prepare(`PRAGMA table_info(${table})`).all()
      for (const [name, type] of [
        ["user_name", "TEXT"],
        ["attempt", "INTEGER"],
        ["root_session_id", "TEXT"],
        ["parent_session_id", "TEXT"],
      ])
        if (!columns.some((column) => column.name === name))
          this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${type}`)
    }
  }

  start(principal: AiPrincipal, metadata: AiMetadata) {
    if (!principal.user.id || !principal.subject) throw new Error("审计请求缺少已验证身份")
    const id = randomUUID()
    this.db
      .prepare(
        `INSERT INTO ai_requests
      (id,user_id,subject,feature,model,operation_id,session_id,started_at,user_name,attempt,root_session_id,parent_session_id,outcome)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,'pending')`,
      )
      .run(
        id,
        text(principal.user.id),
        text(principal.subject),
        text(metadata.feature),
        optional(metadata.model),
        optional(metadata.operationId),
        optional(metadata.sessionId),
        this.now(),
        optional(principal.user.displayName),
        tokens(metadata.attempt),
        optional(metadata.rootSessionId),
        optional(metadata.parentSessionId),
      )
    return id
  }

  reject(status: number, principal?: AiPrincipal) {
    if (!Number.isInteger(status) || status < 400 || status > 599) throw new Error("拒绝状态无效")
    const id = randomUUID(),
      now = this.now()
    this.db
      .prepare(
        `INSERT INTO ai_rejections (id,user_id,subject,user_name,feature,started_at,finished_at,outcome,http_status)
      VALUES(?,?,?,?,?,?,?,'failed',?)`,
      )
      .run(
        id,
        optional(principal?.user.id),
        optional(principal?.subject),
        optional(principal?.user.displayName),
        "gateway/rejected",
        now,
        now,
        status,
      )
    return id
  }

  finish(id: string, result: AiResult) {
    if (!["success", "failed", "cancelled", "unknown"].includes(result.outcome)) throw new Error("审计结束状态无效")
    const status = result.status
    if (status !== undefined && (!Number.isInteger(status) || status < 100 || status > 599))
      throw new Error("审计 HTTP 状态无效")
    return (
      this.db
        .prepare(
          `UPDATE ai_requests SET finished_at=?,outcome=?,http_status=?,
      input_tokens=?,output_tokens=?,upstream_request_id=? WHERE id=? AND outcome='pending'`,
        )
        .run(
          this.now(),
          result.outcome,
          status ?? null,
          tokens(result.inputTokens),
          tokens(result.outputTokens),
          optional(result.upstreamRequestId),
          id,
        ).changes === 1
    )
  }

  /** 仅在拥有该数据库的单一服务进程启动、接收请求之前调用。 */
  recover() {
    return this.db
      .prepare("UPDATE ai_requests SET outcome='unknown',finished_at=? WHERE outcome='pending'")
      .run(this.now()).changes
  }

  list(userId: string, limit = 50, offset = 0) {
    if (!userId || !Number.isInteger(limit) || limit < 1 || limit > 200 || !Number.isSafeInteger(offset) || offset < 0)
      throw new Error("审计查询参数无效")
    return this.db
      .prepare("SELECT * FROM ai_requests WHERE user_id=? ORDER BY started_at DESC,id DESC LIMIT ? OFFSET ?")
      .all(userId, limit, offset)
  }

  query(query: AiQuery & { groupBy: string }): Record<string, import("node:sqlite").SQLOutputValue>[]
  query(query: AiQuery): {
    items: Record<string, import("node:sqlite").SQLOutputValue>[]
    total: number
    limit: number
    offset: number
  }
  query(query: AiQuery) {
    const limit = query.limit ?? 50,
      offset = query.offset ?? 0
    if (!Number.isInteger(limit) || limit < 1 || limit > 200 || !Number.isSafeInteger(offset) || offset < 0)
      throw new Error("审计分页参数无效")
    const where: string[] = [],
      values: Array<string | number> = []
    for (const [key, value] of [
      ["user_id", query.userId],
      ["model", query.model],
      ["outcome", query.outcome],
      ["feature", query.feature],
      ["source", query.source],
    ] as const) {
      if (value === undefined) continue
      where.push(`${key}=?`)
      values.push(text(value))
    }
    for (const [operator, value] of [
      [">=", query.from],
      ["<=", query.to],
    ] as const) {
      if (value === undefined) continue
      if (!Number.isSafeInteger(value) || value < 0) throw new Error("审计时间参数无效")
      where.push(`started_at ${operator} ?`)
      values.push(value)
    }
    const filter = where.length ? ` WHERE ${where.join(" AND ")}` : ""
    if (query.groupBy) {
      const groups: Record<string, string> = {
        day: "strftime('%Y-%m-%d',started_at/1000,'unixepoch')",
        user: "user_id",
        model: "model",
        feature: "feature",
        total: "'total'",
      }
      const group = groups[query.groupBy]
      if (!group) throw new Error("invalid_group")
      return this.db
        .prepare(
          `SELECT ${group} AS category,COUNT(*) AS requests,
        SUM(outcome='success') AS success,SUM(outcome='failed') AS failed,
        SUM(outcome='cancelled') AS cancelled,SUM(outcome='unknown') AS unknown,
        SUM(input_tokens) AS inputTokens,SUM(output_tokens) AS outputTokens,
        SUM(input_tokens IS NULL OR output_tokens IS NULL) AS unknownUsage
        FROM (${this.union()})${filter} GROUP BY ${group} ORDER BY category`,
        )
        .all(...values)
    }
    const total = this.db.prepare(`SELECT COUNT(*) AS count FROM (${this.union()})${filter}`).get(...values)?.count
    const items = this.db
      .prepare(`SELECT * FROM (${this.union()})${filter} ORDER BY started_at DESC,id DESC LIMIT ? OFFSET ?`)
      .all(...values, limit, offset)
    return { items, total: Number(total), limit, offset }
  }

  private union() {
    const fields =
      "id,user_id,user_name,subject,feature,model,operation_id,session_id,root_session_id,parent_session_id,attempt,started_at,finished_at,outcome,http_status,input_tokens,output_tokens,upstream_request_id"
    const names = [
      "feature",
      "model",
      "operationId",
      "sessionId",
      "rootSessionId",
      "parentSessionId",
      "attempt",
      "startedAt",
      "finishedAt",
      "outcome",
      "status",
      "inputTokens",
      "outputTokens",
      "upstreamRequestId",
    ]
    return `SELECT ${fields},'gateway' AS source,NULL AS received_at,NULL AS unknown_reason,finished_at-started_at AS duration_ms,NULL AS installation_id,NULL AS provider FROM ai_requests
      UNION ALL SELECT ${fields},'gateway',NULL,NULL,finished_at-started_at,NULL,NULL FROM ai_rejections
      UNION ALL SELECT id,user_id,user_name,subject,${names.map((name) => `json_extract(payload,'$.${name}')`).join(",")},'client',received_at,json_extract(payload,'$.unknownReason'),json_extract(payload,'$.durationMs'),installation_id,json_extract(payload,'$.provider') FROM ai_client_requests`
  }

  batch(principal: AiPrincipal, installationId: string, records: unknown[]) {
    const result = {
      accepted: [] as string[],
      duplicates: [] as string[],
      rejected: [] as { id: string; reason: string }[],
    }
    this.db.exec("BEGIN IMMEDIATE")
    try {
      for (const raw of records) {
        let record: Record<string, unknown>
        try {
          record = clientRecord(raw)
        } catch {
          const id =
            raw && typeof raw === "object" && "id" in raw && typeof raw.id === "string" ? raw.id.slice(0, 256) : ""
          result.rejected.push({ id, reason: "invalid_record" })
          continue
        }
        const id = String(record.id),
          payload = JSON.stringify(record)
        const old = this.db
          .prepare("SELECT payload FROM ai_client_requests WHERE user_id=? AND installation_id=? AND id=?")
          .get(principal.user.id, installationId, id)
        if (old) {
          if (old.payload === payload) result.duplicates.push(id)
          else result.rejected.push({ id, reason: "conflict" })
          continue
        }
        this.db
          .prepare("INSERT INTO ai_client_requests VALUES(?,?,?,?,?,?,?)")
          .run(
            principal.user.id,
            installationId,
            id,
            principal.user.displayName ?? null,
            principal.subject,
            this.now(),
            payload,
          )
        result.accepted.push(id)
      }
      this.db.exec("COMMIT")
      return result
    } catch (error) {
      this.db.exec("ROLLBACK")
      throw error
    }
  }

  execute(input: AiOperation): unknown {
    switch (input.action) {
      case "batch":
        return this.batch(input.principal, input.installationId, input.records)
      case "summary":
        return this.query({ ...input.query, groupBy: input.query.groupBy ?? "total" })
      case "initialize":
        return this.initialize()
      case "recover":
        return this.recover()
      case "start":
        return this.start(input.principal, input.metadata)
      case "reject":
        return this.reject(input.status, input.principal)
      case "finish":
        return this.finish(input.id, input.result)
      case "query":
        return this.query(input.query)
      case "prune":
        return this.prune(input.days)
    }
  }

  prune(days = 90) {
    if (!Number.isSafeInteger(days) || days < 1) throw new Error("审计保留天数无效")
    this.db.prepare("DELETE FROM ai_client_requests WHERE received_at < ?").run(this.now() - days * 86_400_000)
    this.db.prepare("DELETE FROM ai_rejections WHERE finished_at < ?").run(this.now() - days * 86_400_000)
    return this.db
      .prepare("DELETE FROM ai_requests WHERE outcome != 'pending' AND finished_at < ?")
      .run(this.now() - days * 86_400_000).changes
  }
}

function text(value: string) {
  if (
    typeof value !== "string" ||
    !value.trim() ||
    value.length > 512 ||
    [...value].some((char) => char.charCodeAt(0) < 32)
  )
    throw new Error("审计元数据无效")
  return value
}

function optional(value: string | undefined) {
  return value === undefined ? null : text(value)
}
function tokens(value: number | undefined) {
  if (value === undefined) return null
  if (!Number.isSafeInteger(value) || value < 0) throw new Error("审计用量无效")
  return value
}
