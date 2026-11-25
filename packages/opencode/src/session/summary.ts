import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { AppNodeBuilder } from "@opencode-ai/core/effect/app-node-builder"
import { Effect, Layer, Context, Schema } from "effect"
import { SessionV1 } from "@opencode-ai/core/v1/session"
import { EventV2Bridge } from "@/event-v2-bridge"
import { Snapshot } from "@/snapshot"
import { Session } from "./session"
import { SessionID, MessageID } from "./schema"
import { appendSessionDiffs, readSessionDiffBase } from "@/chipmate/session-portability/cumulative-diff" // chipmate_change
import { colleagueSession } from "@/chipmate/session/colleague-history" // chipmate_change
import { readColleagueDiffs } from "@/chipmate/session/colleague-diff-reader" // chipmate_change
import { Database } from "@opencode-ai/core/database/database" // chipmate_change
import { Storage } from "@/storage/storage" // chipmate_change
import { Config } from "@/config/config"

function unquoteGitPath(input: string) {
  if (!input.startsWith('"')) return input
  if (!input.endsWith('"')) return input
  const body = input.slice(1, -1)
  const bytes: number[] = []

  for (let i = 0; i < body.length; i++) {
    const char = body[i]!
    if (char !== "\\") {
      bytes.push(char.charCodeAt(0))
      continue
    }

    const next = body[i + 1]
    if (!next) {
      bytes.push("\\".charCodeAt(0))
      continue
    }

    if (next >= "0" && next <= "7") {
      const chunk = body.slice(i + 1, i + 4)
      const match = chunk.match(/^[0-7]{1,3}/)
      if (!match) {
        bytes.push(next.charCodeAt(0))
        i++
        continue
      }
      bytes.push(parseInt(match[0], 8))
      i += match[0].length
      continue
    }

    const escaped =
      next === "n"
        ? "\n"
        : next === "r"
          ? "\r"
          : next === "t"
            ? "\t"
            : next === "b"
              ? "\b"
              : next === "f"
                ? "\f"
                : next === "v"
                  ? "\v"
                  : next === "\\" || next === '"'
                    ? next
                    : undefined

    bytes.push((escaped ?? next).charCodeAt(0))
    i++
  }

  return Buffer.from(bytes).toString()
}

export interface Interface {
  readonly summarize: (input: { sessionID: SessionID; messageID: MessageID }) => Effect.Effect<void>
  readonly diff: (input: DiffInput) => Effect.Effect<Snapshot.FileDiff[]> // chipmate_change - full-content detail input
  readonly computeDiff: (input: { messages: SessionV1.WithParts[] }) => Effect.Effect<Snapshot.FileDiff[]>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/SessionSummary") {}

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const sessions = yield* Session.Service
    const snapshot = yield* Snapshot.Service
    const events = yield* EventV2Bridge.Service
    const config = yield* Config.Service
    const storage = yield* Storage.Service // chipmate_change
    const database = yield* Database.Service // chipmate_change
    // chipmate_change start
    const importedDiffs = (id: SessionID, options: Parameters<typeof readColleagueDiffs>[1]) =>
      readColleagueDiffs(id, options).pipe(Effect.provideService(Database.Service, database))
    // chipmate_change end

    const computeDiff = Effect.fn("SessionSummary.computeDiff")(function* (input: { messages: SessionV1.WithParts[] }) {
      let from: string | undefined
      let to: string | undefined
      for (const item of input.messages) {
        if (!from) {
          for (const part of item.parts) {
            if (part.type === "step-start" && part.snapshot) {
              from = part.snapshot
              break
            }
          }
        }
        for (const part of item.parts) {
          if (part.type === "step-finish" && part.snapshot) to = part.snapshot
        }
      }
      if (from && to) return yield* snapshot.diffFull(from, to)
      return []
    })

