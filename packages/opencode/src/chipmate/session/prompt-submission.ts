import { randomUUID } from "node:crypto"
import { and, eq, gt, or, sql } from "drizzle-orm"
import { Cause, Deferred, Effect, Exit, Option, Schema, type Scope } from "effect"
import type { Database } from "@opencode-ai/core/database/database"
import type { EventV2 } from "@opencode-ai/core/event"
import { ChipMatePromptReceiptTable as Receipt } from "@opencode-ai/core/chipmate/session/prompt-receipt.sql"
import { MessageTable } from "@opencode-ai/core/session/sql"
import type { MessageID, SessionID } from "@/session/schema"
import { ChipMateSessionPromptQueue } from "./prompt-queue"
import { conversationDiagnostic } from "./conversation-diagnostics"
import { fingerprint, ownerAlive } from "./receipt-utils"

export const PromptSubmissionStatus = Schema.Struct({
  state: Schema.Literals(["missing", "pending", "saved", "stopping", "stopped", "finished", "failed", "interrupted", "conflict"]),
  saved: Schema.Boolean,
  stopBeforeIntake: Schema.optional(Schema.Literal(true)),
  recoverable: Schema.optional(Schema.Literal(true)),
})
export type PromptSubmissionStatus = typeof PromptSubmissionStatus.Type
type DB = Database.Interface["db"]
type Row = typeof Receipt.$inferSelect
type Target = { sessionID: SessionID; messageID: MessageID }
type Status = PromptSubmissionStatus

export type PromptSubmission = {
  commit: (write: Effect.Effect<void>) => Effect.Effect<void>
  resumed: boolean
  claimDispatch: Effect.Effect<boolean>
  stopRequested: Effect.Effect<boolean>
  stopped: Effect.Effect<void>
}

const active = new Map<string, Deferred.Deferred<Status>>()
const status = (state: Status["state"], saved = false): Status => ({ state, saved })
const key = (target: Target) => and(eq(Receipt.message_id, target.messageID), eq(Receipt.session_id, target.sessionID))
const read = (db: DB, messageID: MessageID) =>
  db.select().from(Receipt).where(eq(Receipt.message_id, messageID)).get().pipe(Effect.orDie)

function executing(row: Row) {
  return !!row.owner && (active.has(row.owner) ||
    (row.owner_pid !== null && row.owner_pid !== process.pid && ownerAlive(row.owner_pid)))
}

function recoverable(row: Row) {
  return row.saved && row.dispatched === false && !row.stop_requested && !!row.owner && !active.has(row.owner) &&
    (row.outcome === "failed" || (row.outcome === "running" && !!row.owner && !executing(row)))
}

function describe(target: Target, row?: Row): Status {
  if (!row) return status("missing")
  if (row.session_id !== target.sessionID) return status("conflict")
  if (recoverable(row)) return { ...status(row.outcome === "failed" ? "failed" : "interrupted", true), recoverable: true }
  if (row.outcome !== "running") return status(row.outcome, row.saved)
  if (!row.owner) return { ...status("stopping"), stopBeforeIntake: true }
  if (!executing(row)) return row.saved
    ? status(row.stop_requested ? "stopped" : "interrupted", true)
    : status("failed")
  if (row.stop_requested) return status("stopping", row.saved)
  return status(row.saved ? "saved" : "pending", row.saved)
}

export function promptSubmissionStatus(db: DB, target: Target) {
  return Effect.gen(function* () {
    const row = yield* read(db, target.messageID)
    const result = describe(target, row)
    if (!result.recoverable || (yield* isLatestPrompt(db, target))) return result
    return status(result.state, result.saved)
  })
}

const isLatestPrompt = Effect.fnUntraced(function* (db: DB, target: Target) {
  const message = yield* db.select({ time: MessageTable.time_created }).from(MessageTable)
    .where(and(eq(MessageTable.id, target.messageID), eq(MessageTable.session_id, target.sessionID)))
    .get().pipe(Effect.orDie)
  if (!message) return false
  const newer = yield* db.select({ id: MessageTable.id }).from(MessageTable).where(and(
    eq(MessageTable.session_id, target.sessionID),
    sql`json_extract(${MessageTable.data}, '$.role') = 'user'`,
    or(gt(MessageTable.time_created, message.time), and(eq(MessageTable.time_created, message.time), gt(MessageTable.id, target.messageID))),
  )).limit(1).get().pipe(Effect.orDie)
  return !newer
})

