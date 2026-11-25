export type RecordData = Record<string, unknown>

export function record(value: unknown): RecordData {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("会话记录格式无效")
  return value as RecordData
}

export function text(value: unknown) {
  if (typeof value !== "string") throw new Error("会话文本格式无效")
  return value
}

export function list(value: unknown) {
  if (!Array.isArray(value)) throw new Error("会话列表格式无效")
  return value
}

export function displayText(value: unknown) {
  return typeof value === "string"
    ? value.replace(/data:[^,\s"'<>]{0,160};base64,[a-z0-9+/_=-]+/giu, "[内嵌文件数据]")
    : ""
}

export function clean(value: unknown, depth = 0): unknown {
  if (depth > 32) return "[嵌套过深的历史记录]"
  if (typeof value === "string") return displayText(value)
  if (!value || typeof value !== "object") return value
  if (Array.isArray(value)) return value.map((entry) => clean(entry, depth + 1))
  return Object.fromEntries(
    Object.entries(value)
      .filter(
        ([key]) =>
          !/^(?:attachments|providerMetadata|providerOptions|authorization|apiKey|encryptedContent|signature|__proto__|constructor|prototype)$/iu.test(
            key,
          ),
      )
      .map(([key, entry]) => [key, clean(entry, depth + 1)]),
  )
}

export function visiblePart(input: RecordData): RecordData {
  const data = record(clean(input))
  switch (data.type) {
    case "file": {
      const source = data.source && typeof data.source === "object" ? record(data.source) : {}
      const selection = source.text && typeof source.text === "object" ? record(source.text) : {}
      const filename = displayText(data.filename) || displayText(source.path) || "历史文件"
      const excerpt = displayText(selection.value)
      return { type: "text", text: [`文件引用：${filename}`, excerpt].filter(Boolean).join("\n"), ignored: !excerpt }
    }
    case "snapshot":
      return { type: "text", text: "", ignored: true }
    case "patch":
      return { type: "text", text: `变更文件：${list(data.files).join("、")}`, ignored: true }
    case "subtask":
      return {
        type: "text",
        text: `子任务：${displayText(data.description)}\n${displayText(data.prompt)}`,
        ignored: true,
      }
    case "step-start":
    case "step-finish": {
      const { snapshot: _snapshot, ...rest } = data
      return rest
    }
    case "tool": {
      const state = record(data.state)
      if (state.status === "running" || state.status === "pending") {
        const start = state.status === "running" ? record(state.time).start : 0
        return {
          ...data,
          state: {
            status: "error",
            input: state.input,
            error: "原会话中的工具调用未完成",
            time: { start, end: start },
          },
        }
      }
      const original = record(input.state)
      const files = Array.isArray(original.attachments)
        ? original.attachments.map((file: unknown) => displayText(record(file).filename)).filter(Boolean)
        : []
      const output =
        state.status === "completed" && files.length
          ? { ...state, output: `${displayText(state.output)}\n历史文件：${files.join("、")}` }
          : state
      return { ...data, state: output }
    }
    default:
      return data
  }
}

export function visibleMessage(input: RecordData): RecordData {
  const {
    system: _system,
    editorContext: _editorContext,
    tools: _tools,
    chipmateColleagueHistory: _history,
    ...data
  } = record(clean(input))
  return data.role === "assistant" ? { ...data, path: { cwd: "", root: "" }, cost: 0 } : data
}