    const summarize = Effect.fn("SessionSummary.summarize")(function* (input: {
      sessionID: SessionID
      messageID: MessageID
    }) {
      if ((yield* config.get()).snapshot === false) return // chipmate_change - respect snapshot config toggle
      const all = yield* sessions.messages({ sessionID: input.sessionID, ownOnly: true, snapshotsOnly: colleagueSession(input.sessionID) }).pipe(Effect.orDie) // chipmate_change
      if (!all.length) return // chipmate_change

      // chipmate_change start - preserve imported cumulative diffs when summarizing cloud-forked sessions
      const base = yield* readSessionDiffBase(storage, input.sessionID)
      const messages = all.filter(
        (m) => m.info.id === input.messageID || (m.info.role === "assistant" && m.info.parentID === input.messageID),
      )
      const target = messages.find((m) => m.info.id === input.messageID)
      const local = base.length > 0 && target?.info.role === "user" ? yield* computeDiff({ messages }) : []
      const diffs =
        base.length > 0
          ? yield* storage.read<Snapshot.FileDiff[]>(["session_diff", input.sessionID]).pipe(
              Effect.orElseSucceed((): Snapshot.FileDiff[] => base),
              Effect.map((existing) =>
                appendSessionDiffs({ existing: existing.length > 0 ? existing : base, next: local }),
              ),
            )
          : yield* computeDiff({ messages: all })
      const shared = yield* importedDiffs(input.sessionID, { headers: true }) // chipmate_change
      // chipmate_change end
      yield* sessions.setSummary({
        sessionID: input.sessionID,
        summary: {
          additions: shared.reduce((sum, x) => sum + x.additions, diffs.reduce((sum, x) => sum + x.additions, 0)), // chipmate_change
          deletions: shared.reduce((sum, x) => sum + x.deletions, diffs.reduce((sum, x) => sum + x.deletions, 0)), // chipmate_change
          files: diffs.length + shared.length, // chipmate_change
        },
      })
      yield* storage.write(["session_diff", input.sessionID], diffs).pipe(Effect.ignore) // chipmate_change
      yield* events.publish(Session.Event.Diff, { sessionID: input.sessionID, diff: [...shared, ...diffs] }) // chipmate_change

      if (!target || target.info.role !== "user") return
      const msgDiffs = base.length > 0 ? local : yield* computeDiff({ messages }) // chipmate_change
      target.info.summary = { ...target.info.summary, diffs: msgDiffs }
      yield* sessions.updateMessage(target.info)
    })

    const diff = Effect.fn("SessionSummary.diff")(function* (input: DiffInput) { // chipmate_change - full-content detail input
      // chipmate_change start - authoritative full-content detail for one file (editor diff tabs)
      if (input.full && input.file) {
        if (!input.messageID) {
          const imported = yield* importedDiffs(input.sessionID, { file: input.file })
          if (imported.length) return imported
        }
        const all = yield* sessions.messages({ sessionID: input.sessionID, snapshotsOnly: colleagueSession(input.sessionID) }).pipe(Effect.orDie)
        const messages = input.messageID
          ? all.filter(
              (m) => m.info.id === input.messageID || (m.info.role === "assistant" && m.info.parentID === input.messageID),
            )
          : all
        let from: string | undefined
        let to: string | undefined
        for (const item of messages) {
          if (!from) for (const part of item.parts) if (part.type === "step-start" && part.snapshot) { from = part.snapshot; break }
          for (const part of item.parts) if (part.type === "step-finish" && part.snapshot) to = part.snapshot
        }
        if (!from || !to) return []
        const detail = yield* snapshot.diffFile(from, to, input.file)
        return detail ? [detail] : []
      }
      // chipmate_change end
      // chipmate_change start - retain cumulative diffs for legacy TUI and VS Code consumers
      if (!input.messageID) {
        const diffs = yield* storage
          .read<Snapshot.FileDiff[]>(["session_diff", input.sessionID])
          .pipe(Effect.catch(() => Effect.succeed([] as Snapshot.FileDiff[])))
        const next = diffs.map((item) => {
          const file = item.file === undefined ? undefined : unquoteGitPath(item.file)
          const oversized = item.patch !== undefined && Buffer.byteLength(item.patch) > Snapshot.MAX_DIFF_SIZE
          if (file === item.file && !oversized) return item
          return { ...item, ...(file === undefined ? {} : { file }), ...(oversized ? { patch: "" } : {}) }
        })
        if (next.some((item, index) => item !== diffs[index])) {
          yield* storage.write(["session_diff", input.sessionID], next).pipe(Effect.ignore)
        }
        const imported = yield* importedDiffs(input.sessionID, { headers: !input.full })
        return [...imported, ...next]
      }
      // chipmate_change end
      const message = (yield* sessions.messages({ sessionID: input.sessionID, snapshotsOnly: colleagueSession(input.sessionID) }).pipe(Effect.orDie)).find( // chipmate_change
        (item) => item.info.id === input.messageID,
      )
      if (!message || message.info.role !== "user") return []
      const diffs = message.info.summary?.diffs ?? []
      return diffs.map((item) => {
        if (item.file === undefined) return item
        const file = unquoteGitPath(item.file)
        if (file === item.file) return item
        return { ...item, file }
      })
    })

    return Service.of({ summarize, diff, computeDiff })
  }),
)

export const DiffInput = Schema.Struct({
  sessionID: SessionID,
  messageID: Schema.optional(MessageID),
  full: Schema.optional(Schema.Boolean), // chipmate_change - request full-content detail
  file: Schema.optional(Schema.String), // chipmate_change - scope full detail to one file
})
export type DiffInput = Schema.Schema.Type<typeof DiffInput>

export const node = LayerNode.make({
  service: Service,
  layer: layer,
  deps: [Session.node, Snapshot.node, EventV2Bridge.node, Config.node, Storage.node, Database.node], // chipmate_change
})
export const defaultLayer = Layer.suspend(() => AppNodeBuilder.build(node))

export * as SessionSummary from "./summary"
