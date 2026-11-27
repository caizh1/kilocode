import type { Binding } from "@opencode-ai/core/chipmate/pr-autopilot/types"

export function canReconcile(binding: Binding) {
  return binding.status === "active" || binding.runs.some((run) => ["uncertain", "publishing"].includes(run.status))
}
