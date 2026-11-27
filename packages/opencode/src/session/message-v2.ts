import { conversationDiagnostic } from "@/chipmate/session/conversation-diagnostics" // chipmate_change
import * as SideHistory from "@/chipmate/session/side-chat-history" // chipmate_change
import { readHistoryParts, type HistoryParts } from "@/chipmate/session/history-body" // chipmate_change
import { readContextPage, type ContextMarker } from "@/chipmate/session/context-page" // chipmate_change
import { colleagueSession, importedColleagueMessage } from "@/chipmate/session/colleague-history" // chipmate_change
import { resolveStoredPart } from "@/chipmate/storage/resource" // chipmate_change
import { SessionID, MessageID } from "./schema"
import { SessionV1 } from "@opencode-ai/core/v1/session"
import { ProviderV2 } from "@opencode-ai/core/provider"
import {
  APIError,
  AbortedError,
  Assistant,
  AuthError,
  CompactionPart,
  ContextOverflowError,
  Info,
  OutputLengthError,
  Part,
  SubtaskPart,
  User,
  WithParts,
} from "@opencode-ai/core/v1/session"

export { EditorContext } from "@/chipmate/editor-context" // chipmate_change
import { NamedError } from "@opencode-ai/core/util/error"
import { APICallError, convertToModelMessages, LoadAPIKeyError, type ModelMessage, type UIMessage } from "ai"
import { Database } from "@opencode-ai/core/database/database"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { NotFoundError } from "@/storage/storage"
import { and } from "drizzle-orm"
import { desc } from "drizzle-orm"
import { eq } from "drizzle-orm"
import { lt } from "drizzle-orm"
import { or } from "drizzle-orm"
import { MessageTable, PartTable, SessionTable } from "@opencode-ai/core/session/sql"
import { ProviderError } from "@/provider/error"
import { iife } from "@/util/iife"
import { errorMessage } from "@/util/error"
import { isMedia } from "@/util/media"
import type { SystemError } from "bun"
import type { Provider } from "@/provider/provider"
import { Snapshot } from "@/snapshot" // chipmate_change
import { SessionNetwork } from "./network" // chipmate_change
import { CodexAuthExpiredError } from "@/chipmate/provider/codex-refresh" // chipmate_change
import { ChipMateSessionMessageOrder } from "@/chipmate/session/message-order" // chipmate_change
import { ChipMateSessionMessageInfo } from "@/chipmate/session/message-info" // chipmate_change
import { ChipMatePartLifecycle } from "@/chipmate/session/part-lifecycle" // chipmate_change
import * as TextStream from "@/chipmate/text-stream" // chipmate_change
import { Effect, Schema } from "effect"

/** Error shape thrown by Bun's fetch() when gzip/br decompression fails mid-stream */
interface FetchDecompressionError extends Error {
  code: "ZlibError"
  errno: number
  path: string
}

export const SYNTHETIC_ATTACHMENT_PROMPT = "Attached media from tool result:"
export { isMedia }

// chipmate_change - upstream moved these message/part types to SessionV1; re-export them so the
// existing MessageV2.<Type> call sites keep resolving.
export {
  APIError,
  AbortedError,
  AgentPartInput,
  Assistant,
  CompactionPart,
  ContextOverflowError,
  FilePart,
  FilePartInput,
  Info,
  Part,
  ReasoningPart,
  StepFinishPart,
  StepStartPart,
  StructuredOutputError,
  SubtaskPart,
  SubtaskPartInput,
  TextPart,
  TextPartInput,
  ToolPart,
  User,
  WithParts,
} from "@opencode-ai/core/v1/session"

function truncateToolOutput(text: string, maxChars?: number) {
  if (!maxChars || text.length <= maxChars) return text
  // chipmate_change start - avoid persisting malformed Unicode in compacted tool output
  const sliced = TextStream.safeSlice(text, maxChars)
  const omitted = text.length - sliced.length
  return `${sliced}\n[Tool output truncated for compaction: omitted ${omitted} chars]`
  // chipmate_change end
}

export const Event = {
  Updated: SessionV1.Event.MessageUpdated,
  Removed: SessionV1.Event.MessageRemoved,
  PartUpdated: SessionV1.Event.PartUpdated,
  PartDelta: SessionV1.Event.PartDelta,
  PartRemoved: SessionV1.Event.PartRemoved,
}

const Cursor = Schema.Struct({
  id: MessageID,
  origin: Schema.optional(Schema.Literals(["local", "inherited"])), // chipmate_change
  time: Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0)),
})
type Cursor = typeof Cursor.Type

const decodeCursor = Schema.decodeUnknownSync(Cursor)

