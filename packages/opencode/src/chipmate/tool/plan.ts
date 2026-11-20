import { Effect, Schema } from "effect"
import * as Tool from "@/tool/tool"
import { InstanceState } from "@/effect/instance-state"
import { Session } from "@/session/session"
import { Database } from "@opencode-ai/core/database/database"
import { planWrites, type PlanWriteCursor } from "@/chipmate/session/history-metadata"
import { PlanFile } from "@/chipmate/plan-file"
import EXIT_DESCRIPTION from "@/tool/plan-exit.txt"

export const Parameters = Schema.Struct({
  path: Schema.optional(
    Schema.String.annotate({
      description:
        "Optional workspace-local path to the finalized plan file. Pass this when you saved the plan somewhere other than the provided plan file path.",
    }),
  ),
})

type Params = Schema.Schema.Type<typeof Parameters>

export const PlanExitTool = Tool.define(
  "plan_exit",
  Effect.gen(function* () {
    const session = yield* Session.Service
    const database = yield* Database.Service

    return {
      description: EXIT_DESCRIPTION,
      parameters: Parameters,
      execute: (params: Params, ctx: Tool.Context) =>
        Effect.gen(function* () {
          const instance = yield* InstanceState.context
          const info = yield* session.get(ctx.sessionID)
          // resolved may be undefined even for a legit path (e.g. the non-git
          // global plans dir), so still fall through to locate()'s recovery.
          const resolved = params.path ? PlanFile.resolve(params.path, instance) : undefined
          const target = resolved ?? Session.plan(info, instance)
          // 优先读取实际计划文件；回退恢复按页逆序查找，不累计全量工具正文。
          const file = yield* Effect.gen(function* () {
            const saved = yield* Effect.promise(() => PlanFile.locate(target, [], info, instance, ctx.agent))
            if (saved) return saved
            let before: PlanWriteCursor | undefined
            while (true) {
              const page = yield* planWrites({ sessionID: ctx.sessionID, agent: ctx.agent, before }).pipe(Effect.provideService(Database.Service, database))
              const found = yield* Effect.promise(() => PlanFile.fromPaths(page.map((row) => row.path), target, instance))
              if (found) return found
              if (page.length < 50) return
              before = page.at(-1)!
            }
          })
          if (!file) {
            const plan = PlanFile.display(target, instance)
            const rejected = params.path && !resolved
            const hint = rejected
              ? `The path "${params.path}" you passed can't be used directly — it's outside the project, or it's a directory rather than a file. `
              : ""
            return yield* Effect.fail(
              new Error(
                `Plan file not found at ${plan}. ${hint}Write the plan file first, or call plan_exit with the exact path of the file you wrote.`,
              ),
            )
          }
          const plan = PlanFile.display(file, instance)
          return {
            title: "Planning complete",
            output: `Plan is ready at ${plan}. Ending planning turn.`,
            metadata: { plan },
          }
        }).pipe(Effect.orDie),
    }
  }),
)
