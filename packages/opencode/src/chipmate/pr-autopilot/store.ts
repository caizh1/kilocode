import { sql } from "drizzle-orm"
import { Effect } from "effect"
import { Database } from "@opencode-ai/core/database/database"
import type { Binding } from "@opencode-ai/core/chipmate/pr-autopilot/types"
import type { Scope } from "../scheduler/store"
import { canReconcile } from "./recovery"

export const makeStore = Effect.gen(function* () {
  const { db } = yield* Database.Service
  const list = (scope: Scope) =>
    db
      .all<{
        data: string
      }>(sql`SELECT data FROM chipmate_pr_binding WHERE scope=${scope.key} AND directory=${scope.directory}`)
      .pipe(Effect.map((rows) => rows.map((row) => JSON.parse(row.data) as Binding)))
  const insert = (scope: Scope, identity: string, binding: Binding) =>
    db.run(sql`INSERT INTO chipmate_pr_binding (id,scope,directory,identity,data)
      VALUES (${binding.id},${scope.key},${scope.directory},${identity},${JSON.stringify(binding)})
      ON CONFLICT(identity) DO NOTHING`)
  const change = (scope: Scope, id: string, update: (binding: Binding) => Binding | undefined, owner?: string) =>
    db.transaction(
      (tx) =>
        Effect.gen(function* () {
          const row = yield* tx.get<{ data: string; lease_owner: string | null; lease_until: number }>(
            sql`SELECT data,lease_owner,lease_until FROM chipmate_pr_binding WHERE id=${id} AND scope=${scope.key} AND directory=${scope.directory}`,
          )
          if (!row) throw new Error("找不到当前项目的 PR")
          if (owner && (row.lease_owner !== owner || row.lease_until < Date.now())) throw new Error("PR 执行租约已失效")
          const current = JSON.parse(row.data) as Binding
          const next = update(current)
          if (!next) return current
          next.version = current.version + 1
          yield* tx.run(sql`UPDATE chipmate_pr_binding SET data=${JSON.stringify(next)} WHERE id=${id}`)
          return next
        }),
      { behavior: "immediate" },
    )
  const claim = (scope: Scope, id: string, owner: string, device: string) =>
    db.transaction(
      (tx) =>
        Effect.gen(function* () {
          const row = yield* tx.get<{ lease_owner: string | null; lease_until: number; data: string }>(
            sql`SELECT lease_owner,lease_until,data FROM chipmate_pr_binding WHERE id=${id} AND scope=${scope.key} AND directory=${scope.directory}`,
          )
          if (!row || row.lease_until >= Date.now()) return
          const binding = JSON.parse(row.data) as Binding
          if (binding.device !== device || !canReconcile(binding) || binding.nextAt > Date.now()) return
          yield* tx.run(
            sql`UPDATE chipmate_pr_binding SET lease_owner=${owner},lease_until=${Date.now() + 30_000},model=0 WHERE id=${id}`,
          )
          return binding
        }),
      { behavior: "immediate" },
    )
  const renew = (id: string, owner: string, write = false) =>
    db.transaction(
      (tx) =>
        Effect.gen(function* () {
          const row = yield* tx.get<{ data: string }>(
            sql`SELECT data FROM chipmate_pr_binding WHERE id=${id} AND lease_owner=${owner} AND lease_until>=${Date.now()}`,
          )
          if (!row) return false
          const binding = JSON.parse(row.data) as Binding
          if (write ? binding.status !== "active" : !canReconcile(binding)) return false
          yield* tx.run(sql`UPDATE chipmate_pr_binding SET lease_until=${Date.now() + 30_000} WHERE id=${id}`)
          return true
        }),
      { behavior: "immediate" },
    )
  const release = (id: string, owner: string) =>
    db.run(
      sql`UPDATE chipmate_pr_binding SET lease_owner=NULL,lease_until=0,model=0 WHERE id=${id} AND lease_owner=${owner}`,
    )
  const suspendModel = (id: string, owner: string) =>
    db.run(sql`UPDATE chipmate_pr_binding SET model=0 WHERE id=${id} AND lease_owner=${owner}`)
  const model = (scope: Scope, id: string, owner: string) =>
    db.transaction(
      (tx) =>
        Effect.gen(function* () {
          const count = yield* tx.get<{ count: number }>(sql`SELECT
        (SELECT count(*) FROM chipmate_scheduled_run WHERE scope=${scope.key} AND status IN ('running','waiting')) +
        (SELECT count(*) FROM chipmate_pr_binding WHERE scope=${scope.key} AND id!=${id} AND model=1 AND lease_until>=${Date.now()}) AS count`)
          if ((count?.count ?? 0) >= 2) return false
          const queued = yield* tx.get(sql`SELECT id FROM chipmate_scheduled_run
            WHERE scope=${scope.key} AND status='queued' LIMIT 1`)
          if (queued && (count?.count ?? 0) >= 1) return false
          const row = yield* tx.get<{ data: string }>(
            sql`SELECT data FROM chipmate_pr_binding WHERE id=${id} AND lease_owner=${owner} AND lease_until>=${Date.now()}`,
          )
          if (!row || (JSON.parse(row.data) as Binding).status !== "active") return false
          yield* tx.run(sql`UPDATE chipmate_pr_binding SET model=1 WHERE id=${id}`)
          return true
        }),
      { behavior: "immediate" },
    )
  return { list, insert, change, claim, renew, release, model, suspendModel }
})