export const cursor = {
  encode(input: Cursor) {
    return Buffer.from(JSON.stringify(input)).toString("base64url")
  },
  decode(input: string) {
    return decodeCursor(JSON.parse(Buffer.from(input, "base64url").toString("utf8")))
  },
}

// chipmate_change start - strip bloated metadata fields from stored parts to prevent multi-MB payloads
// This handles both legacy data that was stored with full file contents and keeps the API response lean.
function stripPatch(value: unknown) {
  if (typeof value !== "string") return undefined
  if (Buffer.byteLength(value) > Snapshot.MAX_DIFF_SIZE) return undefined
  return value
}

function withPatch(value: unknown) {
  const kept = stripPatch(value)
  return kept ? { patch: kept } : {}
}

export function stripPartMetadata(part: Part): Part {
  // chipmate_change - exported for testing
  if (part.type !== "tool") return part
  const { state } = part
  if (state.status !== "completed" && state.status !== "running") return part
  const meta = state.metadata
  if (!meta) return part

  let changed = false
  let next = meta

  if (meta.diff !== undefined) {
    const { diff, ...rest } = next
    next = rest
    changed = true
  }

  // Strip edit/write tool filediff.before/after (full file contents) and cap patches.
  if (meta.filediff) {
    const { before, after, patch, ...rest } = meta.filediff
    next = { ...next, filediff: { ...rest, ...withPatch(patch) } }
    changed = true
  }

  // Strip apply_patch tool's files[].before/after (full file contents per file) and cap per-file patches.
  if (Array.isArray(meta.files) && meta.files.length > 0) {
    next = {
      ...next,
      files: meta.files.map((f: Record<string, unknown>) => {
        const { before, after, patch, diff, ...rest } = f
        const kept = stripPatch(patch) ?? stripPatch(diff)
        return { ...rest, ...(kept ? { patch: kept } : {}) }
      }),
    }
    changed = true
  }

  if (Array.isArray(meta.results) && meta.results.length > 0) {
    next = {
      ...next,
      results: meta.results.map((r: Record<string, unknown>) => {
        const { diff, ...rest } = r
        if (!r.filediff || typeof r.filediff !== "object") return rest
        const fd = r.filediff as Record<string, unknown>
        const { before, after, patch, ...file } = fd
        return { ...rest, filediff: { ...file, ...withPatch(patch) } }
      }),
    }
    changed = true
  }

  if (!changed) return part
  return { ...part, state: { ...state, metadata: next } } as Part
}

export function stripMessageMetadata(info: Info): Info {
  // chipmate_change - exported for testing
  // Strip oversized summary.diffs patches from user messages to limit SSE payload.
  // Small patches are preserved so the UI can render inline diffs.
  if (info.role !== "user") return info
  const user = info as User
  if (!user.summary?.diffs?.length) return info
  const oversized = (d: Snapshot.FileDiff) => d.patch && Buffer.byteLength(d.patch) > Snapshot.MAX_DIFF_SIZE
  if (!user.summary.diffs.some(oversized)) return info
  return {
    ...user,
    summary: {
      ...user.summary,
      diffs: user.summary.diffs.map((d: Snapshot.FileDiff) => (oversized(d) ? { ...d, patch: "" } : d)),
    },
  } as Info
}
// chipmate_change end

// chipmate_change start - apply stripping and persisted format hydration inside helpers so all read paths are covered
const info = (row: typeof MessageTable.$inferSelect) =>
  ChipMateSessionMessageInfo.hydrate(
    stripMessageMetadata({
      ...row.data,
      id: row.id,
      sessionID: row.session_id,
    } as Info),
  )

const part = (row: typeof PartTable.$inferSelect) =>
  resolveStoredPart(stripPartMetadata({
    ...row.data,
    id: row.id,
    sessionID: row.session_id,
    messageID: row.message_id,
  } as Part))
// chipmate_change end

const older = (row: Cursor) =>
  or(lt(MessageTable.time_created, row.time), and(eq(MessageTable.time_created, row.time), lt(MessageTable.id, row.id)))

function hydrate(rows: (typeof MessageTable.$inferSelect)[], options?: HistoryParts) { // chipmate_change
  const ids = (options?.projection === "snapshots" ? rows.filter((row) => !importedColleagueMessage(row)) : rows).map((row) => row.id) // chipmate_change - imported snapshot IDs are redacted on export
  const partByMessage = new Map<string, Part[]>()
  return Effect.gen(function* () {
    if (ids.length > 0) {
      const partRows = yield* readHistoryParts(ids, options) // chipmate_change
      for (const row of partRows) {
        const next = part(row)
        const list = partByMessage.get(row.message_id)
        if (list) list.push(next)
        else partByMessage.set(row.message_id, [next])
      }
    }

    return rows.map((row) => ({
      info: info(row),
      parts: partByMessage.get(row.id) ?? [],
    }))
  })
}

