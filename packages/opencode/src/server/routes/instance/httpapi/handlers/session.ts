import { readActivity } from "@/chipmate/session/side-activity" // chipmate_change
import { Question } from "@/question" // chipmate_change
import { readInheritedBody } from "@/chipmate/session/side-chat-body" // chipmate_change
import { getSnapshot } from "@/chipmate/session/side-chat-history" // chipmate_change
import { readHistoryBody } from "@/chipmate/session/history-body" // chipmate_change
import { aroundInput, inputPage } from "@/chipmate/session/input-directory" // chipmate_change
import { lastUserAgent } from "@/chipmate/session/history-metadata" // chipmate_change
import { runInEditor, canAnswerInEditor, requireEditorClient, canCancelInEditor, editorOwner } from "@/chipmate/editor-ownership" // chipmate_change
import { Image } from "@/image/image" // chipmate_change - classify user image validation defects
import { busyMessage, isBusy } from "@/chipmate/database/sqlite-error" // chipmate_change
import { ProviderStateError } from "@opencode-ai/core/chipmate/diagnostics/errors" // chipmate_change
import { ChipMateSessionHttpApi } from "@/chipmate/server/httpapi/session-fork" // chipmate_change
import { BlockedError as AgentRequirementError } from "@/chipmate/agent-requirements" // chipmate_change
import { ChipMateSessionPromptQueue } from "@/chipmate/session/prompt-queue" // chipmate_change
import { promptSubmissionStatus, stopPromptSubmission, submitPrompt } from "@/chipmate/session/prompt-submission" // chipmate_change
import { acceptCommand } from "@/chipmate/session/command-receipt" // chipmate_change
import { conversationDiagnostic, traceConversationCancel, tracePromptHttp } from "@/chipmate/session/conversation-diagnostics" // chipmate_change
import { CommandConflictError } from "@/chipmate/server/httpapi/command-error" // chipmate_change
import { Database } from "@opencode-ai/core/database/database" // chipmate_change
import { HistoryMigrationMaintenance } from "@/chipmate/history/maintenance" // chipmate_change
import { PermissionV1 } from "@opencode-ai/core/v1/permission"
import { ChipMateViewers } from "@/chipmate/presence/service" // chipmate_change
import { Agent } from "@/agent/agent"
import { SessionV1 } from "@opencode-ai/core/v1/session"
import { EventV2Bridge } from "@/event-v2-bridge"
import { Command } from "@/command"
import { Permission } from "@/permission"
import { SessionShare } from "@/share/session"
import { Session } from "@/session/session"
import { sideChatCutoff, sideChatKey, sideChatSource } from "@/chipmate/session/side-chat" // chipmate_change
import { SessionCompaction } from "@/session/compaction"
import { MessageV2 } from "@/session/message-v2"
import { SessionPrompt } from "@/session/prompt"
import { SessionRevert } from "@/session/revert"
import { SessionRunState } from "@/session/run-state"
import { SessionStatus } from "@/session/status"
import { SessionSummary } from "@/session/summary"
import { Todo } from "@/session/todo"
import { MessageID, PartID, SessionID } from "@/session/schema"
import { NamedError } from "@opencode-ai/core/util/error"
import { Cause, Effect, Option, Schema, Scope } from "effect"
import * as Stream from "effect/Stream"
import { resolve as resolveDirectory } from "@/util/filesystem" // chipmate_change
import { HttpServerRequest, HttpServerResponse } from "effect/unstable/http"
import { HttpApiBuilder, HttpApiError, HttpApiSchema } from "effect/unstable/httpapi"
import { InstanceHttpApi } from "../api"
import {
  CommandPayload,
  DiffQuery,
  ForkPayload,
  InitPayload,
  ListQuery,
  MessagesQuery,
  PermissionResponsePayload,
  PromptPayload,
  RevertPayload,
  ShellPayload,
  SummarizePayload,
  UpdatePayload,
  ViewedPayload, // chipmate_change
} from "../groups/session"
import { PermissionNotFoundError } from "../errors"
import { ConflictError } from "../errors" // chipmate_change
import { InvalidRequestError } from "../errors" // chipmate_change
import * as SessionError from "./session-errors"

