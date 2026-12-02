import { expect } from "bun:test"
import { eq, sql } from "drizzle-orm"
import { Effect } from "effect"
import { Database } from "@opencode-ai/core/database/database"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { SessionProjector } from "@opencode-ai/core/session/projector"
import { MessageTable, PartTable } from "@opencode-ai/core/session/sql"
import { ProviderV2 } from "@opencode-ai/core/provider"
import { ModelV2 } from "@opencode-ai/core/model"
import { aroundInput, cacheLargeInputs, inputPage } from "../../src/chipmate/session/input-directory"
import { Session } from "../../src/session/session"
import { MessageV2 } from "../../src/session/message-v2"
import { MessageID, PartID } from "../../src/session/schema"
import { seedProject } from "../fixture/fixture"
import { testEffect } from "../lib/effect"

const it = testEffect(LayerNode.compile(LayerNode.group([Session.node, SessionProjector.node, Database.node])))

it.instance(
  "目录以稳定游标跨过压缩、附件和同毫秒历史，远跳只取目标附近正文",
  () =>
    Effect.gen(function* () {
      yield* seedProject
      const session = yield* (yield* Session.Service).create({ title: "目录游标与缓存" })
      const { db } = yield* Database.Service
      const ids = Array.from({ length: 165 }, () => MessageID.ascending())
      const user = {
        role: "user" as const,
        time: { created: 1000 },
        agent: "code",
        model: { providerID: ProviderV2.ID.make("test"), modelID: ModelV2.ID.make("test") },
      }
      for (const id of ids) {
        yield* db
          .insert(MessageTable)
          .values({ id, session_id: session.id, time_created: 1000, data: user })
          .run()
          .pipe(Effect.orDie)
      }
      const large = "开头".repeat(50_000) + "罕见线索 ÉPONGE"
      const parts: (typeof PartTable.$inferInsert)[] = [
        { data: { type: "text", text: large }, message_id: ids[1]! },
        {
          data: { type: "file", filename: "设备日志.txt", mime: "text/plain", url: "file:///fixture" },
          message_id: ids[3]!,
        },
        { data: { type: "text", text: "指令", synthetic: true }, message_id: ids[4]! },
        { data: { type: "text", text: "请压缩" }, message_id: ids[5]! },
        { data: { type: "compaction", auto: false }, message_id: ids[5]! },
        { data: { type: "text", text: "可见前缀" }, message_id: ids[6]! },
        { data: { type: "text", text: "撤回尾部" }, message_id: ids[6]! },
        { data: { type: "text", text: "最新提问" }, message_id: ids.at(-1)! },
      ].map((p) => ({
        ...p,
        data: p.data as (typeof PartTable.$inferInsert)["data"],
        id: PartID.ascending(),
        session_id: session.id,
        time_updated: 100,
      }))
      yield* db.insert(PartTable).values(parts).run().pipe(Effect.orDie)
      const recent = yield* inputPage({ sessionID: session.id })
      expect(recent.items.map((i) => i.messageID)).toEqual([ids.at(-1)!])
      const middle = yield* inputPage({ sessionID: session.id, before: recent.next })
      expect(middle.next).toBeDefined()
      const early = yield* inputPage({ sessionID: session.id, before: middle.next })
      expect([...middle.items, ...early.items].map((i) => i.messageID)).toEqual([ids[6]!, ids[3]!, ids[1]!])
      expect(early.next).toBeUndefined()
      const boundary = { messageID: ids[6]!, partID: parts[6]!.id }
      const read = (query?: string) => inputPage({ sessionID: session.id, query, revert: boundary })
      expect((yield* read()).items.map((i) => i.preview)).toEqual(["可见前缀", "设备日志.txt", large.slice(0, 96)])
      for (const query of ["罕见线索", "éponge", "日志", "指令", "撤回"]) {
        expect((yield* read(query)).items.map((i) => i.messageID)).toEqual(
          query === "日志" ? [ids[3]!] : ["罕见线索", "éponge"].includes(query) ? [ids[1]!] : [],
        )
      }
      const anchor = yield* aroundInput(session.id, ids[53]!, 12)
      const body = yield* MessageV2.page({ sessionID: session.id, limit: 12, before: MessageV2.cursor.encode(anchor!) })
      expect(body.items.map((m) => m.info.id)).toContain(ids[53]!)
      expect(body.items).toHaveLength(12)
      const count = () =>
        db
          .get<{ n: number }>(sql`SELECT count(*) AS n FROM chipmate_input_preview WHERE part_id=${parts[0]!.id}`)
          .pipe(Effect.orDie)
      expect((yield* count())?.n).toBe(1)
      yield* db
        .update(PartTable)
        .set({
          time_updated: 101,
          data: { type: "text", text: "修改" + large } as (typeof PartTable.$inferInsert)["data"],
        })
        .where(eq(PartTable.id, parts[0]!.id))
        .run()
        .pipe(Effect.orDie)
      yield* cacheLargeInputs([
        { id: parts[0]!.id, messageID: ids[1]!, sessionID: session.id, type: "text", text: "修改" + large },
      ])
      const saved = yield* db
        .get<{
          revision: number
          preview: string
        }>(sql`SELECT revision,preview FROM chipmate_input_preview WHERE part_id=${parts[0]!.id}`)
        .pipe(Effect.orDie)
      expect(saved).toEqual({ revision: 101, preview: ("修改" + large).slice(0, 96) })
      expect((yield* read()).items.at(-1)?.preview.startsWith("修改")).toBe(true)
      yield* db.delete(PartTable).where(eq(PartTable.id, parts[0]!.id)).run().pipe(Effect.orDie)
      expect((yield* count())?.n).toBe(0)
    }),
  { git: true },
)
