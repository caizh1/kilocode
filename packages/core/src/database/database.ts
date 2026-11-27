import * as SideChatHistory from "../chipmate/session/side-chat-history" // chipmate_change
export * as Database from "./database"

import { EffectDrizzleSqlite } from "@opencode-ai/effect-drizzle-sqlite"
import { layer as sqliteLayer } from "#sqlite"
import { Context, Effect, Layer } from "effect"
import { Global } from "../global"
import { Flag } from "../flag/flag"
import { isAbsolute, join } from "path"
import { existsSync } from "fs" // chipmate_change
import { DbPreflight } from "../chipmate/db-preflight" // chipmate_change
import { ensure as compat } from "../chipmate/database-compat" // chipmate_change
import { DatabaseMigration } from "./migration"
import { InstallationChannel } from "../installation/version"
import { makeGlobalNode } from "../effect/app-node"
import { recordStorageDatabase } from "../chipmate/storage-migration/runtime" // chipmate_change

const makeDatabase = EffectDrizzleSqlite.makeWithDefaults()
type DatabaseShape = Effect.Success<typeof makeDatabase>

export interface Interface {
  db: DatabaseShape
}

export class Service extends Context.Service<Service, Interface>()("@opencode/v2/storage/Database") {}

const layer = (filename: string) => Layer.effect( // chipmate_change
  Service,
  Effect.gen(function* () {
    const db = yield* makeDatabase

    yield* db.run("PRAGMA journal_mode = WAL")
    yield* db.run("PRAGMA synchronous = NORMAL")
    yield* db.run("PRAGMA busy_timeout = 5000")
    yield* db.run("PRAGMA cache_size = -64000")
    yield* db.run("PRAGMA foreign_keys = ON")
    yield* db.run("PRAGMA wal_checkpoint(PASSIVE)")
    yield* DatabaseMigration.apply(db)
    yield* SideChatHistory.install(db) // chipmate_change - setup history versioning for new and upgraded databases
    yield* compat(db) // chipmate_change - keep the shared database usable by released CLIs
    yield* Effect.promise(() => recordStorageDatabase(filename)) // chipmate_change

    return { db }
  }).pipe(Effect.orDie),
)

export function layerFromPath(filename: string) {
  DbPreflight.assertWritable(filename) // chipmate_change - actionable error (and self-heal for chipmate-owned files) instead of an opaque wal_checkpoint crash on read-only db files
  return layer(filename).pipe(Layer.provide(sqliteLayer({ filename }))) // chipmate_change
}

export function path() {
  if (Flag.CHIPMATE_DB) {
    if (Flag.CHIPMATE_DB === ":memory:" || isAbsolute(Flag.CHIPMATE_DB)) return Flag.CHIPMATE_DB
    return join(Global.Path.data, Flag.CHIPMATE_DB)
  }
  if (
    ["latest", "beta", "prod"].includes(InstallationChannel) ||
    process.env.CHIPMATE_DISABLE_CHANNEL_DB === "1" ||
    process.env.CHIPMATE_DISABLE_CHANNEL_DB === "true"
  )
    return join(Global.Path.data, "chipmate.db")
  // chipmate_change start - chipmate-branded dev-channel db name, falling back to a pre-existing opencode-named db
  const safe = InstallationChannel.replace(/[^a-zA-Z0-9._-]/g, "-")
  const next = join(Global.Path.data, `chipmate-${safe}.db`)
  const prev = join(Global.Path.data, `opencode-${safe}.db`)
  if (!existsSync(next) && existsSync(prev)) return prev
  return next
  // chipmate_change end
}

// chipmate_change - resolve the database path when the layer builds, not at module evaluation, so CHIPMATE_DB overrides set after import (tests, embedded hosts) take effect
export const node = makeGlobalNode({
  service: Service,
  layer: Layer.unwrap(Effect.sync(() => layerFromPath(path()))),
  deps: [],
})
export const defaultLayer = Layer.unwrap(Effect.sync(() => layerFromPath(path())))
