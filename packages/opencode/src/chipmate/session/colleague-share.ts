import { colleagueImporter } from "./colleague-importer"
import { Database } from "@opencode-ai/core/database/database"
import { MessageTable, PartTable, SessionTable, TodoTable } from "@opencode-ai/core/session/sql"
import { ProjectTable } from "@opencode-ai/core/project/sql"
import { AbsolutePath } from "@opencode-ai/core/schema"
import { and, eq } from "drizzle-orm"
import { Effect } from "effect"
import { InstanceState } from "@/effect/instance-state"
import { WorkspaceRef } from "@/effect/instance-ref"
import { EventV2Bridge } from "@/event-v2-bridge"
import type { SessionID } from "@/session/schema"
import { Session } from "@/session/session"
import { list, record, text, type RecordData } from "./colleague-content"
export { record, text, type RecordData } from "./colleague-content"
export { colleagueSession } from "./colleague-history"

const FORMAT = 1

type ShareSession = { id: string; parent: string | null; title: string; created: number; diffs: unknown }
type ShareMessage = { id: string; session: string; created: number; data: RecordData }
type SharePart = { id: string; session: string; message: string; created: number; data: RecordData }

export type ColleagueSnapshot = {
  format: 1
  root: string
  sessions: ShareSession[]
  messages: ShareMessage[]
  parts: SharePart[]
  todos: { session: string; content: string; status: string; priority: string; position: number }[]
}

export function prepareColleagueImport(
  value: unknown,
  key: string,
  ctx: { directory: string; project: Session.Info["projectID"]; workspace?: Session.Info["workspaceID"] },
) {
  const source = record(value)
  if (source.format !== FORMAT) throw new Error("分享版本无效")
  const mapper = colleagueImporter(text(source.root), key, ctx)
  const sessions = list(source.sessions).map(record)
  if (!sessions.length) throw new Error("分享的根会话不存在")
  for (const row of sessions) mapper.registerSession(text(row.id), row.parent)
  const messages = list(source.messages).map(record)
  for (const row of messages) mapper.registerMessage(text(row.id), text(row.session))
  return {
    rootID: mapper.rootID,
    sessionInfos: sessions.map(mapper.session),
    preparedMessages: messages.map(mapper.message),
    parts: list(source.parts).map((row) => mapper.part(record(row))),
    todos: list(source.todos).map((row) => mapper.todo(record(row))),
  }
}

export const importColleagueSession = Effect.fn("ChipMate.importColleagueSession")(function* (
  snapshot: unknown,
  key: string,
) {
  const context = yield* InstanceState.context
  const workspace = yield* WorkspaceRef
  const events = yield* EventV2Bridge.Service
  const { db } = yield* Database.Service
  const prepared = yield* Effect.try({
    try: () =>
      prepareColleagueImport(snapshot, key, { directory: context.directory, project: context.project.id, workspace }),
    catch: () => new Error("分享内容或会话关联无效"),
  })
  return yield* publishColleagueImport(
    prepared.rootID,
    Effect.gen(function* () {
      for (const info of prepared.sessionInfos)
        yield* events.publish(Session.Event.Created, { sessionID: info.id, info })
      for (const message of prepared.preparedMessages)
        yield* db.insert(MessageTable).values(message).run().pipe(Effect.orDie)
      for (const part of prepared.parts) yield* db.insert(PartTable).values(part).run().pipe(Effect.orDie)
      for (const todo of prepared.todos) yield* db.insert(TodoTable).values(todo).run().pipe(Effect.orDie)
      return prepared.sessionInfos[0]!
    }),
  )
})

export const publishColleagueImport = Effect.fn("ChipMate.publishColleagueImport")(function* <R>(
  rootID: SessionID,
  write: Effect.Effect<Session.Info, never, R>,
) {
  const context = yield* InstanceState.context
  const events = yield* EventV2Bridge.Service
  const { db } = yield* Database.Service
  return yield* events.publishAtomically(
    Effect.gen(function* () {
      const existing = yield* db
        .select()
        .from(SessionTable)
        .where(and(eq(SessionTable.id, rootID), eq(SessionTable.directory, context.directory)))
        .get()
        .pipe(Effect.orDie)
      if (existing) return Session.fromRow(existing)
      yield* db
        .insert(ProjectTable)
        .values({
          id: context.project.id,
          worktree: AbsolutePath.make(context.project.worktree),
          vcs: context.project.vcs ?? null,
          time_created: context.project.time.created,
          time_updated: context.project.time.updated,
          sandboxes: context.project.sandboxes.map((item) => AbsolutePath.make(item)),
        })
        .onConflictDoNothing()
        .run()
        .pipe(Effect.orDie)
      return yield* write
    }),
  )
})
