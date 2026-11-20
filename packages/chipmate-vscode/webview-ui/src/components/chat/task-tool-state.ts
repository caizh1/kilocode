import type { ToolPart } from "../../types/messages"

function isTaskSearch(part: ToolPart) {
  return part.tool === "chipmate_local_recall" && part.state.input?.mode === "search"
}

export function taskLogEntries(parts: readonly ToolPart[]) {
  const entries: Array<{ part: ToolPart; searches?: ToolPart[] }> = []
  for (const part of parts) {
    if (!isTaskSearch(part)) {
      entries.push({ part })
      continue
    }
    const previous = entries.at(-1)?.searches
    if (previous) previous.push(part)
    else entries.push({ part, searches: [part] })
  }
  return entries
}

export function taskSearchCount(part: ToolPart) {
  if (part.state.status !== "completed") return
  const title = part.state.title
  if (title?.endsWith(" (no results)")) return 0
  const count = title?.match(/ \((\d+) results\)$/)?.[1]
  if (count !== undefined) return Number(count)
}

export function taskRunning(status: string | undefined) {
  return status === "pending" || status === "running"
}

export function taskVisible(open: boolean | undefined, id: string | undefined) {
  return open ? id : undefined
}

export function taskResult(output: string | undefined, id: string | undefined) {
  if (id || typeof output !== "string") return
  const match = /<task_result>\s*([\s\S]*?)\s*<\/task_result>/.exec(output)
  return match?.[1] ?? output
}
