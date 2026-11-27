import { randomUUID } from "node:crypto"
import { mkdir, rm } from "node:fs/promises"
import path from "node:path"
import { Database } from "@opencode-ai/core/database/database"
import { sql } from "drizzle-orm"
import { Effect, Exit, Fiber, Semaphore } from "effect"
import { InstanceState } from "@/effect/instance-state"
import { WorkspaceRef } from "@/effect/instance-ref"
import { EventV2Bridge } from "@/event-v2-bridge"
import { Session } from "@/session/session"
import type { SessionID } from "@/session/schema"
import { publishColleagueImport } from "./colleague-share"
import { runColleagueWorker } from "./colleague-worker-client"

const workers = Semaphore.makeUnsafe(1)
const publishing = Semaphore.makeUnsafe(1)
const cleaning = Semaphore.makeUnsafe(1)

export type ImportStage = {
  filename: string
  batch: string
  database?: string
  hasDiffs?: boolean
  done: number
  consumers: Set<string>
  root?: SessionID
  failed?: boolean
  stop?: Effect.Effect<unknown>
}

type Draft = { file: string; folder: string; manifest: { bytes: number }; key?: string; stage?: ImportStage }

const removeStage = (stage: ImportStage) =>
  Effect.tryPromise(() => rm(path.dirname(stage.filename), { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }))

const discardDiffs = (stage: ImportStage) => stage.database
  ? cleaning.withPermits(1)(runColleagueWorker({ kind: "clean-diffs", filename: stage.database, batch: stage.batch })).pipe(
      Effect.catch((error) => Effect.logWarning("分享差异暂存清理失败", error)), Effect.interruptible, Effect.forkDetach,
    )
  : Effect.void

export const stopImport = Effect.fn("ChipMate.stopColleagueImport")(function* (draft: Draft) {
  const stage = draft.stage
  if (!stage) return
  draft.stage = undefined
  if (stage.stop) yield* stage.stop
  yield* discardDiffs(stage)
  yield* removeStage(stage).pipe(Effect.mapError(() => new Error("无法清理分享暂存目录")))
}, Effect.uninterruptible)

export const leaveImport = Effect.fn("ChipMate.leaveColleagueImport")(function* (draft: Draft, consumer: string) {
  const stage = draft.stage
  if (!stage) return
  stage.consumers.delete(consumer)
  if (!stage.consumers.size) yield* stopImport(draft)
})

export const startImport = Effect.fn("ChipMate.startColleagueImport")(function* (draft: Draft, consumer: string) {
  if (!draft.key) return yield* Effect.fail(new Error("分享编号无效"))
  if (draft.stage && !draft.stage.failed) {
    draft.stage.consumers.add(consumer)
    return draft.stage
  }
  const context = yield* InstanceState.context
  const workspace = yield* WorkspaceRef
  const { db } = yield* Database.Service
  const files = yield* db.all<{ name: string; file: string }>("PRAGMA database_list").pipe(Effect.orDie)
  const folder = path.join(draft.folder, randomUUID())
  yield* Effect.tryPromise(() => mkdir(folder, { mode: 0o700 })).pipe(Effect.mapError(() => new Error("无法创建分享暂存目录")))
  const stage: ImportStage = {
    filename: path.join(folder, "session.sqlite"),
    database: files.find((row) => row.name === "main")?.file || undefined,
    batch: randomUUID(),
    done: 0,
    consumers: new Set([consumer]),
  }
  draft.stage = stage
  const worker = runColleagueWorker<{ root: SessionID; hasDiffs: boolean }>({
    kind: "stage", filename: draft.file, output: stage.filename, size: draft.manifest.bytes,
    database: stage.database, batch: stage.batch,
    key: draft.key, context: { directory: context.directory, project: context.project.id, workspace },
  }, (bytes) => { stage.done = bytes })
  const fiber = yield* workers.withPermits(1)(worker).pipe(
    Effect.interruptible,
    Effect.onExit((exit) => Effect.gen(function* () {
      stage.stop = undefined
      if (Exit.isSuccess(exit) && draft.stage === stage) {
        stage.done = draft.manifest.bytes * 2
        stage.root = exit.value.root
        stage.hasDiffs = exit.value.hasDiffs
        return
      }
      stage.failed = true
      if (Exit.isFailure(exit) && draft.stage === stage) yield* Effect.logWarning("准备分享会话失败", exit.cause)
      yield* discardDiffs(stage)
      yield* removeStage(stage).pipe(Effect.ignore)
    })),
    Effect.forkDetach,
  )
  if (!stage.root && !stage.failed) stage.stop = Fiber.interrupt(fiber)
  return stage
}, Effect.uninterruptible)

