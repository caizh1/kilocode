import type { Provider } from "@/provider/provider"
import { TaskChanged } from "@/chipmate/scheduler/events"
import { Bus } from "@/bus"
import { Effect, Schema } from "effect"
import { Database } from "@opencode-ai/core/database/database"
import { Tool } from "@/tool/tool"
import { Instance } from "@/chipmate/instance"
import { sessionClient } from "@/chipmate/scheduler/context"
import { makeStore } from "@/chipmate/scheduler/store"
import { Command, Definition } from "@/chipmate/scheduler/schema"
import { isScheduledTurn } from "@/chipmate/scheduler/execution"
import { preview } from "@/chipmate/scheduler/time"
import type { SchedulerCommand } from "@opencode-ai/core/chipmate/scheduler/types"
import { prepareCommand } from "@/chipmate/scheduler/binding"
import { Session } from "@/session/session"
import { Skill } from "@/skill"

const Parameters = Schema.Struct({
  ...Command.fields,
  sessionTarget: Schema.optional(Schema.Literals(["current", "existing", "new"])),
  definition: Schema.optional(
    Schema.Struct({
      ...Definition.fields,
      agent: Schema.optional(Schema.String),
      model: Schema.optional(Definition.fields.model),
      timeoutMinutes: Schema.optional(Schema.Int),
    }),
  ),
})

export const ScheduledTaskTool = Tool.define(
  "scheduled_task",
  Effect.gen(function* () {
    const { db } = yield* Database.Service
    const sessions = yield* Session.Service
    const skills = yield* Skill.Service
    return {
      description:
        "管理当前项目定时任务。创建默认继续当前 QA 会话并继承 Agent/模型；sessionTarget=current/existing/new，existing 需 definition.sessionID。修改不传 sessionTarget 则保持会话模式。独立任务(new)须将已确认的目标、范围、约束、资源、输出与停止条件写入完整 prompt；可在 resources 指定项目文件和技能。先查询真实 ID/版本再修改。使用明确时区，间隔至少1分钟，weekly 星期一为1。返回保存的真实记录与完整指令。",
      parameters: Parameters,
      execute: (input: Schema.Schema.Type<typeof Parameters>, ctx: Tool.Context) =>
        Effect.gen(function* () {
          if (isScheduledTurn(ctx.sessionID, ctx.messages.findLast((item) => item.info.role === "user")?.info.id))
            throw new Error("定时执行不能管理定时任务")
          const model = ctx.extra?.model as Provider.Model | undefined
          const client = sessionClient(ctx.sessionID, Instance.directory)
          const store = makeStore(db)
          let command = structuredClone(input) as SchedulerCommand
          command.key = `${ctx.messageID}:${ctx.callID ?? "scheduled"}`
          if (command.definition && input.action === "create") {
            command.definition.agent ||= ctx.agent
            command.definition.timeoutMinutes ??= 60
            if (model) command.definition.model ??= { providerID: model.providerID, modelID: model.id }
          }
          const previous =
            command.action === "update"
              ? (yield* store.tasks(client.scope)).find((task) => task.id === command.taskID)
              : undefined
          if (command.definition && ["create", "update"].includes(command.action)) {
            const target =
              input.sessionTarget ??
              (command.action === "create"
                ? command.definition.sessionID
                  ? "existing"
                  : command.definition.sessionMode === "new"
                    ? "new"
                    : "current"
                : undefined)
            if (target === "current")
              Object.assign(command.definition, { sessionMode: "bound", sessionID: ctx.sessionID })
            if (target === "existing") {
              if (!command.definition.sessionID) throw new Error("existing 必须指定目标会话")
              command.definition.sessionMode = "bound"
            }
            if (target === "new") {
              command.definition.sessionMode = "new"
              delete command.definition.sessionID
            }
            if (command.action === "update" && !target && previous) {
              command.definition.sessionMode = previous.sessionMode
              command.definition.sessionID = previous.sessionID
            }
            command = yield* prepareCommand(client.scope, command, previous).pipe(
              Effect.provideService(Session.Service, sessions),
              Effect.provideService(Skill.Service, skills),
            )
          }
          if (
            command.definition &&
            command.definition.agent !==
              (command.action === "update"
                ? (yield* store.tasks(client.scope)).find((task) => task.id === command.taskID)?.agent
                : ctx.agent) &&
            ["create", "update"].includes(command.action)
          ) {
            yield* ctx.ask({
              permission: "scheduled_task",
              patterns: ["change_agent"],
              always: [],
              forceAsk: true,
              metadata: {
                message: `将定时任务执行模式从 ${ctx.agent} 改为 ${command.definition.agent}`,
                targetAgent: command.definition.agent,
              },
            })
          }
          yield* ctx.ask({
            permission: "scheduled_task",
            patterns: [input.action],
            always: ["*"],
            metadata: { action: input.action },
          })
          const result =
            command.action === "list"
              ? yield* store.tasks(client.scope)
              : command.action === "runs"
                ? (yield* store.runs(client.scope)).filter((item) => !command.taskID || item.taskID === command.taskID)
                : command.action === "preview"
                  ? preview(command.definition!)
                  : yield* store.command(
                      client.scope,
                      command,
                      Date.now(),
                      command.action === "create" ? { sessionID: ctx.sessionID, messageID: ctx.messageID } : undefined,
                    )
          if (["create", "update", "pause", "resume", "delete"].includes(command.action)) {
            const id =
              result && typeof result === "object" && "id" in result ? String(result.id) : (command.taskID ?? "")
            yield* Effect.promise(() => Bus.publish(Instance.current, TaskChanged, { taskID: id }))
          }
          return { title: "定时任务", metadata: { action: command.action, result }, output: JSON.stringify(result) }
        }).pipe(Effect.orDie),
    }
  }),
)
