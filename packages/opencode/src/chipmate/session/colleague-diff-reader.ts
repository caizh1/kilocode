import { Database } from "@opencode-ai/core/database/database"
import { Effect } from "effect"
import { sql } from "drizzle-orm"
import type { SessionID } from "@/session/schema"
import { loadColleagueDiffs } from "./colleague-diffs"
import { runColleagueWorker } from "./colleague-worker-client"
import { colleagueSession } from "./colleague-history"
import type { FileDiff } from "@opencode-ai/schema/file-diff"

export const readColleagueDiffs = Effect.fn("ChipMate.readColleagueDiffs")(function* (
  session: SessionID, options: Parameters<typeof loadColleagueDiffs>[2],
) {
  const { db } = yield* Database.Service
  const context = yield* Effect.context<never>()
  const current = yield* Effect.tryPromise({
    try: (signal) => loadColleagueDiffs(<T>(query: string, params: (string | number)[] = []) => {
      const parts = query.split("?")
      const statement = sql.join(parts.flatMap((part, index) => index < params.length ? [sql.raw(part), sql`${params[index]}`] : [sql.raw(part)]), sql.empty())
      return Effect.runPromiseWith(context)(db.all<T>(statement), { signal })
    }, session, options),
    catch: (cause) => new Error("无法读取已保存的分享差异", { cause }),
  }).pipe(Effect.orDie)
  if (current.length || !colleagueSession(session)) return current
  // 已保存的旧分享可能仍将差异内联在会话行中。查询只投影请求的文件或摘要。
  const rows = yield* db.all<{ data: string }>(sql`
    SELECT CASE WHEN ${options?.headers === true} THEN json_set(json_remove(item.value,'$.before','$.after'),'$.patch','')
      ELSE item.value END AS data
    FROM session JOIN json_each(session.summary_diffs) AS item WHERE session.id=${session}
      AND (${options?.file ?? null} IS NULL OR json_extract(item.value,'$.file')=${options?.file ?? null})
    ORDER BY item.key
  `).pipe(Effect.orDie)
  return rows.map((row) => JSON.parse(row.data) as FileDiff.Info)
})

export const carryColleagueDiffs = Effect.fn("ChipMate.carryColleagueDiffs")(function* (source: SessionID, target: SessionID) {
  const { db } = yield* Database.Service
  yield* db.run(sql`INSERT INTO chipmate_colleague_diff_ref(session,batch,source)
    SELECT ${target},batch,source FROM chipmate_colleague_diff_ref WHERE session=${source}`).pipe(Effect.orDie)
})

export const collectColleagueDiffs = Effect.fn("ChipMate.collectColleagueDiffs")(function* () {
  const { db } = yield* Database.Service
  const files = yield* db.all<{ name: string; file: string }>("PRAGMA database_list").pipe(Effect.orDie)
  const filename = files.find((row) => row.name === "main")?.file
  if (filename) yield* runColleagueWorker({ kind: "clean-diffs", filename }).pipe(
    Effect.catch((error) => Effect.logWarning("回收已失效的分享差异失败", error)),
  )
})
