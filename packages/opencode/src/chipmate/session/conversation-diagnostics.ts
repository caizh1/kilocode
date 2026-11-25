import { anonymous } from "@opencode-ai/core/chipmate/diagnostics/redact"
import * as Log from "@opencode-ai/core/util/log"
import { capture } from "@/chipmate/instance"
import { Effect, Exit } from "effect"

const log = Log.create({ service: "conversation.cli" })

export function traceConversationCancel<A, E, R>(
  input: { sessionID: string; operationId?: string; messageID?: string },
  run: Effect.Effect<A, E, R>,
) {
  const id = (value?: string) => value && /^[a-zA-Z0-9_:-]{1,100}$/.test(value) ? value : undefined
  const target = { sessionID: input.sessionID, operationId: id(input.operationId), messageID: id(input.messageID) }
  return Effect.sync(() => conversationDiagnostic("cli-cancel-received", target)).pipe(
    Effect.andThen(run),
    Effect.onExit((exit) => Effect.sync(() => conversationDiagnostic("cli-cancel-result", {
      ...target, result: Exit.isSuccess(exit) ? "已完成后端取消处理" : "后端取消未完成",
    }))),
  )
}

export function conversationDiagnostic(stage: string, input: {
  sessionID: string
  messageID?: string
  parentID?: string
  resultMessageID?: string
  requestId?: string
  operationId?: string
  rootSessionID?: string
  parentSessionID?: string
  directory?: string
  elapsed?: number
  count?: number
  partCount?: number
  attempt?: number
  hasText?: boolean
  role?: "user" | "assistant"
  result?: string
}) {
  const salt = process.env.CHIPMATE_DIAGNOSTICS_SALT
  if (!salt) return
  const hash = (id?: string) => id ? anonymous(id, salt) : undefined
  const directory = input.directory ?? capture()?.directory ?? process.env.CHIPMATE_DIAGNOSTICS_WORKSPACE
  log.info("对话诊断", {
    stage, workspaceId: hash(directory),
    sessionID: hash(input.sessionID), messageID: hash(input.messageID), parentID: hash(input.parentID),
    resultMessageID: hash(input.resultMessageID),
    requestId: hash(input.requestId), operationId: hash(input.operationId),
    rootSessionID: hash(input.rootSessionID), parentSessionID: hash(input.parentSessionID),
    elapsed: input.elapsed === undefined ? undefined : Math.round(input.elapsed),
    count: input.count, partCount: input.partCount, attempt: input.attempt, hasText: input.hasText, role: input.role, result: input.result,
  })
}