function providerMeta(metadata: Record<string, any> | undefined) {
  if (!metadata) return undefined
  const { providerExecuted: _, activityInstance: _instance, ...rest } = metadata // chipmate_change - 本地进程标识不属于模型供应商元数据
  return Object.keys(rest).length > 0 ? rest : undefined
}

export const toModelMessagesEffect = Effect.fnUntraced(function* (
  input: WithParts[],
  model: Provider.Model,
  options?: { stripMedia?: boolean; toolOutputMaxChars?: number },
) {
  const result: UIMessage[] = []
  const toolNames = new Set<string>()
  // Track media from tool results that need to be injected as user messages
  // for providers that don't support that media type in tool results.
  //
  // OpenAI-compatible APIs only support string content in tool results, so we need
  // to extract media and inject as user messages. Some SDKs only support a subset
  // of media in tool results; e.g. Bedrock supports images but not PDFs there.
  //
  // Only apply this workaround if the model actually supports that media input -
  // otherwise unsupportedParts() will turn it into a user-visible error.
  const supportsMediaInToolResult = (attachment: { mime: string }) => {
    if (model.api.npm === "@ai-sdk/anthropic") return true
    if (model.api.npm === "@ai-sdk/openai") return true
    if (model.api.npm === "@ai-sdk/amazon-bedrock/mantle") return true
    if (model.api.npm === "@ai-sdk/amazon-bedrock") return attachment.mime.startsWith("image/")
    if (model.api.npm === "@ai-sdk/xai") return attachment.mime.startsWith("image/")
    if (model.api.npm === "@ai-sdk/google-vertex/anthropic") return true
    if (model.api.npm === "@ai-sdk/google") {
      const id = model.api.id.toLowerCase()
      return id.includes("gemini-3") && !id.includes("gemini-2")
    }
    return false
  }

  const toModelOutput = (options: { toolCallId: string; input: unknown; output: unknown }) => {
    const output = options.output
    if (typeof output === "string") {
      return { type: "text", value: output }
    }

    if (typeof output === "object") {
      const outputObject = output as {
        text: string
        attachments?: Array<{ mime: string; url: string }>
      }
      const attachments = (outputObject.attachments ?? []).filter((attachment) => {
        return attachment.url.startsWith("data:") && attachment.url.includes(",")
      })

      return {
        type: "content",
        value: [
          ...(outputObject.text ? [{ type: "text", text: outputObject.text }] : []),
          ...attachments.map((attachment) => ({
            type: "media",
            mediaType: attachment.mime,
            data: iife(() => {
              const commaIndex = attachment.url.indexOf(",")
              return commaIndex === -1 ? attachment.url : attachment.url.slice(commaIndex + 1)
            }),
          })),
        ],
      }
    }

    return { type: "json", value: output as never }
  }

  for (const msg of input) {
    if (msg.parts.length === 0) continue

    if (msg.info.role === "user") {
      const userMessage: UIMessage = {
        id: msg.info.id,
        role: "user",
        parts: [],
      }
      for (const part of msg.parts) {
        // User message parts should never be empty
        // chipmate_change - transient progress belongs to the UI only and its local metadata is not valid provider metadata
        if (part.type === "text" && !part.ignored && !ChipMatePartLifecycle.transient(part) && part.text !== "")
          userMessage.parts.push({
            type: "text",
            text: part.text,
          })
        // text/plain and directory files are converted into text parts, ignore them
        if (part.type === "file" && part.mime !== "text/plain" && part.mime !== "application/x-directory") {
          if (options?.stripMedia && isMedia(part.mime)) {
            userMessage.parts.push({
              type: "text",
              text: `[Attached ${part.mime}: ${part.filename ?? "file"}]`,
            })
          } else {
            userMessage.parts.push({
              type: "file",
              url: part.url,
              mediaType: part.mime,
              filename: part.filename,
            })
          }
        }

        if (part.type === "compaction") {
          userMessage.parts.push({
            type: "text",
            text: "What did we do so far?",
          })
        }
        if (part.type === "subtask") {
          userMessage.parts.push({
            type: "text",
            text: "The following tool was executed by the user",
          })
        }
      }
      if (userMessage.parts.length > 0) result.push(userMessage)
    }

    if (msg.info.role === "assistant") {
      const differentModel = `${model.providerID}/${model.id}` !== `${msg.info.providerID}/${msg.info.modelID}`
      const media: Array<{ mime: string; url: string; filename?: string }> = []

      if (
        msg.info.error &&
        !(
          AbortedError.isInstance(msg.info.error) &&
          msg.parts.some((part) => part.type !== "step-start" && part.type !== "reasoning")
        )
      ) {
        continue
      }
      const assistantMessage: UIMessage = {
        id: msg.info.id,
        role: "assistant",
        parts: [],
      }
      // Anthropic adaptive thinking can persist assistant turns like:
      // step-start, reasoning(signature), text(""), step-start,
      // reasoning(signature). The empty text part is a structural separator,
      // but it does not carry the signature metadata itself. Dropping it shifts
      // signed thinking positions after step-start splitting/provider regrouping;
      // keeping it as "" is filtered by the AI SDK and rejected by Anthropic.
      // It is unclear whether this shape originates in our stream processing,
      // a proxy, or a lower-level library, but preserving a non-empty separator
      // here is the only safe replay point we have.
      // Use a single space so the separator survives replay without changing
      // the neighboring signed reasoning blocks.
      const hasSignedReasoning = msg.parts.some((part) => {
        if (part.type !== "reasoning") return false
        return part.metadata?.anthropic?.signature != null
      })
      for (const part of msg.parts) {
        // chipmate_change - ignored warnings and transient UI progress must stay out of future prompts
        if (part.type === "text" && !part.ignored && !ChipMatePartLifecycle.transient(part)) {
          const text = part.text === "" && hasSignedReasoning ? " " : part.text
          assistantMessage.parts.push({
            type: "text",
            text,
            ...(differentModel ? {} : { providerMetadata: part.metadata }),
          })
        }
        if (part.type === "step-start")
          assistantMessage.parts.push({
            type: "step-start",
          })
        if (part.type === "tool") {
          toolNames.add(part.tool)
          if (part.state.status === "completed") {
            const outputText = part.state.time.compacted
              ? "[Old tool result content cleared]"
              : truncateToolOutput(part.state.output, options?.toolOutputMaxChars)
            // chipmate_change start — do not replay send_file delivery attachments to the model;
            // they are mobile delivery artifacts (up to 4 MiB base64), not model context.
            const attachments =
              part.state.time.compacted || options?.stripMedia || part.tool === "send_file"
                ? []
                : (part.state.attachments ?? [])
            // chipmate_change end

            // For providers that don't support media in tool results, extract media files
            // (images, PDFs) to be sent as a separate user message
            const mediaAttachments = attachments.filter((a) => isMedia(a.mime))
            const extractedMedia = mediaAttachments.filter((a) => !supportsMediaInToolResult(a))
            if (extractedMedia.length > 0) {
              media.push(...extractedMedia)
            }
            const finalAttachments = attachments.filter((a) => !isMedia(a.mime) || supportsMediaInToolResult(a))

            const output =
              finalAttachments.length > 0
                ? {
                    text: outputText,
                    attachments: finalAttachments,
                  }
                : outputText

            assistantMessage.parts.push({
              type: ("tool-" + part.tool) as `tool-${string}`,
              state: "output-available",
              toolCallId: part.callID,
              input: part.state.input,
              output,
              ...(part.metadata?.providerExecuted ? { providerExecuted: true } : {}),
              ...(differentModel ? {} : { callProviderMetadata: providerMeta(part.metadata) }),
            })
          }
          if (part.state.status === "error") {
            const output = part.state.metadata?.interrupted === true ? part.state.metadata.output : undefined
            if (typeof output === "string") {
              assistantMessage.parts.push({
                type: ("tool-" + part.tool) as `tool-${string}`,
                state: "output-available",
                toolCallId: part.callID,
                input: part.state.input,
                output,
                ...(part.metadata?.providerExecuted ? { providerExecuted: true } : {}),
                ...(differentModel ? {} : { callProviderMetadata: providerMeta(part.metadata) }),
              })
            } else {
              assistantMessage.parts.push({
                type: ("tool-" + part.tool) as `tool-${string}`,
                state: "output-error",
                toolCallId: part.callID,
                input: part.state.input,
                errorText: part.state.error,
                ...(part.metadata?.providerExecuted ? { providerExecuted: true } : {}),
                ...(differentModel ? {} : { callProviderMetadata: providerMeta(part.metadata) }),
              })
            }
          }
          // Handle pending/running tool calls to prevent dangling tool_use blocks
          // Anthropic/Claude APIs require every tool_use to have a corresponding tool_result
          if (part.state.status === "pending" || part.state.status === "running")
            assistantMessage.parts.push({
              type: ("tool-" + part.tool) as `tool-${string}`,
              state: "output-error",
              toolCallId: part.callID,
              input: part.state.input,
              errorText: "[Tool execution was interrupted]",
              ...(part.metadata?.providerExecuted ? { providerExecuted: true } : {}),
              ...(differentModel ? {} : { callProviderMetadata: providerMeta(part.metadata) }),
            })
        }
        if (part.type === "reasoning") {
          if (differentModel) {
            if (part.text.trim().length > 0)
              assistantMessage.parts.push({
                type: "text",
                text: part.text,
              })
            continue
          }
          assistantMessage.parts.push({
            type: "reasoning",
            text: part.text,
            providerMetadata: part.metadata,
          })
        }
      }
      if (assistantMessage.parts.length > 0) {
        result.push(assistantMessage)
        // Inject pending media as a user message for providers that don't support
        // media (images, PDFs) in tool results
        if (media.length > 0) {
          result.push({
            id: MessageID.ascending(),
            role: "user",
            parts: [
              {
                type: "text" as const,
                text: SYNTHETIC_ATTACHMENT_PROMPT,
              },
              ...media.map((attachment) => ({
                type: "file" as const,
                url: attachment.url,
                mediaType: attachment.mime,
                filename: attachment.filename,
              })),
            ],
          })
        }
      }
    }
  }

  const tools = Object.fromEntries(Array.from(toolNames).map((toolName) => [toolName, { toModelOutput }]))

  return yield* Effect.promise(() =>
    convertToModelMessages(
      result.filter((msg) => msg.parts.some((part) => part.type !== "step-start")),
      {
        //@ts-expect-error (convertToModelMessages expects a ToolSet but only actually needs tools[name]?.toModelOutput)
        tools,
      },
    ),
  )
})

