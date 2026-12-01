import { activityInstance } from "@/chipmate/session/side-activity" // chipmate_change
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { PermissionV1 } from "@opencode-ai/core/v1/permission"
import { Image } from "@/image/image"
import { SessionV1 } from "@opencode-ai/core/v1/session"
import { Cause, Deferred, Effect, Exit, Layer, Context, Scope, Schema } from "effect"
import * as Stream from "effect/Stream"
import { Agent } from "@/agent/agent"
import { Config } from "@/config/config"
import { Permission } from "@/permission"
import { Plugin } from "@/plugin"
import { Snapshot } from "@/snapshot"
import { Session } from "./session"
import { LLM } from "./llm"
import { MessageV2 } from "./message-v2"
import { isOverflow } from "./overflow"
import { RuntimeFlags } from "@/effect/runtime-flags" // chipmate_change - configured output token ceiling
import { PartID } from "./schema"
import type { SessionID } from "./schema"
import { SessionRetry } from "./retry"
import { recoveryBudget } from "@/chipmate/session/recovery" // chipmate_change
import { rateLimitDelay } from "@/chipmate/session/rate-limit" // chipmate_change
import type { ChipMateCompactionStatus } from "@/chipmate/session/compaction-status" // chipmate_change
import { diagnosticErrors } from "@opencode-ai/core/chipmate/diagnostics/redact" // chipmate_change
import { requestDiagnostic, requestErrorMetadata } from "@/chipmate/provider/request-diagnostics" // chipmate_change
import { InstanceState } from "@/effect/instance-state" // chipmate_change
import { SessionStatus } from "./status"
import { SessionSummary } from "./summary"
import type { Provider } from "@/provider/provider"
import { Question } from "@/question"
// chipmate_change start
import { ChipMateSessionProcessor, type ReviewTelemetry } from "@/chipmate/session/processor"
import { ChipMateSessionPromptQueue } from "@/chipmate/session/prompt-queue"
import { PermissionProvenance } from "@/chipmate/permission/provenance" // chipmate_change
import { ChipMateSessionOverflow } from "@/chipmate/session/overflow"
import { ChipMateSessionThinking } from "@/chipmate/session/thinking"
import { ChipMateRoutedModel } from "@/chipmate/session/routed-model"
import { ChipMateResponseMetadata } from "@/chipmate/session/response-metadata"
import { NewAPIBilling } from "@/chipmate/session/new-api-billing"
import { Suggestion } from "@/chipmate/suggestion"
// chipmate_change end
import { errorMessage } from "@/util/error"
import { isRecord } from "@/util/record"
import { EventV2Bridge } from "@/event-v2-bridge"
import { Database } from "@opencode-ai/core/database/database"
import { Usage, type LLMEvent } from "@opencode-ai/llm"

const DOOM_LOOP_THRESHOLD = 3
export type Result = "compact" | "stop" | "continue"

export interface Handle {
  readonly message: SessionV1.Assistant
  readonly updateToolCall: (
    toolCallID: string,
    update: (part: SessionV1.ToolPart) => SessionV1.ToolPart,
  ) => Effect.Effect<SessionV1.ToolPart | undefined>
  // chipmate_change start
  readonly metadata: (
    toolCallID: string,
    input: { title?: string; metadata?: Record<string, any> },
  ) => Effect.Effect<void>
  // chipmate_change end
  readonly completeToolCall: (
    toolCallID: string,
    output: {
      title: string
      metadata: Record<string, any>
      output: string
      attachments?: SessionV1.FilePart[]
    },
  ) => Effect.Effect<void>
  readonly process: (streamInput: LLM.StreamInput) => Effect.Effect<Result>
  readonly compactError?: () => ReturnType<typeof MessageV2.ContextOverflowError.prototype.toObject> | undefined // chipmate_change
}

type Input = {
  assistantMessage: SessionV1.Assistant
  sessionID: SessionID
  model: Provider.Model
  // chipmate_change start
  telemetry?: ReviewTelemetry
  snapshotInitialization?: "wait"
  retryModelRateLimit?: boolean
  compactionRateLimit?: ChipMateCompactionStatus.RateLimit
  billing?: { baseURL: unknown; apiKey: unknown }
  // chipmate_change end
}

export interface Interface {
  readonly create: (input: Input) => Effect.Effect<Handle>
}

type ToolCall = {
  partID: SessionV1.ToolPart["id"]
  messageID: SessionV1.ToolPart["messageID"]
  sessionID: SessionV1.ToolPart["sessionID"]
  done: Deferred.Deferred<void>
}

interface ProcessorContext extends Input {
  toolcalls: Record<string, ToolCall>
  toolmeta: Record<string, { title?: string; metadata?: Record<string, any> }> // chipmate_change
  shouldBreak: boolean
  snapshot: string | undefined
  blocked: boolean
  needsCompaction: boolean
  compactionError: ReturnType<typeof MessageV2.ContextOverflowError.prototype.toObject> | undefined // chipmate_change
  currentText: SessionV1.TextPart | undefined
  reasoningMap: Record<string, SessionV1.ReasoningPart>
  // chipmate_change start
  stepStart: number
  stepStartDate: number | undefined
  stepTimer: ChipMateSessionProcessor.StepTimer
  step: { reasoning: boolean; text: boolean; tool: boolean }
  // chipmate_change end
}

type StreamEvent = LLMEvent

export class Service extends Context.Service<Service, Interface>()("@opencode/SessionProcessor") {}