const tryParseJson = (text: string) =>
  Effect.try({
    try: () => JSON.parse(text) as unknown,
    catch: () => new HttpApiError.BadRequest({}),
  })

export const sessionHandlers = HttpApiBuilder.group(InstanceHttpApi, "session", (handlers) =>
  Effect.gen(function* () {
    const session = yield* Session.Service
    const shareSvc = yield* SessionShare.Service
    const promptSvc = yield* SessionPrompt.Service
    const revertSvc = yield* SessionRevert.Service
    const compactSvc = yield* SessionCompaction.Service
    const runState = yield* SessionRunState.Service
    const agentSvc = yield* Agent.Service
    const question = yield* Question.Service // chipmate_change
    const permissionSvc = yield* Permission.Service
    const statusSvc = yield* SessionStatus.Service
    const todoSvc = yield* Todo.Service
    const summary = yield* SessionSummary.Service
    const events = yield* EventV2Bridge.Service
    const viewers = yield* ChipMateViewers.Service // chipmate_change
    const scope = yield* Scope.Scope
    const { db } = yield* Database.Service // chipmate_change

    const list = Effect.fn("SessionHttpApi.list")(function* (ctx: { query: typeof ListQuery.Type }) {
      return yield* session.list({
        directory: ctx.query.scope === "project" ? undefined : ctx.query.directory,
        scope: ctx.query.scope,
        path: ctx.query.path,
        roots: ctx.query.roots,
        start: ctx.query.start,
        search: ctx.query.search,
        limit: ctx.query.limit,
      })
    })

    const status = Effect.fn("SessionHttpApi.status")(function* () {
      return Object.fromEntries(yield* statusSvc.list())
    })

    const requireSession = Effect.fn("SessionHttpApi.requireSession")(function* (sessionID: SessionID) {
      return yield* SessionError.mapStorageNotFound(session.get(sessionID))
    })

    const get = Effect.fn("SessionHttpApi.get")(function* (ctx: { params: { sessionID: SessionID } }) {
      return yield* requireSession(ctx.params.sessionID)
    })

    const children = Effect.fn("SessionHttpApi.children")(function* (ctx: { params: { sessionID: SessionID } }) {
      yield* requireSession(ctx.params.sessionID)
      return yield* session.children(ctx.params.sessionID)
    })

    const todo = Effect.fn("SessionHttpApi.todo")(function* (ctx: { params: { sessionID: SessionID } }) {
      yield* requireSession(ctx.params.sessionID)
      return yield* todoSvc.get(ctx.params.sessionID)
    })

    const diff = Effect.fn("SessionHttpApi.diff")(function* (ctx: {
      params: { sessionID: SessionID }
      query: typeof DiffQuery.Type
    }) {
      // chipmate_change start - pass full-content detail query fields through to the summary service
      return yield* summary.diff({
        sessionID: ctx.params.sessionID,
        messageID: ctx.query.messageID,
        full: ctx.query.full,
        file: ctx.query.file,
      })
      // chipmate_change end
    })

    const messages = Effect.fn("SessionHttpApi.messages")(function* (ctx: {
      params: { sessionID: SessionID }
      query: typeof MessagesQuery.Type
    }) {
      if (ctx.query.before && ctx.query.limit === undefined) return yield* new HttpApiError.BadRequest({})
      if (ctx.query.around && (ctx.query.before || !ctx.query.limit || ctx.query.limit > 80)) return yield* new HttpApiError.BadRequest({}) // chipmate_change
      if (ctx.query.before) {
        const before = ctx.query.before
        yield* Effect.try({
          try: () => MessageV2.cursor.decode(before),
          catch: () => new HttpApiError.BadRequest({}),
        })
      }
      yield* requireSession(ctx.params.sessionID)
      if (ctx.query.limit === undefined || ctx.query.limit === 0) {
        return yield* SessionError.mapStorageNotFound(session.messages({ sessionID: ctx.params.sessionID, ownOnly: ctx.query.ownOnly === "true" }))
      }

      const anchor = ctx.query.around ? yield* SessionError.mapStorageNotFound(aroundInput(ctx.params.sessionID, ctx.query.around, ctx.query.limit)) : undefined // chipmate_change
      const page = yield* SessionError.mapStorageNotFound(
        MessageV2.page({
          sessionID: ctx.params.sessionID,
          limit: ctx.query.limit,
          before: anchor ? MessageV2.cursor.encode(anchor) : ctx.query.before, // chipmate_change
          bodyLimit: ctx.query.bodyLimit, // chipmate_change
          ownOnly: ctx.query.ownOnly === "true", // chipmate_change
        }),
      )
      if (!page.cursor) return page.items

      const request = yield* HttpServerRequest.HttpServerRequest
      // toURL() honors the Host + x-forwarded-proto headers, so the Link
      // header echoes the real origin instead of a hard-coded localhost.
      const url = Option.getOrElse(HttpServerRequest.toURL(request), () => new URL(request.url, "http://localhost"))
      url.searchParams.set("limit", ctx.query.limit.toString())
      url.searchParams.delete("around") // chipmate_change
      url.searchParams.set("before", page.cursor)
      return HttpServerResponse.jsonUnsafe(page.items, {
        headers: {
          "Access-Control-Expose-Headers": "Link, X-Next-Cursor",
          Link: `<${url.toString()}>; rel="next"`,
          "X-Next-Cursor": page.cursor,
        },
      })
    })

    const message = Effect.fn("SessionHttpApi.message")(function* (ctx: {
      params: { sessionID: SessionID; messageID: MessageID }
    }) {
      return yield* SessionError.mapStorageNotFound(
        MessageV2.get({ sessionID: ctx.params.sessionID, messageID: ctx.params.messageID }),
      )
    })

    const create = Effect.fn("SessionHttpApi.create")(function* (ctx: { payload?: Session.CreateInput }) {
      HistoryMigrationMaintenance.assertAvailable() // chipmate_change - reject new work while local history maintenance owns the database
      if (ctx.payload?.metadata && sideChatKey in ctx.payload.metadata) return yield* new HttpApiError.BadRequest({}) // chipmate_change
      return yield* shareSvc.create(ctx.payload)
    })

    const createRaw = Effect.fn("SessionHttpApi.createRaw")(function* (ctx: {
      request: HttpServerRequest.HttpServerRequest
    }) {
      const body = yield* Effect.orDie(ctx.request.text)
      if (body.trim().length === 0) return yield* create({})

      const json = yield* tryParseJson(body)
      const decoded = yield* Schema.decodeUnknownEffect(Session.CreateInput)(json).pipe(
        Effect.mapError(() => new HttpApiError.BadRequest({})),
      )
      const payload = decoded
        ? {
            ...decoded,
            permission: decoded.permission ? [...decoded.permission] : undefined,
          }
        : decoded
      return yield* create({ payload })
    })

    const remove = Effect.fn("SessionHttpApi.remove")(function* (ctx: { params: { sessionID: SessionID } }) {
      yield* SessionError.mapStorageNotFound(session.remove(ctx.params.sessionID))
      return true
    })

    const update = Effect.fn("SessionHttpApi.update")(function* (ctx: {
      params: { sessionID: SessionID }
      payload: typeof UpdatePayload.Type
    }) {
      const current = yield* requireSession(ctx.params.sessionID)
      if (ctx.payload.title !== undefined) {
        yield* session.setTitle({ sessionID: ctx.params.sessionID, title: ctx.payload.title })
      }
      if (ctx.payload.metadata !== undefined) {
        yield* session.setMetadata({ sessionID: ctx.params.sessionID, metadata: ctx.payload.metadata })
      }
      if (ctx.payload.permission !== undefined) {
        yield* session.setPermission({
          sessionID: ctx.params.sessionID,
          permission: Permission.merge(current.permission ?? [], ctx.payload.permission),
        })
      }
      if (ctx.payload.time?.archived !== undefined) {
        yield* session.setArchived({ sessionID: ctx.params.sessionID, time: ctx.payload.time.archived })
      }
      return yield* requireSession(ctx.params.sessionID)
    })

    const fork = Effect.fn("SessionHttpApi.fork")(function* (ctx: {
      params: { sessionID: SessionID }
      payload?: typeof ForkPayload.Type
    }) {
      // chipmate_change start - authoritative busy check plus inclusive/idempotent fork fields
      const input = {
        sessionID: ctx.params.sessionID,
        messageID: ctx.payload?.messageID,
        afterMessageID: ctx.payload?.afterMessageID,
        operationID: ctx.payload?.operationID,
      }
      const completed = yield* SessionError.mapFork(Session.findCompletedFork(input))
      if (completed) return completed
      yield* SessionError.mapBusy(runState.assertNotBusy(ctx.params.sessionID))
      return yield* SessionError.mapFork(session.fork(input)).pipe(
        Effect.catchTag("NotFoundError", (error) => SessionError.mapStorageNotFound(Effect.fail(error))),
      )
      // chipmate_change end
    })

    // chipmate_change start - permit a snapshot while the source turn is active
    const sideChat = Effect.fn("SessionHttpApi.sideChat")(function* (ctx: {
      params: { sessionID: SessionID }
      payload: { operationID?: string }
    }) {
      const started = performance.now()
      HistoryMigrationMaintenance.assertAvailable()
      const original = yield* requireSession(ctx.params.sessionID)
      if (original.time.archived) return yield* new InvalidRequestError({ message: "主会话已归档" })
      const input = { sessionID: ctx.params.sessionID, operationID: ctx.payload.operationID ?? crypto.randomUUID(), sideConversation: true } as const
      const completed = yield* SessionError.mapFork(Session.findCompletedFork(input))
      if (completed) return completed
      const side = yield* SessionError.mapFork(session.fork(input)).pipe(
        Effect.catchTag("NotFoundError", (error) => SessionError.mapStorageNotFound(Effect.fail(error))),
      )
      conversationDiagnostic("side-created", {
        operationId: input.operationID, sessionID: side.id, parentSessionID: original.id,
        elapsed: performance.now() - started,
      })
      return side
    })
    // chipmate_change end

    const forkRaw = ChipMateSessionHttpApi.forkRaw(fork) // chipmate_change - carry upstream bodyless full-session fork support

    const abort = Effect.fn("SessionHttpApi.abort")(function* (ctx: { params: { sessionID: SessionID } }) {
      // chipmate_change start - preserve the optional correlation across the host/CLI boundary
      const request = yield* HttpServerRequest.HttpServerRequest
      const { sessionID } = ctx.params
      yield* traceConversationCancel({
        sessionID,
        operationId: request.headers["x-chipmate-cancel-operation"],
        messageID: request.headers["x-chipmate-cancel-message"],
      }, promptSvc.cancel(sessionID))
      // chipmate_change end
      return true
    })

    const init = Effect.fn("SessionHttpApi.init")(function* (ctx: {
      params: { sessionID: SessionID }
      payload: typeof InitPayload.Type
    }) {
      yield* requireSession(ctx.params.sessionID)
      yield* promptSvc
        .command({
          sessionID: ctx.params.sessionID,
          messageID: ctx.payload.messageID,
          model: `${ctx.payload.providerID}/${ctx.payload.modelID}`,
          command: Command.Default.INIT,
          arguments: "",
        })
        .pipe(Effect.mapError(() => new HttpApiError.BadRequest({})))
      return true
    })

    // share/unshare errors aren't all client-induced — storage and network
    // failures from SessionShare are real possibilities. Map to a typed 500
    // (matches the legacy route behavior which routed any failure through
    // ErrorMiddleware → NamedError.Unknown 500) instead of blanket-mapping
    // every failure to a 400 BadRequest.
    const share = Effect.fn("SessionHttpApi.share")(function* (ctx: { params: { sessionID: SessionID } }) {
      yield* requireSession(ctx.params.sessionID)
      yield* shareSvc.share(ctx.params.sessionID).pipe(Effect.mapError(() => new HttpApiError.InternalServerError({})))
      return yield* requireSession(ctx.params.sessionID)
    })

    const unshare = Effect.fn("SessionHttpApi.unshare")(function* (ctx: { params: { sessionID: SessionID } }) {
      yield* requireSession(ctx.params.sessionID)
      yield* shareSvc
        .unshare(ctx.params.sessionID)
        .pipe(Effect.mapError(() => new HttpApiError.InternalServerError({})))
      return yield* requireSession(ctx.params.sessionID)
    })

    const summarize = Effect.fn("SessionHttpApi.summarize")(function* (ctx: {
      params: { sessionID: SessionID }
      payload: typeof SummarizePayload.Type
    }) {
      HistoryMigrationMaintenance.assertAvailable() // chipmate_change
      const defaultAgent = yield* agentSvc.defaultAgent()
      const currentAgent = (yield* lastUserAgent(ctx.params.sessionID)) ?? defaultAgent // chipmate_change
      // chipmate_change start - 精简也占用同一队列，收尾期间的新输入不能加入旧执行器后被遗漏
      const messageID = MessageID.ascending()
      return yield* ChipMateSessionPromptQueue.enqueue(
        ctx.params.sessionID,
        messageID,
        Effect.gen(function* () {
          yield* revertSvc.cleanup(yield* requireSession(ctx.params.sessionID))
          yield* compactSvc.create({
            sessionID: ctx.params.sessionID,
            messageID,
            agent: currentAgent,
            model: { providerID: ctx.payload.providerID, modelID: ctx.payload.modelID },
            auto: ctx.payload.auto ?? false,
          })
          yield* promptSvc.loop({ sessionID: ctx.params.sessionID })
          return true
        }),
        Effect.succeed(false),
        Effect.void,
        {
          stopRequested: Effect.succeed(false),
          stopped: Effect.void,
          stop: runState.cancel(ctx.params.sessionID, false),
        },
      )
      // chipmate_change end
    })

    const prompt = Effect.fn("SessionHttpApi.prompt")(function* (ctx: {
      params: { sessionID: SessionID }
      payload: typeof PromptPayload.Type
    }) {
      HistoryMigrationMaintenance.assertAvailable() // chipmate_change
      yield* requireSession(ctx.params.sessionID)
      const message = yield* promptSvc
        .prompt({ ...ctx.payload, sessionID: ctx.params.sessionID } as unknown as SessionPrompt.PromptInput) // chipmate_change
        .pipe(runInEditor(ctx.params.sessionID, promptSvc.cancel(ctx.params.sessionID))) // chipmate_change
        .pipe(
          // chipmate_change start - reject only typed user image validation defects as request errors
          Effect.catchCause((cause): Effect.Effect<never, HttpApiError.BadRequest | ConflictError> => {
            const error = Cause.squash(cause)
            if (AgentRequirementError.isInstance(error)) {
              return Effect.fail(new ConflictError({ message: error.data.message, resource: "agent-requirements" }))
            }
            if (
              error instanceof Image.InvalidDataUrlError ||
              error instanceof Image.DecodeError ||
              error instanceof Image.SizeError
            )
              return Effect.fail(new HttpApiError.BadRequest({}))
            return Effect.die(error)
          }),
          // chipmate_change end
        )
      return HttpServerResponse.stream(Stream.make(JSON.stringify(message)).pipe(Stream.encodeText), {
        contentType: "application/json",
      })
    })

    const promptAsync = Effect.fn("SessionHttpApi.promptAsync")(function* (ctx: {
      params: { sessionID: SessionID }
      payload: typeof PromptPayload.Type
    }) {
      HistoryMigrationMaintenance.assertAvailable() // chipmate_change
      // chipmate_change start - a side snapshot must finish before accepting input
      const sessionInfo = yield* requireSession(ctx.params.sessionID)
      if (sideChatSource(sessionInfo.metadata) && !sideChatCutoff(sessionInfo.metadata)) {
        return yield* new HttpApiError.BadRequest({})
      }
      // chipmate_change end
      // chipmate_change start - retain legacy 204 and opt in to a proof of complete persistence
      const sessionID = ctx.params.sessionID
      const messageID = ctx.payload.messageID ?? MessageID.ascending()
      const input = { ...ctx.payload, messageID, sessionID } as unknown as SessionPrompt.PromptInput
      const owned = runInEditor(sessionID, promptSvc.cancel(sessionID))
      const reject = (cause: Cause.Cause<unknown>) => Effect.gen(function* () {
        if (Cause.hasInterruptsOnly(cause)) return
        const error = Cause.squash(cause)
        const busy = isBusy(error)
        if (busy) yield* Effect.logWarning("prompt_async database busy", { sessionID })
        if (!busy) yield* Effect.logError("prompt_async failed", { sessionID, cause })
        yield* events.publish(Session.Event.Error, {
          sessionID,
          messageID,
          error: AgentRequirementError.isInstance(error)
            ? error.toObject()
            : busy
              ? new NamedError.Unknown({ message: busyMessage }).toObject()
              : new NamedError.Unknown({ message: ProviderStateError.publicMessage(error) ?? Cause.pretty(cause) }).toObject(),
        })
      }).pipe(Effect.asVoid)
      const request = yield* HttpServerRequest.HttpServerRequest
      if (ctx.payload.messageID) {
        const submit = submitPrompt(db, events, scope, { sessionID, messageID }, ctx.payload,
          (submission) => owned(promptSvc.prompt(input, submission)), reject)
        if (request.headers["x-chipmate-prompt-receipt"] === "1") {
          yield* requireEditorClient()
          const result = yield* submit
          return HttpServerResponse.empty({
            status: 204,
            headers: {
              "x-chipmate-prompt-state": result.state,
              "x-chipmate-prompt-saved": result.saved ? "1" : "0",
            },
          })
        }
        yield* submit.pipe(Effect.catchCause(reject), Effect.forkIn(scope, { startImmediately: true }))
      } else {
        yield* owned(promptSvc.prompt(input)).pipe(Effect.catchCause(reject), Effect.forkIn(scope, { startImmediately: true }))
      }
      // chipmate_change end
      return HttpApiSchema.NoContent.make()
    }, tracePromptHttp) // chipmate_change

    // chipmate_change start
    const promptReceipt = Effect.fn("SessionHttpApi.promptReceipt")(function* (ctx: {
      params: { sessionID: SessionID; messageID: MessageID }
    }) {
      yield* requireSession(ctx.params.sessionID)
      yield* requireEditorClient()
      return yield* promptSubmissionStatus(db, ctx.params)
    })
    const stopPrompt = Effect.fn("SessionHttpApi.stopPromptSubmission")(function* (ctx: {
      params: { sessionID: SessionID; messageID: MessageID }
    }) {
      const request = yield* HttpServerRequest.HttpServerRequest
      yield* requireSession(ctx.params.sessionID)
      if (editorOwner(ctx.params.sessionID)) {
        if (!canCancelInEditor(ctx.params.sessionID, request.headers["x-chipmate-client-id"]))
          return yield* new HttpApiError.BadRequest({})
      } else yield* requireEditorClient()
      return yield* traceConversationCancel({
        ...ctx.params, operationId: request.headers["x-chipmate-cancel-operation"],
      }, stopPromptSubmission(db, ctx.params), (result) => {
        if (result.state === "stopped") return "目标执行已停止"
        if (result.state === "stopping") return "已保存停止意图"
        if (result.state === "finished") return "目标已结束"
        return "未确认目标停止"
      })
    })
    // chipmate_change end

    const command = Effect.fn("SessionHttpApi.command")(function* (ctx: {
      params: { sessionID: SessionID }
      payload: typeof CommandPayload.Type
    }) {
      HistoryMigrationMaintenance.assertAvailable() // chipmate_change
      yield* requireSession(ctx.params.sessionID)
      // chipmate_change start - keep one durable receipt for the entire synchronous command
      const input = { ...ctx.payload, sessionID: ctx.params.sessionID }
      const run = promptSvc.command(input).pipe(runInEditor(input.sessionID, promptSvc.cancel(input.sessionID)))
      if (!input.messageID) return yield* run.pipe(Effect.mapError(() => new HttpApiError.BadRequest({})))
      yield* requireEditorClient()
      return yield* acceptCommand(db, scope, { ...input, messageID: input.messageID }, run).pipe(
        Effect.mapError(({ code }) => {
          if (code === "command_failed") return new HttpApiError.BadRequest({})
          return new CommandConflictError({
            code,
            message: code === "command_id_conflict" ? "同一消息编号已关联其他命令" : "命令结果未确认，请查看原会话",
          })
        }),
      )
      // chipmate_change end
    })

    const shell = Effect.fn("SessionHttpApi.shell")(function* (ctx: {
      params: { sessionID: SessionID }
      payload: typeof ShellPayload.Type
    }) {
      HistoryMigrationMaintenance.assertAvailable() // chipmate_change
      yield* requireSession(ctx.params.sessionID)
      return yield* SessionError.mapBusy(promptSvc.shell({ ...ctx.payload, sessionID: ctx.params.sessionID })).pipe(runInEditor(ctx.params.sessionID, promptSvc.cancel(ctx.params.sessionID))) // chipmate_change
    })

    const revert = Effect.fn("SessionHttpApi.revert")(function* (ctx: {
      params: { sessionID: SessionID }
      payload: typeof RevertPayload.Type
    }) {
      yield* requireSession(ctx.params.sessionID)
      return yield* SessionError.mapBusy(revertSvc.revert({ sessionID: ctx.params.sessionID, ...ctx.payload }))
    })

    const unrevert = Effect.fn("SessionHttpApi.unrevert")(function* (ctx: { params: { sessionID: SessionID } }) {
      yield* requireSession(ctx.params.sessionID)
      return yield* SessionError.mapBusy(revertSvc.unrevert({ sessionID: ctx.params.sessionID }))
    })

    const permissionRespond = Effect.fn("SessionHttpApi.permissionRespond")(function* (ctx: {
      params: { sessionID: SessionID; permissionID: PermissionV1.ID }
      payload: typeof PermissionResponsePayload.Type
    }) {
      yield* requireSession(ctx.params.sessionID)
      // chipmate_change start
      const requested = (yield* permissionSvc.list()).find((item) => item.id === ctx.params.permissionID)
      if (requested && (requested.sessionID !== ctx.params.sessionID || !(yield* canAnswerInEditor(requested.sessionID))))
        return yield* Effect.fail(new PermissionNotFoundError({ requestID: ctx.params.permissionID, message: "审批请求不属于当前窗口" }))
      // chipmate_change end
      yield* permissionSvc.reply({ requestID: ctx.params.permissionID, reply: ctx.payload.response }).pipe(
        Effect.catchTag("Permission.NotFoundError", (error) =>
          Effect.fail(
            new PermissionNotFoundError({
              requestID: String(error.requestID),
              message: `Permission request not found: ${error.requestID}`,
            }),
          ),
        ),
      )
      return true
    })

    const deleteMessage = Effect.fn("SessionHttpApi.deleteMessage")(function* (ctx: {
      params: { sessionID: SessionID; messageID: MessageID }
    }) {
      yield* requireSession(ctx.params.sessionID)
      // chipmate_change start - allow deleting prompts that are queued behind the active turn
      const remove = yield* runState.assertNotBusy(ctx.params.sessionID).pipe(
        Effect.as(true),
        Effect.catchTag("SessionBusyError", () =>
          ChipMateSessionPromptQueue.drop(ctx.params.sessionID, ctx.params.messageID),
        ),
      )
      // A false result means the message is not in the waiting list. It may have
      // already started, or the ID may be stale. Leave the message untouched.
      if (!remove) return false
      // chipmate_change end
      yield* session.removeMessage(ctx.params)
      return true
    })

    const deletePart = Effect.fn("SessionHttpApi.deletePart")(function* (ctx: {
      params: { sessionID: SessionID; messageID: MessageID; partID: PartID }
    }) {
      yield* requireSession(ctx.params.sessionID)
      yield* session.removePart(ctx.params)
      return true
    })

    const updatePart = Effect.fn("SessionHttpApi.updatePart")(function* (ctx: {
      params: { sessionID: SessionID; messageID: MessageID; partID: PartID }
      payload: typeof SessionV1.Part.Type
    }) {
      yield* requireSession(ctx.params.sessionID)
      const payload = ctx.payload as SessionV1.Part
      if (
        payload.id !== ctx.params.partID ||
        payload.messageID !== ctx.params.messageID ||
        payload.sessionID !== ctx.params.sessionID
      ) {
        return yield* new HttpApiError.BadRequest({})
      }
      // chipmate_change start - inherited history is read-only and shares source IDs
      if ((yield* getSnapshot(ctx.params.sessionID)) && !(yield* session.getPart(ctx.params))) {
        return yield* new HttpApiError.BadRequest({})
      }
      // chipmate_change end
      return yield* session.updatePart(payload)
    })

    // chipmate_change start
    const viewed = Effect.fn("SessionHttpApi.viewed")(function* (ctx: { payload: typeof ViewedPayload.Type }) {
      yield* viewers.update(ctx.payload)
      return true
    })
    // chipmate_change end

    return handlers
      .handle("list", list)
      .handle("status", status)
      .handle("get", get)
      .handle("children", children)
      .handle("todo", todo)
      .handle("diff", diff)
      .handle("messages", messages)
      // chipmate_change start
      .handle("inputPage", (ctx) => Effect.gen(function* () {
        const session = yield* requireSession(ctx.params.sessionID)
        const cursor = ctx.query.before
        const before = cursor ? yield* Effect.try({ try: () => MessageV2.cursor.decode(cursor), catch: () => new HttpApiError.BadRequest({}) }) : undefined
        const page = yield* inputPage({ sessionID: session.id, revert: session.revert, before, query: ctx.query.search })
        return { items: page.items, cursor: page.next && MessageV2.cursor.encode(page.next) }
      }))
      // chipmate_change end
      .handle("bodyChunk", (ctx) => SessionError.mapStorageNotFound(
        readHistoryBody({ ...ctx.params, ...ctx.query }).pipe(
          Effect.catchTag("NotFoundError", (error) => readInheritedBody({ ...ctx.params, ...ctx.query }, error)),
        ),
      )) // chipmate_change
      .handle("message", message)
      .handleRaw("create", createRaw)
      .handle("remove", remove)
      .handle("update", update)
      .handleRaw("fork", forkRaw) // chipmate_change - carry upstream bodyless full-session fork support
      // chipmate_change start
      .handle("sideActivity", (ctx) => Effect.gen(function* () {
        const side = yield* requireSession(ctx.params.sessionID)
        const request = yield* HttpServerRequest.HttpServerRequest
        const directory = ctx.query.directory ?? request.headers["x-chipmate-directory"]
        const workspace = ctx.query.workspace ?? request.headers["x-chipmate-workspace"]
        if (!directory || resolveDirectory(directory) !== resolveDirectory(side.directory) ||
            (workspace !== undefined && workspace !== side.workspaceID))
          return yield* new InvalidRequestError({ message: "侧聊与请求工作区不匹配" })
        const activity = yield* readActivity(side, { sessions: session, db, status: statusSvc, permission: permissionSvc, question })
        return activity ?? (yield* new InvalidRequestError({ message: "关联主会话不可访问" }))
      }))
      // chipmate_change end
      .handle("sideChat", sideChat) // chipmate_change
      .handle("abort", abort)
      .handle("init", (ctx) => init(ctx).pipe(runInEditor(ctx.params.sessionID, promptSvc.cancel(ctx.params.sessionID)))) // chipmate_change
      .handle("share", share)
      .handle("unshare", unshare)
      .handle("summarize", (ctx) => summarize(ctx).pipe(runInEditor(ctx.params.sessionID, promptSvc.cancel(ctx.params.sessionID)))) // chipmate_change
      .handle("prompt", prompt)
      .handle("promptAsync", promptAsync)
      .handle("promptSubmission", promptReceipt) // chipmate_change
      .handle("stopPromptSubmission", stopPrompt) // chipmate_change
      .handle("command", command)
      .handle("shell", shell)
      .handle("revert", revert)
      .handle("unrevert", unrevert)
      .handle("permissionRespond", permissionRespond)
      .handle("deleteMessage", deleteMessage)
      .handle("deletePart", deletePart)
      .handle("updatePart", updatePart)
      .handle("viewed", viewed) // chipmate_change
  }),
)