export function toModelMessages(
  input: WithParts[],
  model: Provider.Model,
  options?: { stripMedia?: boolean; toolOutputMaxChars?: number },
): Promise<ModelMessage[]> {
  return Effect.runPromise(toModelMessagesEffect(input, model, options))
}

// chipmate_change start - expose the frozen parent prefix without materializing it in the child
function hydrateSideHistory(
  id: SessionID, snapshot: SideHistory.Snapshot, rows: SideHistory.HistoricalRow[], bodyLimit?: number, trace = false,
) {
  return Effect.gen(function* () {
    const started = performance.now()
    const parts = yield* SideHistory.parts(snapshot, rows.map((row) => row.id))
    if (trace) conversationDiagnostic("side-context-read", {
      sessionID: id, elapsed: performance.now() - started, count: rows.length, partCount: parts.length,
    })
    const byMessage = new Map<string, Part[]>()
    for (const row of parts) {
      const decoded = part({
        ...row, id: row.id as Part["id"], message_id: row.message_id as MessageID,
        session_id: id, data: JSON.parse(row.data),
      })
      const projected = SideHistory.projectPart(decoded, id)
      if (!projected) continue
      const result: Part = bodyLimit && row.data.length > bodyLimit ? {
        id: projected.id, messageID: projected.messageID, sessionID: id, type: "text",
        text: "较大内容已折叠，可按页查看完整内容。",
        metadata: { chipmateBody: { characters: row.data.length, type: projected.type } },
      } : projected
      const list = byMessage.get(row.message_id)
      if (list) list.push(result)
      else byMessage.set(row.message_id, [result])
    }
    return rows.map((row) => {
      const message = info({ ...row, id: row.id as MessageID, session_id: id, data: JSON.parse(row.data) })
      const frozen = message.role === "assistant" && !message.time.completed
        ? { ...message, finish: message.summary ? undefined : "stop", time: { ...message.time, completed: message.time.created } }
        : message
      return { info: frozen, parts: byMessage.get(row.id) ?? [] }
    })
  })
}
// chipmate_change end