export const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const session = yield* Session.Service
    const config = yield* Config.Service
    const snapshot = yield* Snapshot.Service
    const agents = yield* Agent.Service
    const llm = yield* LLM.Service
    const permission = yield* Permission.Service
    const plugin = yield* Plugin.Service
    const summary = yield* SessionSummary.Service
    const scope = yield* Scope.Scope
    const status = yield* SessionStatus.Service
    const image = yield* Image.Service
    const events = yield* EventV2Bridge.Service
    const database = yield* Database.Service
    const flags = yield* RuntimeFlags.Service // chipmate_change

    const create = Effect.fn("SessionProcessor.create")(function* (input: Input) {
      // Pre-capture snapshot before the LLM stream starts. The AI SDK
      // may execute tools internally before emitting start-step events,
      // so capturing inside the event handler can be too late.
      // chipmate_change start - pass turn context for slow-snapshot UI/policy handling
      const initialSnapshot = yield* snapshot.track({
        sessionID: input.sessionID,
        messageID: input.assistantMessage.id,
        snapshotInitialization: input.snapshotInitialization,
      })
      // chipmate_change end
      const ctx: ProcessorContext = {
        assistantMessage: input.assistantMessage,
        sessionID: input.sessionID,
        model: input.model,
        toolcalls: {},
        toolmeta: {}, // chipmate_change
        shouldBreak: false,
        snapshot: initialSnapshot,
        blocked: false,
        needsCompaction: false,
        compactionError: undefined, // chipmate_change
        currentText: undefined,
        reasoningMap: {},
        // chipmate_change start
        telemetry: input.telemetry,
        stepStart: 0,
        stepStartDate: undefined,
        stepTimer: {},
        step: { reasoning: false, text: false, tool: false },
        // chipmate_change end
      }
      let aborted = false
      let dismissedReview = false // chipmate_change
      let needsToolFollowup = false // chipmate_change
      const ac = new AbortController() // chipmate_change — abort controller for offline handler
      let attempt = ChipMateSessionProcessor.attempt() // chipmate_change

      // chipmate_change start
      const allowRateLimit = input.assistantMessage.summary ? !!input.compactionRateLimit : input.retryModelRateLimit
      const setStatus = (info: SessionStatus.Info) =>
        input.compactionRateLimit ? Effect.void : status.set(ctx.sessionID, info)
      const parse = (e: unknown) =>
        ChipMateSessionProcessor.parseError(e, {
          providerID: input.model.providerID,
          aborted,
          retryModelRateLimit: allowRateLimit,
        })
      const retryParse = (e: unknown) => {
        const error = parse(e)
        if (e instanceof ChipMateSessionProcessor.IncompleteResponseError)
          return ChipMateSessionProcessor.blockRetry(error)
        if (!ChipMateSessionProcessor.replayable(attempt)) return ChipMateSessionProcessor.blockRetry(error)
        return error
      }
      // chipmate_change end

      const settleToolCall = Effect.fn("SessionProcessor.settleToolCall")(function* (toolCallID: string) {
        const done = ctx.toolcalls[toolCallID]?.done
        delete ctx.toolcalls[toolCallID]
        delete ctx.toolmeta[toolCallID] // chipmate_change
        if (done) yield* Deferred.succeed(done, undefined).pipe(Effect.ignore)
      })

      const readToolCall = Effect.fn("SessionProcessor.readToolCall")(function* (toolCallID: string) {
        const call = ctx.toolcalls[toolCallID]
        if (!call) return undefined
        const part = yield* session.getPart({
          partID: call.partID,
          messageID: call.messageID,
          sessionID: call.sessionID,
        })
        if (!part || part.type !== "tool") {
          delete ctx.toolcalls[toolCallID]
          delete ctx.toolmeta[toolCallID] // chipmate_change
          return undefined
        }
        return { call, part }
      })

      // chipmate_change start - tolerate deleted sessions during subagent cost reconciliation (#6321)
      const reconcile = Effect.fn("SessionProcessor.reconcileCost")(function* () {
        const fresh = yield* MessageV2.get({
          sessionID: ctx.assistantMessage.sessionID,
          messageID: ctx.assistantMessage.id,
        }).pipe(
          Effect.provideService(Database.Service, database),
          Effect.catchTag("NotFoundError", () => Effect.void),
        )
        if (fresh?.info.role !== "assistant") return
        if (fresh.info.cost <= ctx.assistantMessage.cost) return
        ctx.assistantMessage.cost = fresh.info.cost
      })
      // chipmate_change end

      const updateToolCall = Effect.fn("SessionProcessor.updateToolCall")(function* (
        toolCallID: string,
        update: (part: SessionV1.ToolPart) => SessionV1.ToolPart,
      ) {
        const match = yield* readToolCall(toolCallID)
        if (!match) return undefined
        const part = yield* session.updatePart(update(match.part))
        ctx.toolcalls[toolCallID] = {
          ...match.call,
          partID: part.id,
          messageID: part.messageID,
          sessionID: part.sessionID,
        }
        return part
      })

      // chipmate_change start - buffer metadata emitted before tool-call registration
      const metadata = Effect.fn("SessionProcessor.metadata")(function* (
        toolCallID: string,
        input: { title?: string; metadata?: Record<string, any> },
      ) {
        const match = yield* readToolCall(toolCallID)
        // approval provenance is written once during ask() and must survive later tool metadata writes
        if (!match || match.part.state.status !== "running") {
          const prev = ctx.toolmeta[toolCallID]
          ctx.toolmeta[toolCallID] = {
            ...prev,
            ...input,
            metadata: PermissionProvenance.carryApproval(prev?.metadata, input.metadata),
          }
          return
        }
        yield* updateToolCall(toolCallID, (part) => {
          if (part.state.status !== "running") return part
          return {
            ...part,
            state: {
              ...part.state,
              title: input.title ?? part.state.title,
              metadata: PermissionProvenance.carryApproval(part.state.metadata, input.metadata) ?? part.state.metadata,
            },
          }
        })
      })
      // chipmate_change end

      const completeToolCall = Effect.fn("SessionProcessor.completeToolCall")(function* (
        toolCallID: string,
        output: {
          title: string
          metadata: Record<string, any>
          output: string
          attachments?: SessionV1.FilePart[]
        },
      ) {
        const match = yield* readToolCall(toolCallID)
        if (!match || match.part.state.status !== "running") return
        // chipmate_change start - preserve approval provenance recorded during permission checks
        const prior = isRecord(match.part.state.metadata) ? match.part.state.metadata : undefined
        const metadata = PermissionProvenance.carryApproval(prior, output.metadata) ?? output.metadata
        // chipmate_change end
        yield* session.updatePart({
          ...match.part,
          state: {
            status: "completed",
            input: match.part.state.input,
            output: output.output,
            metadata, // chipmate_change - merged to keep approval
            title: output.title,
            time: { start: match.part.state.time.start, end: Date.now() },
            attachments: output.attachments,
          },
        })
        // chipmate_change start - accepted suggest review actions tag following LLM completion telemetry
        if (match.part.tool === "suggest") {
          ctx.telemetry = ChipMateSessionProcessor.suggestionReviewTelemetry(output.metadata) ?? ctx.telemetry
        }
        // chipmate_change end
        yield* settleToolCall(toolCallID)
      })

      const failToolCall = Effect.fn("SessionProcessor.failToolCall")(function* (toolCallID: string, error: unknown) {
        const match = yield* readToolCall(toolCallID)
        if (!match || match.part.state.status !== "running") return false
        yield* session.updatePart({
          ...match.part,
          state: {
            status: "error",
            input: match.part.state.input,
            error: errorMessage(error),
            // chipmate_change start
            metadata: error instanceof PermissionV1.RejectedError || error instanceof PermissionV1.CorrectedError
              ? { ...match.part.state.metadata, endReason: "已拒绝" }
              : error instanceof Question.RejectedError
                ? { ...match.part.state.metadata, endReason: "已取消" }
                : match.part.state.metadata,
            // chipmate_change end
            time: { start: match.part.state.time.start, end: Date.now() },
          },
        })
        // chipmate_change start
        if (
          error instanceof PermissionV1.RejectedError ||
          error instanceof Question.RejectedError ||
          error instanceof Suggestion.DismissedError
        ) {
          // chipmate_change end
          ctx.blocked = ctx.shouldBreak
        }
        yield* settleToolCall(toolCallID)
        return true
      })

      const finishReasoning = Effect.fn("SessionProcessor.finishReasoning")(function* (reasoningID: string) {
        if (!(reasoningID in ctx.reasoningMap)) return
        // oxlint-disable-next-line no-self-assign -- reactivity trigger
        ctx.reasoningMap[reasoningID].text = ctx.reasoningMap[reasoningID].text
        ctx.reasoningMap[reasoningID].time = { ...ctx.reasoningMap[reasoningID].time, end: Date.now() }
        yield* session.updatePart(ctx.reasoningMap[reasoningID])
        delete ctx.reasoningMap[reasoningID]
      })

      const ensureToolCall = Effect.fn("SessionProcessor.ensureToolCall")(function* (input: {
        id: string
        name: string
        providerExecuted?: boolean
      }) {
        const existing = yield* readToolCall(input.id)
        if (existing) {
          if (!input.providerExecuted || existing.part.metadata?.providerExecuted) return existing
          const part = yield* session.updatePart({
            ...existing.part,
            metadata: { ...existing.part.metadata, providerExecuted: true },
          })
          ctx.toolcalls[input.id] = {
            ...existing.call,
            partID: part.id,
            messageID: part.messageID,
            sessionID: part.sessionID,
          }
          return { call: ctx.toolcalls[input.id], part }
        }
        const part = yield* session.updatePart({
          id: PartID.ascending(),
          messageID: ctx.assistantMessage.id,
          sessionID: ctx.assistantMessage.sessionID,
          type: "tool",
          tool: input.name,
          callID: input.id,
          state: { status: "pending", input: {}, raw: "" },
          metadata: { activityInstance, ...(input.providerExecuted ? { providerExecuted: true } : {}) }, // chipmate_change
        } satisfies SessionV1.ToolPart)
        ctx.toolcalls[input.id] = {
          done: yield* Deferred.make<void>(),
          partID: part.id,
          messageID: part.messageID,
          sessionID: part.sessionID,
        }
        return { call: ctx.toolcalls[input.id], part }
      })

      const isFilePart = (value: unknown): value is SessionV1.FilePart => Schema.is(SessionV1.FilePart)(value)

      const toolResultOutput = (
        value: Extract<StreamEvent, { type: "tool-result" }>,
      ): { title: string; metadata: Record<string, any>; output: string; attachments?: SessionV1.FilePart[] } => {
        if (isRecord(value.result.value) && typeof value.result.value.output === "string") {
          return {
            title: typeof value.result.value.title === "string" ? value.result.value.title : value.name,
            metadata: isRecord(value.result.value.metadata) ? value.result.value.metadata : {},
            output: value.result.value.output,
            attachments: Array.isArray(value.result.value.attachments)
              ? value.result.value.attachments.filter(isFilePart)
              : undefined,
          }
        }
        return {
          title: value.name,
          metadata: value.result.type === "json" && isRecord(value.result.value) ? value.result.value : {},
          output:
            typeof value.result.value === "string" ? value.result.value : (JSON.stringify(value.result.value) ?? ""),
        }
      }

      const handleEvent = Effect.fnUntraced(function* (value: StreamEvent) {
        ChipMateSessionProcessor.observe(attempt, value) // chipmate_change
        switch (value.type) {
          case "reasoning-start":
            if (value.id in ctx.reasoningMap) return
            ctx.reasoningMap[value.id] = {
              id: PartID.ascending(),
              messageID: ctx.assistantMessage.id,
              sessionID: ctx.assistantMessage.sessionID,
              type: "reasoning",
              text: "",
              time: { start: Date.now() },
              metadata: value.providerMetadata,
            }
            yield* session.updatePart(ctx.reasoningMap[value.id])
            return

          case "reasoning-delta":
            // Match dev: silently drop orphan deltas (no preceding reasoning-start).
            if (!(value.id in ctx.reasoningMap)) return
            ctx.stepTimer = ChipMateSessionProcessor.observeFirstToken(ctx.stepTimer, value.text, performance.now()) // chipmate_change
            ctx.reasoningMap[value.id].text += value.text
            if (value.text.trim()) ctx.step.reasoning = true // chipmate_change
            if (value.providerMetadata) ctx.reasoningMap[value.id].metadata = value.providerMetadata
            yield* session.updatePartDelta({
              sessionID: ctx.reasoningMap[value.id].sessionID,
              messageID: ctx.reasoningMap[value.id].messageID,
              partID: ctx.reasoningMap[value.id].id,
              field: "text",
              delta: value.text,
            })
            return

          case "reasoning-end":
            if (value.providerMetadata && value.id in ctx.reasoningMap) {
              ctx.reasoningMap[value.id].metadata = value.providerMetadata
            }
            yield* finishReasoning(value.id)
            return

          case "tool-input-start":
            if (ctx.assistantMessage.summary) {
              throw new Error(`Tool call not allowed while generating summary: ${value.name}`)
            }
            // chipmate_change start
            ctx.step.tool = true
            // chipmate_change end
            yield* ensureToolCall(value)
            return

          // chipmate_change start - upstream calls ensureToolCall here, which creates a part when none
          // exists and so resurrects a settled call as pending. Nothing else is needed from these two:
          // tool-call carries the full input, and the v2 runner publishes the input events.
          case "tool-input-delta":
          case "tool-input-end":
            return
          // chipmate_change end

          case "tool-call": {
            if (value.name !== "suggest") needsToolFollowup = true // chipmate_change
            if (ctx.assistantMessage.summary) {
              throw new Error(`Tool call not allowed while generating summary: ${value.name}`)
            }
            ctx.stepTimer = ChipMateSessionProcessor.observeToolStart(ctx.stepTimer, performance.now()) // chipmate_change
            ctx.step.tool = true // chipmate_change
            yield* ensureToolCall(value)
            const input = isRecord(value.input) ? value.input : { value: value.input }
            // chipmate_change start - apply metadata buffered before the running transition
            const meta = ctx.toolmeta[value.id]
            yield* updateToolCall(value.id, (match) => ({
              ...match,
              tool: value.name,
              state:
                match.state.status === "running"
                  ? {
                      ...match.state,
                      input,
                      title: meta?.title ?? match.state.title,
                      metadata: meta?.metadata ?? match.state.metadata,
                    }
                  : {
                      status: "running",
                      input,
                      title: meta?.title,
                      metadata: meta?.metadata,
                      time: { start: Date.now() },
                    },
              metadata: { ...value.providerMetadata, ...(match.metadata?.providerExecuted && { providerExecuted: true }), activityInstance },
            }))
            delete ctx.toolmeta[value.id]
            // chipmate_change end

            const parts = yield* MessageV2.parts(ctx.assistantMessage.id).pipe(
              Effect.provideService(Database.Service, database),
            )
            const recentParts = parts.slice(-DOOM_LOOP_THRESHOLD)

            if (
              recentParts.length !== DOOM_LOOP_THRESHOLD ||
              !recentParts.every(
                (part) =>
                  part.type === "tool" &&
                  part.tool === value.name &&
                  part.state.status !== "pending" &&
                  JSON.stringify(part.state.input) === JSON.stringify(input),
              )
            ) {
              return
            }

            const agent = yield* agents.get(ctx.assistantMessage.agent)
            yield* permission.ask({
              permission: "doom_loop",
              patterns: [value.name],
              sessionID: ctx.assistantMessage.sessionID,
              metadata: { tool: value.name, input },
              always: [value.name],
              ruleset: agent.permission,
            })
            return
          }

          case "tool-result": {
            ctx.stepTimer = ChipMateSessionProcessor.observeToolFinish(ctx.stepTimer, performance.now()) // chipmate_change
            const toolCall = yield* readToolCall(value.id)
            if (!toolCall && value.result.type === "error") return
            if (value.result.type === "error") {
              yield* failToolCall(value.id, value.result.value)
              return
            }
            const rawOutput = toolResultOutput(value)
            // chipmate_change start — send_file delivery attachments (up to 4 MiB raw)
            // must reach mobile byte-for-byte. Base64-encoded images near the cap can
            // exceed the generic 5 MiB normalization limit, causing rewrites or omission
            // after the tool reports success. These attachments are delivery-only; the
            // existing message-v2 filter already strips them from model context.
            const skipNormalization = value.name === "send_file"
            const normalized = yield* Effect.forEach(rawOutput.attachments ?? [], (attachment) =>
              attachment.mime.startsWith("image/") && !skipNormalization
                ? image.normalize(attachment).pipe(
                    Effect.catchIf(
                      (error) => error instanceof Image.ResizerUnavailableError,
                      () => Effect.succeed(attachment),
                    ),
                    Effect.exit,
                  )
                : Effect.succeed(Exit.succeed<SessionV1.FilePart>(attachment)),
            )
            // chipmate_change end
            const omitted = normalized.filter(Exit.isFailure).length
            const attachments = normalized.filter(Exit.isSuccess).map((item) => item.value)
            const output = {
              ...rawOutput,
              output:
                omitted === 0
                  ? rawOutput.output
                  : `${rawOutput.output}\n\n[${omitted} image${omitted === 1 ? "" : "s"} omitted: could not be resized below the image size limit.]`,
              attachments: attachments.length ? attachments : undefined,
            }
            yield* completeToolCall(value.id, output)
            // chipmate_change start - 同一步仍可能有其他已接受的建议或已回答的问题。
            if (value.name === "suggest") {
              if (output.metadata?.dismissed === true) dismissedReview = true
              else needsToolFollowup = true
            }
            // chipmate_change end
            return
          }

          case "tool-error": {
            ctx.stepTimer = ChipMateSessionProcessor.observeToolFinish(ctx.stepTimer, performance.now()) // chipmate_change
            yield* failToolCall(value.id, value.error ?? new Error(value.message))
            return
          }

          case "provider-error":
            throw new Error(value.message)

          case "step-start":
            // chipmate_change start
            ctx.stepStart = performance.now()
            ctx.stepStartDate = Date.now()
            ctx.stepTimer = ChipMateSessionProcessor.startStepPerformance(ctx.stepStart)
            ctx.step = { reasoning: false, text: false, tool: false }
            if (!ctx.snapshot)
              ctx.snapshot = yield* snapshot.track({
                sessionID: ctx.sessionID,
                messageID: ctx.assistantMessage.id,
                snapshotInitialization: input.snapshotInitialization,
              })
            // chipmate_change end
            yield* session.updatePart({
              id: PartID.ascending(),
              messageID: ctx.assistantMessage.id,
              sessionID: ctx.sessionID,
              snapshot: ctx.snapshot,
              type: "step-start",
              time: { start: ctx.stepStartDate }, // chipmate_change
            })
            return

          case "step-finish": {
            // chipmate_change start - retry only terminally incomplete attempts before settlement
            if (
              ChipMateSessionProcessor.replayable({
                finish: attempt.finish,
                text: attempt.text,
                reasoning: attempt.reasoning,
                tool: attempt.tool,
                usage: attempt.usage,
              })
            )
              return yield* Effect.fail(
                new ChipMateSessionProcessor.IncompleteResponseError(
                  ChipMateResponseMetadata.read(value.providerMetadata),
                ),
              )
            // chipmate_change end
            // chipmate_change start - pass turn context for slow-snapshot UI/policy handling
            const completedSnapshot = yield* snapshot.track({
              sessionID: ctx.sessionID,
              messageID: ctx.assistantMessage.id,
              snapshotInitialization: input.snapshotInitialization,
            })
            // chipmate_change end
            yield* Effect.forEach(Object.keys(ctx.reasoningMap), finishReasoning)
            const usage = Session.getUsage({
              model: ctx.model,
              usage: value.usage ?? new Usage({}),
              metadata: value.providerMetadata,
            })
            // chipmate_change start
            const model = ChipMateRoutedModel.readAuto(value.providerMetadata, {
              providerID: ctx.model.providerID,
              modelID: ctx.model.id,
              selected: ctx.assistantMessage.modelID,
            })
            const generationID = ChipMateSessionProcessor.generationID(value.providerMetadata)
            const vercelID = ChipMateResponseMetadata.read(value.providerMetadata)
            const newAPIRequestID = ChipMateResponseMetadata.readNewAPI(value.providerMetadata)
            // chipmate_change end
            // chipmate_change start - guard against finish-step without start-step:
            // ctx.stepStart is 0 until `start-step` fires, which would feed a
            // huge bogus `elapsed` into telemetry. Fall back to now().
            const endDate = Date.now()
            const endTime = performance.now()
            ctx.stepTimer = ChipMateSessionProcessor.finishStepPerformance(ctx.stepTimer, endTime)
            const elapsedMs = Math.round(endTime - (ctx.stepStart || endTime))
            const startDate = ctx.stepStartDate ?? (Number.isFinite(elapsedMs) ? endDate - elapsedMs : endDate)
            const metrics = ChipMateSessionProcessor.computeMetrics({
              providerMetadata: value.providerMetadata,
              tokens: usage.tokens,
              elapsedMs,
              ttftMs: ctx.stepTimer.ttftMs,
              toolElapsedMs: ctx.stepTimer.toolElapsedMs,
            })
            ChipMateSessionProcessor.trackStep({
              sessionID: ctx.sessionID,
              model: ctx.model,
              tokens: usage.tokens,
              cost: usage.cost,
              elapsed: elapsedMs,
              telemetry: ctx.telemetry,
            })
            // chipmate_change end
            ctx.assistantMessage.finish = value.reason
            // chipmate_change start - capture any subagent cost propagated by tool calls during this step (#6321)
            yield* reconcile()
            // chipmate_change end
            ctx.assistantMessage.cost += usage.cost
            ctx.assistantMessage.tokens = usage.tokens
            // chipmate_change start - persist the request identity first, then reconcile the read-only bill off-stream
            const finishPart = {
              id: PartID.ascending(),
              reason: value.reason,
              snapshot: completedSnapshot,
              messageID: ctx.assistantMessage.id,
              sessionID: ctx.assistantMessage.sessionID,
              type: "step-finish",
              time: { start: startDate, end: endDate, elapsed: elapsedMs }, // chipmate_change
              ...(model ? { model } : {}), // chipmate_change
              ...(generationID ? { generationID } : {}), // chipmate_change
              ...(vercelID ? { vercelID } : {}), // chipmate_change
              ...(metrics ? { metrics } : {}), // chipmate_change
              tokens: usage.tokens,
              cost: usage.cost,
            } satisfies SessionV1.StepFinishPart
            if (!newAPIRequestID) yield* session.updatePart(finishPart)
            if (newAPIRequestID) {
              const target = NewAPIBilling.target({
                baseURL: input.billing?.baseURL ?? ctx.model.api.url,
                apiKey: input.billing?.apiKey,
              })
              const billing =
                typeof target === "string"
                  ? ({
                      status: "unavailable",
                      source: "new-api-log",
                      requestID: newAPIRequestID,
                      reason: target,
                    } as const)
                  : ({ status: "pending", source: "new-api-log", requestID: newAPIRequestID } as const)
              const billedPart = { ...finishPart, billing }
              yield* session.updatePart(billedPart)
              if (billing.status === "pending" && typeof target !== "string")
                yield* Effect.tryPromise({
                  try: () =>
                    NewAPIBilling.settleOnce({
                      target,
                      requestID: billing.requestID,
                      modelNames: [ctx.model.id, ctx.model.api.id, ctx.assistantMessage.modelID, model?.modelID ?? ""],
                      startedAt: startDate,
                      completedAt: endDate,
                    }),
                  catch: () =>
                    ({
                      status: "unavailable",
                      source: "new-api-log",
                      requestID: billing.requestID,
                      reason: "network",
                    }) as const,
                }).pipe(
                  Effect.flatMap((settled) => session.updatePart({ ...billedPart, billing: settled })),
                  Effect.ignore,
                  Effect.forkIn(scope),
                )
            }
            // chipmate_change end
            // chipmate_change start - surface output limit stops, with a stronger message for reasoning-only stops
            const warn = ChipMateSessionProcessor.lengthWarning({ msg: ctx.assistantMessage, step: ctx.step })
            if (warn) {
              yield* session.updatePart({
                id: PartID.ascending(),
                messageID: ctx.assistantMessage.id,
                sessionID: ctx.assistantMessage.sessionID,
                type: "text",
                text: warn,
                ignored: true,
              })
            }
            const providerError = ChipMateSessionProcessor.providerFinishError(ctx.assistantMessage)
            if (providerError) {
              yield* events.publish(Session.Event.Error, {
                sessionID: ctx.assistantMessage.sessionID,
                messageID: ctx.assistantMessage.parentID, // chipmate_change
                error: providerError,
              })
              yield* setStatus({ type: "idle" })
            }
            // chipmate_change end
            yield* session.updateMessage(ctx.assistantMessage)
            if (ctx.snapshot) {
              const patch = yield* snapshot.patch(ctx.snapshot)
              if (patch.files.length) {
                yield* session.updatePart({
                  id: PartID.ascending(),
                  messageID: ctx.assistantMessage.id,
                  sessionID: ctx.sessionID,
                  type: "patch",
                  hash: patch.hash,
                  files: patch.files,
                })
              }
              ctx.snapshot = undefined
            }
            yield* summary
              .summarize({
                sessionID: ctx.sessionID,
                messageID: ctx.assistantMessage.parentID,
              })
              .pipe(Effect.ignore, Effect.forkIn(scope))
            if (
              !ctx.assistantMessage.summary &&
              // chipmate_change start
              isOverflow({
                cfg: yield* config.get(),
                tokens: usage.tokens,
                model: ctx.model,
                outputTokenMax: flags.outputTokenMax,
              })
              // chipmate_change end
            ) {
              ctx.needsCompaction = true
              // chipmate_change start
              ctx.compactionError = new MessageV2.ContextOverflowError({
                message: "Input exceeds context window of this model",
              }).toObject()
              // chipmate_change end
            }
            return
          }

          case "text-start":
            ctx.currentText = {
              id: PartID.ascending(),
              messageID: ctx.assistantMessage.id,
              sessionID: ctx.assistantMessage.sessionID,
              type: "text",
              text: "",
              time: { start: Date.now() },
              metadata: value.providerMetadata,
            }
            yield* session.updatePart(ctx.currentText)
            return

          case "text-delta":
            if (!ctx.currentText) return
            ctx.stepTimer = ChipMateSessionProcessor.observeFirstToken(ctx.stepTimer, value.text, performance.now()) // chipmate_change
            ctx.currentText.text += value.text
            if (value.text.trim()) ctx.step.text = true // chipmate_change
            if (value.providerMetadata) ctx.currentText.metadata = value.providerMetadata
            yield* session.updatePartDelta({
              sessionID: ctx.currentText.sessionID,
              messageID: ctx.currentText.messageID,
              partID: ctx.currentText.id,
              field: "text",
              delta: value.text,
            })
            return

          case "text-end":
            if (!ctx.currentText) return
            // oxlint-disable-next-line no-self-assign -- reactivity trigger
            ctx.currentText.text = ctx.currentText.text
            ctx.currentText.text = (yield* plugin.trigger(
              "experimental.text.complete",
              {
                sessionID: ctx.sessionID,
                messageID: ctx.assistantMessage.id,
                partID: ctx.currentText.id,
              },
              { text: ctx.currentText.text },
            )).text
            if (ctx.currentText.text.trim()) {
              attempt.text = true // chipmate_change
              ctx.step.text = true
            } // chipmate_change
            {
              const end = Date.now()
              ctx.currentText.time = { start: ctx.currentText.time?.start ?? end, end }
            }
            if (value.providerMetadata) ctx.currentText.metadata = value.providerMetadata
            yield* session.updatePart(ctx.currentText)
            ctx.currentText = undefined
            return

          case "finish":
            return
        }
      })

      const cleanup = Effect.fn("SessionProcessor.cleanup")(function* () {
        if (ctx.snapshot) {
          const patch = yield* snapshot.patch(ctx.snapshot)
          if (patch.files.length) {
            yield* session.updatePart({
              id: PartID.ascending(),
              messageID: ctx.assistantMessage.id,
              sessionID: ctx.sessionID,
              type: "patch",
              hash: patch.hash,
              files: patch.files,
            })
          }
          ctx.snapshot = undefined
        }

        if (ctx.currentText) {
          const end = Date.now()
          ctx.currentText.time = { start: ctx.currentText.time?.start ?? end, end }
          yield* session.updatePart(ctx.currentText)
          ctx.currentText = undefined
        }

        for (const part of Object.values(ctx.reasoningMap)) {
          const end = Date.now()
          yield* session.updatePart({
            ...part,
            time: { start: part.time.start ?? end, end },
          })
        }
        ctx.reasoningMap = {}

        yield* Effect.forEach(
          Object.values(ctx.toolcalls),
          (call) => Deferred.await(call.done).pipe(Effect.timeout("250 millis"), Effect.ignore),
          { concurrency: "unbounded" },
        )

        for (const toolCallID of Object.keys(ctx.toolcalls)) {
          const match = yield* readToolCall(toolCallID)
          if (!match) continue
          const part = match.part
          const end = Date.now()
          const metadata = "metadata" in part.state && isRecord(part.state.metadata) ? part.state.metadata : {}
          yield* session.updatePart({
            ...part,
            state: {
              ...part.state,
              status: "error",
              error: "Tool execution aborted",
              metadata: { ...metadata, interrupted: true },
              time: { start: "time" in part.state ? part.state.time.start : end, end },
            },
          })
        }
        ctx.toolcalls = {}
        ctx.toolmeta = {} // chipmate_change
        // chipmate_change start - read parts through the upstream Effect database
        ChipMateSessionProcessor.guardEmptyToolCalls(
          ctx.assistantMessage,
          yield* MessageV2.parts(ctx.assistantMessage.id).pipe(Effect.provideService(Database.Service, database)),
        )
        // chipmate_change end
        ctx.assistantMessage.time.completed = Date.now()
        // chipmate_change start - reconcile cost with any subagent propagation written during tool calls (#6321)
        yield* reconcile()
        // chipmate_change end
        yield* session.updateMessage(ctx.assistantMessage)
      })

      const halt = Effect.fn("SessionProcessor.halt")(function* (e: unknown) {
        // chipmate_change start - internal preflight signal, not a provider error
        if (e instanceof ChipMateSessionOverflow.PreflightError) {
          if ((yield* config.get()).compaction?.auto === false) {
            const error = new MessageV2.ContextOverflowError({
              message: "上下文空间不足，请精简会话或减少输出预算后重试。",
            }).toObject()
            ctx.assistantMessage.error = error
            ctx.assistantMessage.finish = "error"
            yield* events.publish(Session.Event.Error, {
              sessionID: ctx.sessionID,
              messageID: ctx.assistantMessage.parentID,
              error,
            })
            yield* setStatus({ type: "idle" })
            return
          }
          ctx.needsCompaction = true
          return
        }
        // chipmate_change end
        yield* Effect.logError("process", {
          "session.id": input.sessionID,
          messageID: input.assistantMessage.id,
          // chipmate_change start
          ...requestErrorMetadata(e), // chipmate_change - 原始异常已在传输层使用当前请求凭据脱敏，此处只关联编号
          details: requestErrorMetadata(e)
            ? undefined
            : diagnosticErrors(e, [], globalThis.process.env.CHIPMATE_DIAGNOSTICS_SALT), // chipmate_change
          // chipmate_change end
        })
        // chipmate_change start
        const parsed = parse(e) // chipmate_change
        const error =
          MessageV2.APIError.isInstance(parsed) && !ChipMateSessionProcessor.replayable(attempt)
            ? ChipMateSessionProcessor.blockRetry(parsed)
            : parsed // chipmate_change
        // chipmate_change end
        // chipmate_change start
        if (e instanceof ChipMateSessionProcessor.IncompleteResponseError) ctx.assistantMessage.finish = "unknown"
        ctx.compactionError = MessageV2.ContextOverflowError.isInstance(error) ? error : ctx.compactionError
        // chipmate_change end
        if (MessageV2.ContextOverflowError.isInstance(error)) {
          // respect compaction.auto === false by surfacing overflow as a hard error instead of auto-compacting
          if ((yield* config.get()).compaction?.auto === false && !ctx.assistantMessage.summary) {
            ctx.assistantMessage.error = error
            ctx.assistantMessage.finish = "error"
            // chipmate_change start - 保留产生错误的请求关联。
            yield* events.publish(Session.Event.Error, {
              sessionID: ctx.sessionID,
              messageID: ctx.assistantMessage.parentID,
              error,
            })
            // chipmate_change end
            yield* setStatus({ type: "idle" }) // chipmate_change
            return
          }
          ctx.needsCompaction = true
          // chipmate_change start - 精简恢复中的错误仍属于原请求。
          yield* events.publish(Session.Event.Error, {
            sessionID: ctx.sessionID,
            messageID: ctx.assistantMessage.parentID,
            error,
          })
          // chipmate_change end
          return
        }
        ctx.assistantMessage.error = error
        yield* events.publish(Session.Event.Error, {
          sessionID: ctx.assistantMessage.sessionID,
          messageID: ctx.assistantMessage.parentID, // chipmate_change
          error: ctx.assistantMessage.error,
        })
        yield* setStatus({ type: "idle" }) // chipmate_change
      })

      // chipmate_change start
      const output = {
        compactError: () => ctx.compactionError,
      }
      // chipmate_change end

      const process = Effect.fn("SessionProcessor.process")(function* (streamInput: LLM.StreamInput) {
        yield* Effect.logInfo("process", {
          "session.id": input.sessionID,
          messageID: input.assistantMessage.id,
        })
        // chipmate_change start - a deleted session cannot accept EventV2 writes under core FK enforcement
        const exists = yield* session.get(ctx.sessionID).pipe(
          Effect.as(true),
          Effect.catchTag("NotFoundError", () => Effect.succeed(false)),
        )
        if (!exists) return "stop"
        // chipmate_change end
        ctx.needsCompaction = false
        ctx.compactionError = undefined // chipmate_change
        const cfg = yield* config.get() // chipmate_change
        ctx.shouldBreak = cfg.experimental?.continue_loop_on_deny !== true

        return yield* Effect.gen(function* () {
          // chipmate_change start - publish retry state consistently for provider and empty-response retries
          const continuous = allowRateLimit && !streamInput.runtimeToolCall
          let requests = 0
          const bytes = Buffer.byteLength(JSON.stringify(streamInput.messages))
          const budget = recoveryBudget({ bytes, summary: ctx.assistantMessage.summary })
          const operationId = crypto.randomUUID()
          const diagnosticContext = {
            operationId,
            sessionID: ctx.sessionID,
            messageID: ctx.assistantMessage.id,
            providerID: ctx.model.providerID,
            modelID: ctx.model.id,
            directory: (yield* InstanceState.context).directory,
          }
          let failure: unknown
          const baseline = new Set<string>()
          const setRetry = (info: {
            attempt: number
            message: string
            action?: SessionRetry.Retryable["action"]
            next: number
            rateLimited?: boolean
          }) => {
            const number = continuous ? requests : info.attempt
            const diagnostic = Effect.sync(() =>
              requestDiagnostic("模型请求准备重试", {
                ...diagnosticContext,
                attempt: number,
                ...(info.rateLimited ? { category: "请求限流" } : { limit: budget.limit }),
                duration: Math.max(0, info.next - Date.now()),
                result: "等待重试",
              }),
            )
            return diagnostic.pipe(
              Effect.andThen(
                input.compactionRateLimit && info.rateLimited
                  ? input.compactionRateLimit(ctx.assistantMessage.id, info.next)
                  : setStatus({
                      type: "retry",
                      attempt: number,
                      message: info.message,
                      action: info.action,
                      next: info.next,
                    }),
              ),
            )
          }

          const request = () =>
            Effect.gen(function* () {
              ctx.currentText = undefined
              ctx.reasoningMap = {}
              ctx.stepTimer = {}
              yield* (input.compactionRateLimit?.(ctx.assistantMessage.id) ?? setStatus({ type: "busy" }))
              ctx.step = { reasoning: false, text: false, tool: false }
              requests++
              // chipmate_change start - recover DeepSeek V4 think tags emitted as ordinary content
              const stream = ChipMateSessionThinking.stream(
                llm.stream({
                  ...streamInput,
                  retryModelRateLimit: continuous,
                  diagnostic: {
                    operationId,
                    attempt: continuous ? requests : budget.used + 1,
                    limit: budget.limit,
                    messageID: ctx.assistantMessage.id,
                    parentID: ctx.assistantMessage.parentID, // chipmate_change
                  },
                  preflight: !ctx.assistantMessage.summary,
                }),
                ctx.model,
              )
              // chipmate_change end

              yield* stream.pipe(
                Stream.tap((event) => handleEvent(event)),
                Stream.takeUntil(() => ctx.needsCompaction),
                Stream.runDrain,
              )
            }).pipe(
              Effect.onInterrupt(() =>
                Effect.gen(function* () {
                  aborted = true
                  ac.abort() // chipmate_change — also abort offline handler
                  if (!input.compactionRateLimit && !ctx.assistantMessage.error) { // chipmate_change
                    yield* halt(new DOMException("Aborted", "AbortError"))
                  }
                }),
              ),
              Effect.catchCauseIf(
                (cause) => !Cause.hasInterruptsOnly(cause),
                (cause) => Effect.fail(Cause.squash(cause)),
              ),
              Effect.retry(
                SessionRetry.policy({
                  provider: input.model.providerID,
                  parse: retryParse,
                  budget, // chipmate_change - one budget shared with incomplete-response recovery
                  rateLimitDelay: continuous ? rateLimitDelay : undefined, // chipmate_change
                  ...ChipMateSessionProcessor.retryOpts({
                    sessionID: ctx.sessionID,
                    abort: ac.signal,
                    set: status.set,
                    bytes,
                    summary: ctx.assistantMessage.summary,
                  }),
                  // chipmate_change start - clear unfinished parts before replaying a limited request
                  set: (info) => {
                    if (!info.rateLimited) return setRetry(info)
                    return discard(baseline).pipe(
                      Effect.andThen(Effect.sync(() => {
                        attempt = ChipMateSessionProcessor.attempt()
                      })),
                      Effect.andThen(setRetry(info)),
                    )
                  },
                  // chipmate_change end
                }),
              ),
              Effect.catch((error) =>
                ChipMateSessionProcessor.compact({
                  error: retryParse(error),
                  bytes,
                  auto: cfg.compaction?.auto !== false,
                })
                  ? Effect.fail(new ChipMateSessionOverflow.PreflightError())
                  : Effect.fail(error),
              ),
            )

          const discard = Effect.fn("SessionProcessor.discardIncomplete")(function* (baseline: Set<string>) {
            yield* Effect.forEach(
              Object.values(ctx.toolcalls),
              (call) => Deferred.succeed(call.done, undefined).pipe(Effect.ignore),
              { concurrency: "unbounded" },
            )
            const parts = yield* MessageV2.parts(ctx.assistantMessage.id).pipe(
              Effect.provideService(Database.Service, database),
            )
            yield* Effect.forEach(
              parts.filter((part) => !baseline.has(part.id)),
              (part) =>
                session.removePart({ sessionID: ctx.sessionID, messageID: ctx.assistantMessage.id, partID: part.id }),
              { concurrency: 1 },
            )
            ctx.currentText = undefined
            ctx.reasoningMap = {}
            ctx.toolcalls = {}
            ctx.toolmeta = {}
            ctx.assistantMessage.finish = undefined
          })

          const recover = () => {
            return ChipMateSessionProcessor.recover({
              budget, // chipmate_change - 空响应与传输恢复共用预算
              run: Effect.fn("SessionProcessor.incompleteAttempt")(function* () {
                baseline.clear()
                for (const part of yield* MessageV2.parts(ctx.assistantMessage.id).pipe(
                  Effect.provideService(Database.Service, database),
                ))
                  baseline.add(part.id)
                attempt = ChipMateSessionProcessor.attempt()
                yield* request()
              }),
              replayable: () =>
                ChipMateSessionProcessor.replayable({
                  finish: attempt.finish,
                  text: attempt.text,
                  reasoning: attempt.reasoning,
                  tool: attempt.tool,
                  usage: attempt.usage,
                }),
              discard: () => discard(baseline),
              set: setRetry,
            })
          }

          // chipmate_change start - 等待期间的取消和最终结果也必须可关联、可导出
          yield* recover().pipe(
            Effect.tapError((error) =>
              Effect.sync(() => {
                failure = error
              }),
            ),
            Effect.catch(halt),
            Effect.onInterrupt(() =>
              Effect.gen(function* () {
                aborted = true
                ac.abort()
                // 等待重试时当前请求已结束，由这里记录取消终态。
                if (continuous && !input.compactionRateLimit && !ctx.assistantMessage.error) {
                  yield* halt(new DOMException("Aborted", "AbortError"))
                }
              }),
            ),
            Effect.ensuring(cleanup()),
            Effect.ensuring(
              Effect.sync(() => {
                const error = ctx.assistantMessage.error
                requestDiagnostic("模型逻辑请求结束", {
                  ...diagnosticContext,
                  ...requestErrorMetadata(failure),
                  used: budget.used,
                  limit: budget.limit,
                  result: aborted ? "取消" : error ? "失败" : ctx.needsCompaction ? "转入压缩" : "完成",
                  reason: aborted
                    ? "用户取消或会话结束"
                    : MessageV2.APIError.isInstance(error)
                      ? (error.data.metadata?.retryBlocked ??
                        (budget.used >= budget.limit ? "重试预算已用尽" : "不可自动恢复"))
                      : undefined,
                })
              }),
            ),
          )
          // chipmate_change end

          if (ctx.needsCompaction) return "compact"
          if (ctx.blocked || ctx.assistantMessage.error) return "stop"
          // chipmate_change start
          if (dismissedReview && !needsToolFollowup && (ctx.shouldBreak || ChipMateSessionPromptQueue.hasWaitingInput(ctx.sessionID))) {
            return "stop"
          }
          // chipmate_change end
          return "continue"
        })
      })

      return {
        get message() {
          return ctx.assistantMessage
        },
        updateToolCall,
        metadata, // chipmate_change
        completeToolCall,
        ...output, // chipmate_change
        process,
      } satisfies Handle
    })

    return Service.of({ create })
  }),
)

export const node = LayerNode.make({
  service: Service,
  layer: layer,
  deps: [
    Session.node,
    Config.node,
    Snapshot.node,
    Agent.node,
    LLM.node,
    Permission.node,
    Plugin.node,
    SessionSummary.node,
    SessionStatus.node,
    Image.node,
    EventV2Bridge.node,
    Database.node,
    RuntimeFlags.node, // chipmate_change
  ],
})

export * as SessionProcessor from "./processor"
