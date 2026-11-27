import type { FileHandle } from "node:fs/promises"
import { Database } from "@opencode-ai/core/database/database"
import { SessionTable } from "@opencode-ai/core/session/sql"
import { sql } from "drizzle-orm"
import { Effect, Semaphore } from "effect"
import { InstanceState } from "@/effect/instance-state"
import type { SessionID } from "@/session/schema"
import { SessionStatus } from "@/session/status"
import { snapshot, snapshotHeads, type Progress, type Read, type SnapshotResult, type Source } from "./colleague-snapshot"
import { runColleagueWorker } from "./colleague-worker-client"

const slots = Semaphore.makeUnsafe(1)

export const exportColleagueArchive = Effect.fn("ChipMate.exportColleagueArchive")(function* (
  id: SessionID,
  filename: string,
  file: FileHandle,
  progress?: Progress,
) {
  const { db } = yield* Database.Service
  const scope = yield* InstanceState.context
  const status = yield* SessionStatus.Service
  const source = { id, directory: String(SessionTable.directory.mapToDriverValue(scope.directory)), project: scope.project.id }
  const read: Read = <T>(query: string, args: (string | number)[] = []) => {
    const chunks = query.split("?")
    return Effect.runPromise(db.all<T>(sql.join(chunks.flatMap((chunk, index) =>
      index < args.length ? [sql.raw(chunk), sql`${args[index]}`] : [sql.raw(chunk)],
    ), sql.empty())))
  }
  return yield* slots.withPermits(1)(Effect.gen(function* () {
    const busy = Effect.fnUntraced(function* (heads: { id: SessionID }[]) {
      const states = yield* status.list()
      return heads.filter((head) => {
        const state = states.get(head.id)
        return state && state.type !== "idle"
      }).map((head) => head.id).sort()
    })
    const heads = yield* Effect.promise(() => snapshotHeads(read, source))
    if (!heads.length) return { type: "not-found" } as const
    const active = yield* busy(heads)
    if (active.length) return { type: "busy", sessionIDs: active } as const

    const files = yield* db.all<{ name: string; file: string }>("PRAGMA database_list").pipe(Effect.orDie)
    const main = files.find((row) => row.name === "main")?.file
    const result = main ? yield* runColleagueWorker<SnapshotResult>({ kind: "snapshot", filename: main, output: filename, source }, progress) : yield* Effect.tryPromise({
      try: async (signal): Promise<SnapshotResult> => {
        const revision = async () => (await read<{ version: number }>("SELECT total_changes() AS version"))[0]?.version
        const checked: Read = (query, args) => {
          signal.throwIfAborted()
          return read(query, args)
        }
        for (let attempt = 0; attempt < 2; attempt++) {
          const before = await revision()
          await file.truncate(0)
          const result = await snapshot(checked, source, file, progress)
          if (before === await revision()) return result
        }
        return { type: "busy", sessionIDs: [] }
      },
      catch: (cause) => new Error("读取内存分享快照失败", { cause }),
    })
    if (result.type !== "success") return result
    const running = yield* busy(result.heads)
    return running.length ? { type: "busy", sessionIDs: running } as const : result
  }))
})
