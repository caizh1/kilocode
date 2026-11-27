import { Database } from "bun:sqlite"
import { open } from "node:fs/promises"
import { snapshot, type Read, type Source } from "./colleague-snapshot"
import { colleagueExcerpt, type ExcerptSource } from "./colleague-excerpts"
import { cleanColleagueDiffs } from "./colleague-diffs"

import type { StageInput } from "./colleague-stage"

export type WorkerInput =
  | StageInput
  | { kind: "clean-diffs"; filename: string; batch?: string }
  | { kind: "checkpoint"; filename: string }
  | { kind: "snapshot"; filename: string; output: string; source: Source }
  | { kind: "excerpt"; filename: string; query: string; params: (string | number | null)[]; words: string[]; size: number }
  | { kind: "evidence"; filename: string; queries: { sql: string; params: (string | number | null)[] }[] }
export type WorkerEvent = { bytes: number } | { result: unknown } | { error: string }

async function execute(input: WorkerInput, post: (event: WorkerEvent) => void) {
  if (input.kind === "stage") {
    const { stageArchive } = await import("./colleague-stage")
    return stageArchive(input, (bytes) => post({ bytes }))
  }
  if (input.kind === "clean-diffs" || input.kind === "checkpoint") {
    const db = new Database(input.filename, { readwrite: true, create: false })
    try {
      if (input.kind === "checkpoint") db.exec("PRAGMA wal_checkpoint(PASSIVE)")
      else await cleanColleagueDiffs(db, input.batch)
      return null
    } finally {
      db.close()
    }
  }
  const db = new Database(input.filename, { readonly: true })
  try {
    db.exec("PRAGMA query_only=ON; PRAGMA cache_size=-2048; PRAGMA busy_timeout=500")
    if (input.kind === "excerpt") {
      const source = db.query<ExcerptSource, (string | number | null)[]>(input.query).get(...input.params)
      return source?.body != null ? colleagueExcerpt(source, input.words, input.size) : null
    }
    if (input.kind === "evidence") return input.queries.map(({ sql, params }) => db.query(sql).get(...params))
    const read: Read = async <T>(query: string, args: (string | number)[] = []) =>
      db.query(query).all(...args) as T[]
    const version = () => db.query("PRAGMA data_version").values()[0]?.[0]
    const before = version()
    const file = await open(input.output, "r+")
    try {
      const scan = async (output?: typeof file, offset = 0) => {
        db.exec("BEGIN DEFERRED")
        try {
          return await snapshot(read, input.source, output, (bytes) => post({ bytes: offset + bytes }))
        } finally {
          db.exec("ROLLBACK")
        }
      }
      const result = await scan(file)
      if (result.type !== "success" || before === version()) return result
      const checked = await scan(undefined, result.manifest.bytes)
      if (checked.type !== "success" || checked.manifest.digest !== result.manifest.digest)
        return { type: "busy", sessionIDs: [] } as const
      return result
    } finally {
      await file.close()
    }
  } finally {
    db.close()
  }
}

const worker = self as unknown as {
  onmessage: (event: MessageEvent<WorkerInput>) => void
  postMessage: (event: WorkerEvent) => void
}
worker.onmessage = ({ data }) => {
  void execute(data, (event) => worker.postMessage(event)).then(
    (result) => worker.postMessage({ result }),
    (error: unknown) => worker.postMessage({ error: error instanceof Error ? error.message : String(error) }),
  )
}