export const page = Effect.fn("MessageV2.page")(function* (input: {
  bodyLimit?: number // chipmate_change
  snapshotsOnly?: boolean // chipmate_change
  ownOnly?: boolean // chipmate_change
  sessionID: SessionID
  limit: number
  before?: string
}) {
  const { db } = yield* Database.Service
  const before = input.before ? cursor.decode(input.before) : undefined
  const where = before
    ? and(eq(MessageTable.session_id, input.sessionID), older(before))
    : eq(MessageTable.session_id, input.sessionID)
  // chipmate_change start
  const snapshot = input.ownOnly ? undefined : yield* SideHistory.getSnapshot(input.sessionID)
  const insideOwn = !snapshot || !before || before.origin === "local" || (before.origin === undefined && !!(yield* db.select({ id: MessageTable.id }).from(MessageTable)
    .where(and(eq(MessageTable.id, before.id), eq(MessageTable.session_id, input.sessionID))).get().pipe(Effect.orDie)))
  const own = () => db
    .select()
    .from(MessageTable)
    .where(where)
    .orderBy(desc(MessageTable.time_created), desc(MessageTable.id))
    .limit(input.limit + 1)
    .all()
    .pipe(Effect.orDie)
  const rows = insideOwn ? yield* own() : []
  if (snapshot && rows.length <= input.limit) {
    const inherited = yield* SideHistory.messages(snapshot, {
      before: insideOwn ? undefined : before, limit: input.limit - rows.length + 1,
    })
    const more = rows.length + inherited.length > input.limit
    const selected = inherited.slice(0, input.limit - rows.length)
    const inheritedItems = yield* hydrateSideHistory(input.sessionID, snapshot, selected, input.bodyLimit)
    const ownItems = yield* hydrate(rows, { limit: input.bodyLimit, projection: input.snapshotsOnly ? "snapshots" : undefined })
    const tail = selected.at(-1) ?? rows.at(-1)
    return {
      items: ownItems.concat(inheritedItems).reverse(),
      more,
      cursor: more && tail ? cursor.encode({ id: tail.id as MessageID, time: tail.time_created, origin: selected.length ? "inherited" : "local" }) : undefined,
    }
  }
  // chipmate_change end
  if (rows.length === 0) {
    const row = yield* db
      .select({ id: SessionTable.id })
      .from(SessionTable)
      .where(eq(SessionTable.id, input.sessionID))
      .get()
      .pipe(Effect.orDie)
    if (!row) return yield* new NotFoundError({ message: `Session not found: ${input.sessionID}` })
    return {
      items: [] as WithParts[],
      more: false,
    }
  }

  const more = rows.length > input.limit
  const slice = more ? rows.slice(0, input.limit) : rows
  const items = yield* hydrate(slice, { limit: input.bodyLimit, projection: input.snapshotsOnly ? "snapshots" : undefined }) // chipmate_change
  items.reverse()
  const tail = slice.at(-1)
  return {
    items,
    more,
    cursor: more && tail ? cursor.encode({ id: tail.id, time: tail.time_created, ...(snapshot && { origin: "local" as const }) }) : undefined, // chipmate_change
  }
})