export const stopPromptSubmission = Effect.fn("ChipMate.stopPromptSubmission")(function* (db: DB, target: Target) {
  const initial = yield* db.transaction(() => Effect.gen(function* () {
    const row = yield* read(db, target.messageID)
    if (row?.session_id === target.sessionID && row.outcome === "failed" && row.saved && row.dispatched === false) {
      // 停止也要覆盖入库后、派发前失败的间隙，防止迟到的同编号重试重启工作。
      yield* db.update(Receipt).set({ stop_requested: true, outcome: "stopped" }).where(key(target)).run().pipe(Effect.orDie)
      return status("stopped", true)
    }
    if (row && (row.session_id !== target.sessionID || row.outcome !== "running")) return describe(target, row)
    if (!row) {
      // 已有历史而没有回执时，只有当前队列能确认该编号可被定向停止。
      const previous = yield* db.select({ id: MessageTable.id, session: MessageTable.session_id })
        .from(MessageTable).where(eq(MessageTable.id, target.messageID)).get().pipe(Effect.orDie)
      if (previous) return status(previous.session === target.sessionID ? "missing" : "conflict")
      if (ChipMateSessionPromptQueue.active(target.sessionID) === target.messageID) return status("missing")
      yield* db.insert(Receipt).values({
        message_id: target.messageID, session_id: target.sessionID, stop_requested: true,
      }).run().pipe(Effect.orDie)
      return { ...status("stopping"), stopBeforeIntake: true } satisfies Status
    }
    if (!row.stop_requested) {
      yield* db.update(Receipt).set({ stop_requested: true }).where(key(target)).run().pipe(Effect.orDie)
    }
    return describe(target, { ...row, stop_requested: true })
  }), { behavior: "immediate" }).pipe(Effect.orDie)
  if (initial.state === "missing") {
    const stopped = yield* ChipMateSessionPromptQueue.stop(target.sessionID, target.messageID)
    if (!stopped) return initial
    const saved = yield* db.select({ id: MessageTable.id }).from(MessageTable)
      .where(and(eq(MessageTable.session_id, target.sessionID), eq(MessageTable.id, target.messageID)))
      .get().pipe(Effect.orDie)
    return status("stopped", !!saved)
  }
  if (initial.state !== "stopping") return initial
  const stopped = yield* ChipMateSessionPromptQueue.stop(target.sessionID, target.messageID)
  if (stopped === "queued") {
    yield* db.update(Receipt).set({ outcome: "stopped" }).where(and(key(target), eq(Receipt.outcome, "running"))).run().pipe(Effect.orDie)
  }
  return stopped ? yield* promptSubmissionStatus(db, target) : initial
})

/**
 * 以已有消息编号保留唯一写入权。HTTP 请求只等待正文与附件提交，执行由服务作用域持有。
 */
