import path from "node:path"
import { realpath } from "node:fs/promises"
import { Effect } from "effect"
import { Session } from "@/session/session"
import { SessionID } from "@/session/schema"
import { Skill } from "@/skill"
import { editorOwner } from "../editor-ownership"
import { clientFor } from "./context"
import { normalizeDefinition } from "@opencode-ai/core/chipmate/scheduler/session"
import type { SchedulerCommand, TaskDefinition } from "@opencode-ai/core/chipmate/scheduler/types"
import type { Scope } from "./store"

export const boundSession = (scope: Scope, id: string) =>
  Effect.gen(function* () {
    const sessions = yield* Session.Service
    const session = yield* sessions.get(SessionID.make(id))
    if (session.directory !== scope.directory || session.parentID || session.metadata?.ephemeral)
      throw new Error("目标会话不属于当前项目或不可用于定时执行")
    const owner = editorOwner(id)
    if (owner && clientFor(owner, scope.directory).scope.key !== scope.key)
      throw new Error("目标会话不属于当前账号与配置范围")
    return session
  })

// HTTP 管理页与 QA 共用校验，任务保存之前确认会话和显式引用的资源。
export const prepareCommand = (scope: Scope, command: SchedulerCommand, previous?: TaskDefinition) =>
  Effect.gen(function* () {
    if (!["create", "update"].includes(command.action) || !command.definition) return command
    const definition = normalizeDefinition(command.definition, previous)
    if (definition.sessionMode === "bound") yield* boundSession(scope, definition.sessionID!)
    for (const file of definition.resources?.files ?? []) {
      const resolved = yield* Effect.tryPromise(() => realpath(path.resolve(scope.directory, file)))
      const relative = path.relative(scope.directory, resolved)
      if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative))
        throw new Error("参考文件必须位于当前项目目录中")
    }
    if (definition.resources?.skills?.length) {
      const skills = yield* Skill.Service
      for (const name of definition.resources.skills) yield* skills.require(name)
    }
    return { ...command, definition }
  })
