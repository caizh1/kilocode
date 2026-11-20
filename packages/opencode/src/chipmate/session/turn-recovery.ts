import { Cause, Effect, Exit } from "effect"
import { and, desc, eq, inArray, sql } from "drizzle-orm"
import { Database } from "@opencode-ai/core/database/database"
import { MessageTable, PartTable } from "@opencode-ai/core/session/sql"
import { MessageV2 } from "@/session/message-v2"
import type { Session } from "@/session/session"
import type { SessionID } from "@/session/schema"
import { ChipMateSessionPromptQueue } from "./prompt-queue"
import { ChipMateCompactionStatus } from "./compaction-status"

/** 在处理器建立前失败也必须持久化终态，避免留下永远活动的助手消息。 */
export function finish(input: {
  sessionID: SessionID
  exit: Exit.Exit<unknown, unknown>
  sessions: Pick<Session.Interface, "updateMessage" | "updatePart" | "getPart">
}) {
  return Effect.gen(function* () {
    if (Exit.isSuccess(input.exit)) return
    const { db } = yield* Database.Service
    const current = ChipMateSessionPromptQueue.current(input.sessionID)
    const aborted = Cause.hasInterruptsOnly(input.exit.cause)
    // 只选择本轮归属的最后用户和助手，不读取历史正文或后续排队消息。
    const marker = yield* db
      .select({ id: MessageTable.id })
      .from(MessageTable)
      .where(
        and(
          eq(MessageTable.session_id, input.sessionID),
          sql`json_extract(${MessageTable.data}, '$.role') = 'user'`,
          current ? inArray(MessageTable.id, [...current]) : undefined,
        ),
      )
      .orderBy(desc(MessageTable.time_created), desc(MessageTable.id))
      .limit(1)
      .get()
      .pipe(Effect.orDie)
    // 锁等待可能在进入精简处理器之前失败，此时既没有摘要消息，也不会进入精简自己的收尾。
    if (marker) {
      const parts = yield* db
        .select({ id: PartTable.id })
        .from(PartTable)
        .where(
          and(
            eq(PartTable.session_id, input.sessionID),
            eq(PartTable.message_id, marker.id),
            sql`json_extract(${PartTable.data}, '$.type') = 'text'`,
            sql`json_type(${PartTable.data}, '$.metadata."chipmate.compaction"') = 'object'`,
          ),
        )
        .orderBy(PartTable.id)
        .all()
        .pipe(Effect.orDie)
      for (const row of parts) {
        const part = yield* input.sessions.getPart({ sessionID: input.sessionID, messageID: marker.id, partID: row.id })
        if (part?.type !== "text" || !ChipMateCompactionStatus.value(part)) continue
        yield* ChipMateCompactionStatus.transition({
          part,
          state: aborted ? "interrupted" : "failed",
          store: input.sessions,
        })
        break
      }
    }
    const row = yield* db
      .select()
      .from(MessageTable)
      .where(
        and(
          eq(MessageTable.session_id, input.sessionID),
          sql`json_extract(${MessageTable.data}, '$.role') = 'assistant'`,
          current ? inArray(sql`json_extract(${MessageTable.data}, '$.parentID')`, [...current]) : undefined,
        ),
      )
      .orderBy(desc(MessageTable.time_created), desc(MessageTable.id))
      .limit(1)
      .get()
      .pipe(Effect.orDie)
    if (!row) return
    const message = { ...row.data, id: row.id, sessionID: row.session_id } as MessageV2.Assistant
    if (message.time.completed) return
    if (message.finish && !["tool-calls", "unknown"].includes(message.finish)) return
    const error = MessageV2.fromError(
      aborted ? new DOMException("任务已停止", "AbortError") : Cause.squash(input.exit.cause),
      {
        providerID: message.providerID,
        aborted,
      },
    )
    const tools = yield* db
      .select({ id: PartTable.id })
      .from(PartTable)
      .where(
        and(
          eq(PartTable.session_id, input.sessionID),
          eq(PartTable.message_id, message.id),
          sql`json_extract(${PartTable.data}, '$.type') = 'tool'`,
          sql`json_extract(${PartTable.data}, '$.state.status') IN ('pending', 'running')`,
        ),
      )
      .orderBy(PartTable.id)
      .all()
      .pipe(Effect.orDie)
    for (const row of tools) {
      const part = yield* input.sessions.getPart({ sessionID: input.sessionID, messageID: message.id, partID: row.id })
      if (part?.type !== "tool" || !["pending", "running"].includes(part.state.status)) continue
      yield* input.sessions.updatePart({
        ...part,
        state: {
          status: "error",
          input: part.state.input,
          error: aborted ? "任务已停止" : "本轮执行失败，工具未完成",
          time: { start: part.state.status === "running" ? part.state.time.start : Date.now(), end: Date.now() },
        },
      })
    }
    yield* input.sessions.updateMessage({
      ...message,
      error: message.error ?? error,
      finish: "error",
      time: { ...message.time, completed: Date.now() },
    })
  })
}