export function stream(sessionID: SessionID, compacted = false, projection?: "prediction") {
  // chipmate_change
  const size = 50
  return Effect.gen(function* () {
    const result = [] as WithParts[]
    const stop = compacted ? compactionBoundary() : undefined // chipmate_change
    const colleague = compacted && colleagueSession(sessionID) // chipmate_change
    let shareAnchor = false // chipmate_change
    let before: string | undefined
    while (true) {
      // chipmate_change start - 定位必要消息后才读取正文，避免最后一页跨过压缩边界。
      if (stop) {
        const prediction = projection === "prediction"
        const next = yield* readContextPage({ sessionID, before: before ? cursor.decode(before) : undefined, limit: size, stop, colleague, skipImported: shareAnchor, prediction })
        if (colleague && !prediction) {
          const local = next.rows.filter((row) => !importedColleagueMessage(row))
          const anchor = shareAnchor ? undefined : next.rows.find(importedColleagueMessage)
          const hydrated = new Map((yield* hydrate(local)).map((row) => [row.info.id, row]))
          if (anchor) {
            shareAnchor = true
            const head = info(anchor)
            if (head.role === "assistant") delete head.summary
            hydrated.set(anchor.id, { info: head, parts: [] })
          }
          for (const row of next.rows) {
            const item = hydrated.get(row.id)
            if (item) result.push(item)
          }
        } else result.push(...(yield* hydrate(next.rows, { projection })))
        if (next.stopped || !next.more || !next.before) return result
        before = cursor.encode(next.before)
        continue
      }
      // chipmate_change end
      const next = yield* page({ sessionID, limit: size, before, ownOnly: compacted }).pipe(
        Effect.catchIf(NotFoundError.isInstance, () =>
          Effect.succeed({ items: [] as WithParts[], more: false, cursor: undefined }),
        ),
      )
      if (next.items.length === 0) break
      for (let i = next.items.length - 1; i >= 0; i--) {
        const item = next.items[i]
        // chipmate_change start
        if (item) {
          result.push(item)
        }
        // chipmate_change end
      }
      if (!next.more || !next.cursor) break
      before = next.cursor
    }
    return result
  })
}

