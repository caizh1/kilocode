import { describe, expect } from "bun:test"
import { Effect } from "effect"
import { eq, inArray } from "drizzle-orm"
import { CrossSpawnSpawner } from "@opencode-ai/core/cross-spawn-spawner"
import { Database } from "@opencode-ai/core/database/database"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { SessionProjector } from "@opencode-ai/core/session/projector"
import { SessionTable } from "@opencode-ai/core/session/sql"
import { Session } from "@/session/session"
import { provideTmpdirInstance } from "../../fixture/fixture"
import { testEffect } from "../../lib/effect"

const it = testEffect(LayerNode.compile(LayerNode.group([Session.node, SessionProjector.node, Database.node, CrossSpawnSpawner.node])))

describe("历史会话选择列表", () => {
  it.live("相同时间戳的 63 条会话可完整续页，并找到更早的归档会话", provideTmpdirInstance((directory) =>
    Effect.gen(function* () {
      const sessions = yield* Session.Service
      const { db } = yield* Database.Service
      const past = yield* sessions.create({ title: "更早的迁移结论" })
      const sample = yield* Effect.forEach(Array.from({ length: 63 }, () => "重复标题"), (title) => sessions.create({ title }))
      const timestamp = Date.now()
      yield* db.update(SessionTable).set({ time_updated: timestamp }).where(inArray(SessionTable.id, sample.map((item) => item.id))).run().pipe(Effect.orDie)
      yield* db.update(SessionTable).set({ time_updated: timestamp - 60_000, time_archived: timestamp })
        .where(eq(SessionTable.id, past.id)).run().pipe(Effect.orDie)

      const input = { projectID: past.projectID, directories: [directory], roots: true, limit: 30 }
      const first = yield* sessions.listGlobal(input)
      expect(first).toHaveLength(30)
      const second = yield* sessions.listGlobal({ ...input, cursor: timestamp, cursorID: first.at(-1)!.id })
      expect(second).toHaveLength(30)
      const third = yield* sessions.listGlobal({ ...input, cursor: timestamp, cursorID: second.at(-1)!.id })
      const ids = [...first, ...second, ...third].map((item) => item.id)
      expect(ids).toEqual(sample.map((item) => item.id).sort().reverse())

      const query = { ...input, search: "迁移结论" }
      expect(yield* sessions.listGlobal(query)).toEqual([])
      const found = yield* sessions.listGlobal({ ...query, archived: true })
      expect(found.map((item) => item.id)).toEqual([past.id])
    })))
})