export const submitPrompt = Effect.fn("ChipMate.submitPrompt")(function* <A, E, R>(
  db: DB,
  events: Pick<EventV2.Interface, "publishAtomically">,
  scope: Scope.Scope,
  target: Target,
  payload: unknown,
  run: (submission: PromptSubmission) => Effect.Effect<A, E, R>,
  reject: (cause: Cause.Cause<E>) => Effect.Effect<void, never, R>,
) {
  return yield* Effect.uninterruptibleMask((restore) => Effect.gen(function* () {
    const started = performance.now()
    const owner = randomUUID()
    const digest = fingerprint(payload)
    const reply = yield* Deferred.make<Status>()
    active.set(owner, reply)
    const claim = yield* db.transaction(() => Effect.gen(function* () {
      const current = yield* read(db, target.messageID)
      let resumed = false
      if (current) {
        if (current.session_id !== target.sessionID || (current.fingerprint && current.fingerprint !== digest))
          return status("conflict")
        resumed = recoverable(current)
        // 用户已经提出下一问时，不把较早的旧请求插回对话执行队列。
        if (resumed && !(yield* isLatestPrompt(db, target))) return status(current.outcome === "failed" ? "failed" : "interrupted", true)
        if (current.saved && !resumed) return describe(target, current)
        if (!resumed && executing(current)) return active.get(current.owner!) ?? describe(target, current)
      } else {
        const previous = yield* db.select({ id: MessageTable.id }).from(MessageTable)
          .where(eq(MessageTable.id, target.messageID)).get().pipe(Effect.orDie)
        if (previous) return status("conflict")
      }
      const identity = { owner, owner_pid: process.pid, fingerprint: digest, dispatched: false, outcome: "running" as const }
      yield* db.insert(Receipt).values({ message_id: target.messageID, session_id: target.sessionID, ...identity })
        .onConflictDoUpdate({ target: Receipt.message_id, set: identity }).run().pipe(Effect.orDie)
      return { resumed }
    }), { behavior: "immediate" }).pipe(
      Effect.orDie,
      Effect.onExit((exit) => Effect.sync(() => {
        if (!Exit.isSuccess(exit) || !("resumed" in exit.value)) active.delete(owner)
      })),
    )
    const awaitReply = (gate: Deferred.Deferred<Status>) =>
      restore(Deferred.await(gate).pipe(Effect.timeoutOption("12 seconds"), Effect.map(Option.getOrElse(() => status("pending")))))
    if (!("resumed" in claim)) return "state" in claim ? claim : yield* awaitReply(claim)
    if (claim.resumed) yield* Deferred.succeed(reply, status("saved", true))

    const owned = and(key(target), eq(Receipt.owner, owner))
    const update = (outcome: Row["outcome"]) =>
      db.update(Receipt).set({ outcome }).where(and(owned, eq(Receipt.outcome, "running"))).run().pipe(Effect.orDie)
    const submission: PromptSubmission = {
      resumed: claim.resumed,
      claimDispatch: db.update(Receipt).set({ dispatched: true })
        .where(and(owned, eq(Receipt.outcome, "running"), eq(Receipt.saved, true), eq(Receipt.stop_requested, false), eq(Receipt.dispatched, false)))
        .returning({ id: Receipt.message_id }).get().pipe(Effect.orDie, Effect.map(Boolean)),
      commit: (write) => Effect.gen(function* () {
        const stopped = yield* events.publishAtomically(Effect.gen(function* () {
          const existing = yield* db.select({ id: MessageTable.id }).from(MessageTable)
            .where(eq(MessageTable.id, target.messageID)).get().pipe(Effect.orDie)
          if (existing) return yield* Effect.die("同一消息编号已在会话历史中")
          const row = yield* db.update(Receipt).set({ saved: true }).where(and(owned, eq(Receipt.saved, false)))
            .returning({ stop: Receipt.stop_requested }).get().pipe(Effect.orDie)
          if (!row) return yield* Effect.die("普通消息提交所有权已失效")
          yield* write
          return row.stop
        }))
        conversationDiagnostic("prompt-intake", { ...target, elapsed: performance.now() - started, result: "已完整入库" })
        yield* Deferred.succeed(reply, status(stopped ? "stopping" : "saved", true))
      }),
      stopRequested: read(db, target.messageID).pipe(Effect.map((row) => row?.owner === owner && row.stop_requested)),
      stopped: update("stopped").pipe(Effect.tap(() => Effect.sync(() => {
        conversationDiagnostic("prompt-stopped", target)
      })), Effect.asVoid),
    }
    yield* run(submission).pipe(
      Effect.interruptible,
      Effect.onExit((exit) => Effect.gen(function* () {
        const row = yield* read(db, target.messageID)
        if (row?.outcome === "running") {
          yield* update(row.saved && Exit.isSuccess(exit) ? "finished" : "failed")
        }
        yield* Deferred.succeed(reply, yield* promptSubmissionStatus(db, target))
        if (Exit.isFailure(exit) && !Cause.hasInterruptsOnly(exit.cause)) yield* reject(exit.cause)
      }).pipe(Effect.ensuring(Effect.sync(() => { active.delete(owner) })))),
      Effect.exit,
      Effect.forkIn(scope, { startImmediately: true }),
    )
    return yield* awaitReply(reply)
  }))
})
