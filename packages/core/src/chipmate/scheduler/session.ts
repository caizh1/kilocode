import type { TaskDefinition } from "./types"

// 旧数据只有 sessionID。历史快照在读取时解释，原始记录保持不变。
export function sessionMode(value: Pick<TaskDefinition, "sessionMode" | "sessionID">) {
  return value.sessionMode ?? (value.sessionID ? "bound" : "new")
}

export function normalizeDefinition(value: TaskDefinition, previous?: TaskDefinition): TaskDefinition {
  const mode = value.sessionMode ?? (value.sessionID ? "bound" : previous ? sessionMode(previous) : "new")
  const result: TaskDefinition = {
    name: value.name,
    prompt: value.prompt,
    timezone: value.timezone,
    schedule: value.schedule,
    agent: value.agent,
    model: value.model,
    timeoutMinutes: value.timeoutMinutes,
    ...(value.variant === undefined ? {} : { variant: value.variant }),
    ...(value.resources === undefined ? {} : { resources: value.resources }),
    sessionMode: mode,
    sessionID: value.sessionID,
  }
  if (mode === "new") delete result.sessionID
  else result.sessionID ??= previous?.sessionID
  if (mode === "bound" && !result.sessionID) throw new Error("请选择有效的目标会话")
  return result
}

export function taskPrompt(definition: Pick<TaskDefinition, "prompt" | "resources">) {
  const files = definition.resources?.files ?? []
  const skills = definition.resources?.skills ?? []
  return [
    definition.prompt,
    ...(files.length ? [`参考项目文件\n${files.map((file) => `- ${file}`).join("\n")}`] : []),
    ...(skills.length ? [`使用指定技能\n${skills.map((skill) => `- ${skill}`).join("\n")}`] : []),
  ].join("\n\n")
}
