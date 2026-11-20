import { createHash, randomUUID } from "node:crypto"
import { and, eq } from "drizzle-orm"
import { Cause, Data, Deferred, Effect, Exit, type Scope } from "effect"
import { ChipMateCommandReceiptTable as Receipt } from "@opencode-ai/core/chipmate/session/command-receipt.sql"
import type { Database } from "@opencode-ai/core/database/database"
import { MessageTable } from "@opencode-ai/core/session/sql"
import type { SessionV1 } from "@opencode-ai/core/v1/session"
import { MessageV2 } from "@/session/message-v2"
import type { SessionPrompt } from "@/session/prompt"
import type { MessageID } from "@/session/schema"
import { conversationDiagnostic } from "./conversation-diagnostics"

type Input = SessionPrompt.CommandInput & { messageID: MessageID }
type Row = typeof Receipt.$inferSelect
type Reply = SessionV1.WithParts
type DatabaseHandle = Database.Interface["db"]
type Code = "command_id_conflict" | "command_result_unknown" | "command_failed"

export class CommandReceiptError extends Data.TaggedError("CommandReceiptError")<{ code: Code }> {}

const active = new Map<string, Deferred.Deferred<Reply, CommandReceiptError>>()

function fingerprint(value: unknown) {
  const json = JSON.stringify(value, (_, item: unknown) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) return item
    return Object.fromEntries(Object.entries(item).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0))
  })
  return createHash("sha256").update(json).digest("hex")
}

const unknown = () => new CommandReceiptError({ code: "command_result_unknown" })

function ownerAlive(pid: number) {
  if (pid === process.pid) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM"
  }
}

export function acceptCommand<E, R>(
  db: DatabaseHandle,
  scope: Scope.Scope,
  input: Input,
  run: Effect.Effect<Reply, E, R>,
) {
  const key = and(eq(Receipt.session_id, input.sessionID), eq(Receipt.message_id, input.messageID))
  const read = db.select().from(Receipt).where(key).get()
  const digest = fingerprint(input)
  const response = (messageID: MessageID) => MessageV2.get({ sessionID: input.sessionID, messageID })

  const reply = (row: Row): Effect.Effect<Reply, CommandReceiptError, Database.Service> => {
    if (row.status === "failed") return new CommandReceiptError({ code: "command_failed" })
    if (row.status !== "completed" || !row.result_id) return unknown()
    return response(row.result_id).pipe(
      Effect.catchCause(unknown),
      Effect.filterOrFail((value) => fingerprint(value) === row.result_fingerprint, unknown),
    )
  }

  const waitForOwner = Effect.fnUntraced(function* (row: Row) {
    if (row.fingerprint !== digest) return yield* new CommandReceiptError({ code: "command_id_conflict" })
    if (row.status !== "running") return yield* reply(row)
    const local = active.get(row.owner)
    if (local) return yield* Deferred.await(local)
    // 其他 CLI 进程可能仍在执行。只读取其结果，且不会接管原编号。
    for (let attempt = 0; attempt < 50 && ownerAlive(row.owner_pid); attempt++) {
      yield* Effect.sleep("200 millis")
      const current = yield* read.pipe(Effect.mapError(unknown))
      if (!current) break
      if (current.status !== "running") return yield* reply(current)
    }
    return yield* unknown()
  })

  return Effect.uninterruptibleMask((restore) => Effect.gen(function* () {
    const owner = randomUUID()
    const pending = yield* Deferred.make<Reply, CommandReceiptError>()
    active.set(owner, pending)
    const record = yield* db.transaction((tx) => Effect.gen(function* () {
      // 消息表的编号全库唯一，同一编号也不能在另一个会话先占用后执行。
      const existing = yield* tx.select().from(Receipt).where(eq(Receipt.message_id, input.messageID)).get()
      if (existing) return existing
      // 老版本已有同编号的消息时，不能推断对应命令是否执行完毕。
      const previous = yield* tx.select({ id: MessageTable.id }).from(MessageTable)
        .where(eq(MessageTable.id, input.messageID)).get()
      if (previous) return
      return yield* tx.insert(Receipt).values({
        session_id: input.sessionID,
        message_id: input.messageID,
        fingerprint: digest,
        owner,
        owner_pid: process.pid,
        status: "running",
      }).returning().get()
    }), { behavior: "immediate" }).pipe(
      Effect.onExit((exit) => Effect.sync(() => {
        if (!Exit.isSuccess(exit) || exit.value?.owner !== owner) active.delete(owner)
      })),
      Effect.orDie,
    )

    if (!record) return yield* unknown()
    if (record.owner !== owner) {
      if (record.session_id !== input.sessionID) return yield* new CommandReceiptError({ code: "command_id_conflict" })
      conversationDiagnostic("command-replay", { ...input, result: record.status })
      return yield* restore(waitForOwner(record))
    }

    const execute = Effect.sync(() => conversationDiagnostic("command-received", input)).pipe(
      Effect.andThen(run),
      Effect.interruptible,
      Effect.onExit((exit) => Effect.gen(function* () {
        // 首次响应与重放使用同一持久化表示，避免静态回复的可选字段编码不同。
        const value = Exit.isSuccess(exit)
          ? yield* response(exit.value.info.id).pipe(Effect.catchCause(() => Effect.succeed(exit.value)))
          : undefined
        const status = value
          ? "completed"
          : Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause) ? "unknown" : "failed"
        const updated = yield* db.update(Receipt).set({
          status,
          result_id: value?.info.id,
          result_fingerprint: value && fingerprint(value),
        }).where(key).returning({ id: Receipt.message_id }).get().pipe(
          Effect.catch(() => Effect.succeed(undefined)),
        )
        conversationDiagnostic("command-result", {
          ...input,
          resultMessageID: value?.info.id,
          hasText: value?.parts.some((part) => part.type === "text" && !!part.text.trim()),
          result: updated ? status : "unknown",
        })
        if (updated && value) yield* Deferred.succeed(pending, value)
        else yield* Deferred.fail(pending, new CommandReceiptError({
          code: updated && status === "failed" ? "command_failed" : "command_result_unknown",
        }))
      }).pipe(Effect.ensuring(Effect.sync(() => { active.delete(owner) })))),
      Effect.exit,
    )
    // HTTP 回包或重试等待者断开时，原执行仍由服务作用域持有。
    yield* execute.pipe(Effect.forkIn(scope, { startImmediately: true }))
    return yield* restore(Deferred.await(pending))
  }))
}