export const commitImport = Effect.fn("ChipMate.commitColleagueImport")(function* (stage: ImportStage) {
  if (!stage.root) return yield* Effect.fail(new Error("分享尚未准备完成"))
  const root = stage.root
  const { db } = yield* Database.Service
  const events = yield* EventV2Bridge.Service
  // ATTACH 是连接级状态。所有导入共用这一把锁；普通会话只在最终提交时等待。
  const write = Effect.acquireUseRelease(
    db.run(sql`ATTACH DATABASE ${stage.filename} AS colleague_stage`),
    () => publishColleagueImport(root, Effect.gen(function* () {
      let cursor = 0
      let first: Session.Info | undefined
      for (;;) {
        const rows = yield* db.all<{ n: number; info: string }>(sql`
          SELECT rowid AS n,info FROM colleague_stage.sessions WHERE rowid>${cursor} ORDER BY rowid LIMIT 16
        `).pipe(Effect.orDie)
        for (const row of rows) {
          const info = JSON.parse(row.info) as Session.Info
          first ??= info
          yield* events.publish(Session.Event.Created, { sessionID: info.id, info })
          cursor = row.n
        }
        if (rows.length < 16) break
      }
      if (first?.id !== root) return yield* Effect.die(new Error("缺少分享根会话"))
      if (stage.hasDiffs) {
        // 内存数据库仅用于进程内调用。磁盘数据库已在工作线程分批写入正文。
        if (!stage.database) {
          yield* db.run(sql`INSERT INTO chipmate_colleague_diff_batch VALUES (${stage.batch},0)`).pipe(Effect.orDie)
          yield* db.run(sql`INSERT INTO chipmate_colleague_diff_file SELECT ${stage.batch},source,position,name,info,bytes,digest FROM colleague_stage.diff_files`).pipe(Effect.orDie)
          yield* db.run(sql`INSERT INTO chipmate_colleague_diff_chunk SELECT ${stage.batch},source,position,number,data FROM colleague_stage.diff_chunks`).pipe(Effect.orDie)
        }
        yield* db.run(sql`INSERT INTO chipmate_colleague_diff_ref(session,batch,source)
          SELECT DISTINCT source,${stage.batch},source FROM chipmate_colleague_diff_file WHERE batch=${stage.batch}`).pipe(Effect.orDie)
        yield* db.run(sql`UPDATE chipmate_colleague_diff_batch SET expires=0 WHERE id=${stage.batch}`).pipe(Effect.orDie)
      }
      yield* db.run("INSERT INTO main.message(id,session_id,time_created,time_updated,data) SELECT id,session_id,time_created,time_updated,data FROM colleague_stage.messages").pipe(Effect.orDie)
      yield* db.run("INSERT INTO main.part(id,session_id,message_id,time_created,time_updated,data) SELECT id,session_id,message_id,time_created,time_updated,data FROM colleague_stage.parts").pipe(Effect.orDie)
      yield* db.run("INSERT INTO main.todo(session_id,content,status,priority,position,time_created,time_updated) SELECT session_id,content,status,priority,position,time_created,time_updated FROM colleague_stage.todos").pipe(Effect.orDie)
      return first
    })),
    () => db.run("DETACH DATABASE colleague_stage").pipe(Effect.orDie),
  )
  const filename = stage.database
  return yield* publishing.withPermits(1)(filename ? Effect.acquireUseRelease(
    Effect.gen(function* () {
      const previous = yield* db.get<{ wal_autocheckpoint: number }>("PRAGMA wal_autocheckpoint")
      yield* db.run("PRAGMA wal_autocheckpoint=0")
      return previous?.wal_autocheckpoint ?? 1000
    }),
    () => write,
    // SQLite 默认把 WAL 检查点附在写事务提交上。独立连接做被动检查点时，普通请求可继续。
    (previous) => runColleagueWorker({ kind: "checkpoint", filename }).pipe(
      Effect.catch((error) => Effect.logWarning("分享保存后的 WAL 检查点失败", error)),
      Effect.ensuring(db.run(`PRAGMA wal_autocheckpoint=${previous}`).pipe(Effect.orDie)),
    ),
  ) : write).pipe(Effect.catchCause(() => Effect.fail(new Error("分享会话未能完整保存"))))
})