export function parts(messageID: MessageID) {
  return Effect.gen(function* () {
    const { db } = yield* Database.Service
    const rows = yield* db
      .select()
      .from(PartTable)
      .where(eq(PartTable.message_id, messageID))
      .orderBy(PartTable.id)
      .all()
      .pipe(Effect.orDie)
    return rows.map(part) // chipmate_change - part() applies stripPartMetadata to cover all read paths
  })
}

export const get = Effect.fn("MessageV2.get")(function* (input: { sessionID: SessionID; messageID: MessageID }) {
  const { db } = yield* Database.Service
  const row = yield* db
    .select()
    .from(MessageTable)
    .where(and(eq(MessageTable.id, input.messageID), eq(MessageTable.session_id, input.sessionID)))
    .get()
    .pipe(Effect.orDie)
  // chipmate_change start
  if (!row) {
    const snapshot = yield* SideHistory.getSnapshot(input.sessionID)
    if (snapshot) {
      const selected = yield* SideHistory.messages(snapshot, { limit: 1, messageID: input.messageID })
      const [inherited] = yield* hydrateSideHistory(input.sessionID, snapshot, selected)
      if (inherited) return inherited
    }
    return yield* new NotFoundError({ message: `Message not found: ${input.messageID}` })
  }
  // chipmate_change end
  return {
    info: info(row),
    parts: yield* parts(input.messageID),
  }
})

// chipmate_change start - use the same boundary for paging and projection
function compactionBoundary() {
  const completed = new Set<string>()
  let retain: MessageID | undefined
  const stop = (msg: ContextMarker): boolean => {
    if (retain) return msg.info.id === retain
    if (msg.info.role === "user" && completed.has(msg.info.id)) {
      const part = msg.parts.find((item): item is CompactionPart => item.type === "compaction")
      if (!part) return false
      retain = part.tail_start_id
      return !retain || msg.info.id === retain
    }
    if (msg.info.role === "assistant" && msg.info.summary && msg.info.finish && !msg.info.error)
      completed.add(msg.info.parentID!)
    return false
  }
  return Object.assign(stop, { needsParts: (msg: ContextMarker) => !retain && msg.info.role === "user" && completed.has(msg.info.id) })
}

export function filterCompacted(msgs: Iterable<WithParts>) {
  const result = [] as WithParts[]
  const stop = compactionBoundary()
  for (const msg of msgs) {
    result.push(msg)
    if (stop(msg)) break
  }
  // chipmate_change end
  result.reverse()
  ChipMateSessionMessageOrder.annotate(result) // chipmate_change - preserve chronology before retained-tail projection
  const summaries = new Map<MessageID, number>()
  for (const [index, msg] of result.entries()) {
    if (msg.info.role === "assistant" && msg.info.summary && msg.info.finish && !msg.info.error &&
        !summaries.has(msg.info.parentID!)) {
      summaries.set(msg.info.parentID!, index)
    }
  }
  const compactionIndex = result.findLastIndex(
    (msg, index) =>
      msg.info.role === "user" &&
      (summaries.get(msg.info.id) ?? -1) > index &&
      msg.parts.some((item): item is CompactionPart => item.type === "compaction" && item.tail_start_id !== undefined),
  )
  const compaction = result[compactionIndex]
  const part = compaction?.parts.find(
    (item): item is CompactionPart => item.type === "compaction" && item.tail_start_id !== undefined,
  )
  const summaryIndex = compaction ? (summaries.get(compaction.info.id) ?? -1) : -1
  const tailIndex = part?.tail_start_id ? result.findIndex((msg) => msg.info.id === part.tail_start_id) : -1
  if (tailIndex >= 0 && tailIndex < compactionIndex && summaryIndex > compactionIndex) {
    return [
      ...result.slice(compactionIndex, summaryIndex + 1),
      ...result.slice(tailIndex, compactionIndex),
      ...result.slice(summaryIndex + 1),
    ]
  }
  return result
}

export const filterCompactedEffect = Effect.fnUntraced(function* (sessionID: SessionID) {
  const local = yield* stream(sessionID, true) // chipmate_change
  // chipmate_change start
  const snapshot = yield* SideHistory.getSnapshot(sessionID)
  const stop = compactionBoundary()
  if (!snapshot || local.some(stop)) return filterCompacted(local)
  const inherited = yield* SideHistory.context(snapshot, stop, (rows) => hydrateSideHistory(sessionID, snapshot, rows, undefined, true))
  return filterCompacted(local.concat(inherited))
  // chipmate_change end
})

// filterCompacted reorders messages for model consumption
// ([compaction-user, summary, ...retained tail..., continue-user]), so array
// position is not chronological. Derive each binding by max id (MessageID
// is monotonic via MessageID.ascending) so a pre-compaction overflowing tail
// assistant doesn't get mistaken for the most recent turn. tasks are
// compaction/subtask parts attached to user messages newer than the latest
// finished assistant — i.e. unprocessed work.
export function latest(msgs: WithParts[]) {
  let user: User | undefined
  let assistant: Assistant | undefined
  let finished: Assistant | undefined
  for (const msg of msgs) {
    const info = msg.info
    if (info.role === "user" && (!user || info.id > user.id)) user = info
    if (info.role === "assistant" && (!assistant || info.id > assistant.id)) assistant = info
    if (info.role === "assistant" && info.finish && (!finished || info.id > finished.id)) finished = info
  }
  const tasks = msgs.flatMap((m) =>
    finished && m.info.id <= finished.id
      ? []
      : m.parts.filter((p): p is CompactionPart | SubtaskPart => p.type === "compaction" || p.type === "subtask"),
  )
  return { user, assistant, finished, tasks }
}

export function fromError(
  e: unknown,
  ctx: { providerID: ProviderV2.ID; aborted?: boolean },
): NonNullable<Assistant["error"]> {
  switch (true) {
    case e instanceof DOMException && e.name === "AbortError":
      return new AbortedError(
        { message: e.message },
        {
          cause: e,
        },
      ).toObject()
    case OutputLengthError.isInstance(e):
      return e
    case LoadAPIKeyError.isInstance(e):
      return new AuthError(
        {
          providerID: ctx.providerID,
          message: e.message,
        },
        { cause: e },
      ).toObject()
    case e instanceof CodexAuthExpiredError: // chipmate_change start
      return new AuthError(
        {
          providerID: "openai",
          message: e.message,
        },
        { cause: e },
      ).toObject() // chipmate_change end
    case SessionNetwork.disconnected(e): // chipmate_change start
      return new APIError(
        {
          message: SessionNetwork.message(e), // chipmate_change end
          isRetryable: true,
          metadata: {
            code: SessionNetwork.code(e) ?? (e instanceof Error ? e.name : ""), // chipmate_change - DOMException.code 是数字，APIError.metadata 只接受字符串
            syscall: (e as SystemError).syscall ?? "",
            message: (e as SystemError).message ?? "",
          },
        },
        { cause: e },
      ).toObject()
    case e instanceof Error && (e as FetchDecompressionError).code === "ZlibError":
      if (ctx.aborted) {
        return new AbortedError({ message: e.message }, { cause: e }).toObject()
      }
      return new APIError(
        {
          message: "Response decompression failed",
          isRetryable: true,
          metadata: {
            code: (e as FetchDecompressionError).code,
            message: e.message,
          },
        },
        { cause: e },
      ).toObject()
    case e instanceof ProviderError.HeaderTimeoutError:
      return new APIError(
        {
          message: e.message,
          isRetryable: true,
          metadata: {
            code: e.name,
            timeoutMs: String(e.ms),
          },
        },
        { cause: e },
      ).toObject()
    case e instanceof ProviderError.ResponseStreamError:
      return new APIError(
        {
          message: e.message,
          isRetryable: true,
          metadata: {
            code: e.name,
          },
        },
        { cause: e },
      ).toObject()
    case APICallError.isInstance(e):
      const parsed = ProviderError.parseAPICallError({
        providerID: ctx.providerID,
        error: e,
      })
      if (parsed.type === "context_overflow") {
        return new ContextOverflowError(
          {
            message: parsed.message,
            responseBody: parsed.responseBody,
          },
          { cause: e },
        ).toObject()
      }

      return new APIError(
        {
          message: parsed.message,
          statusCode: parsed.statusCode,
          isRetryable: parsed.isRetryable,
          responseHeaders: parsed.responseHeaders,
          responseBody: parsed.responseBody,
          metadata: parsed.metadata,
        },
        { cause: e },
      ).toObject()
    case e instanceof Error:
      return new NamedError.Unknown({ message: errorMessage(e) }, { cause: e }).toObject()
    default:
      try {
        const parsed = ProviderError.parseStreamError(e)
        if (parsed) {
          if (parsed.type === "context_overflow") {
            return new ContextOverflowError(
              {
                message: parsed.message,
                responseBody: parsed.responseBody,
              },
              { cause: e },
            ).toObject()
          }
          return new APIError(
            {
              message: parsed.message,
              isRetryable: parsed.isRetryable,
              responseBody: parsed.responseBody,
            },
            {
              cause: e,
            },
          ).toObject()
        }
      } catch {}
      return new NamedError.Unknown({ message: JSON.stringify(e) }, { cause: e }).toObject()
  }
}

export * as MessageV2 from "./message-v2"
export const node = LayerNode.group([Database.node])
