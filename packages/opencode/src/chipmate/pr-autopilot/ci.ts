import type { Check, CiAttribution } from "@opencode-ai/core/chipmate/pr-autopilot/types"
import { createHash } from "node:crypto"

export function workflowPath(path?: string) {
  const file = path?.split("@", 1)[0]
  return file &&
    /^(?:(?:\.gitea|\.github)\/workflows\/(?:[\w.-]+\/)*)?[\w.-]+\.ya?ml$/i.test(file) &&
    !file.split("/").some((name) => name === "." || name === "..")
    ? file
    : undefined
}

export function newest(checks: Check[]) {
  return checks.filter(
    (check) =>
      !checks.some(
        (other) =>
          (other.workflow ?? other.name) === (check.workflow ?? check.name) &&
          other.trigger === check.trigger &&
          (other.id > check.id || (other.id === check.id && other.attempt > check.attempt)),
      ),
  )
}

function diagnostics(log?: string) {
  return log
    ?.split("\n")
    .map((line) => line.replace(/^\d{4}-\d\d-\d\dT[\d:.]+Z\s+/, "").trim())
    .filter(
      (line) =>
        /\b(?:error|failed|failure|assertion|undefined reference|panic)\b/i.test(line) &&
        !/^(?:##\[error\])?\s*(?:exit (?:code|status)|process completed|job failed|step failed)/i.test(line),
    )
    .slice(-8)
}

const availability =
  /\b(?:no (?:available |matching )?runners?|runner\s+(?:is\s+)?(?:offline|unavailable)|dial tcp .*: (?:i\/o timeout|connect: connection refused)|temporary failure in name resolution)\b/i

export function attribute(head: Check, base: Check | undefined, comparable: boolean): CiAttribution {
  const evidence = base && { baseRun: base.id, baseAttempt: base.attempt, baseStatus: base.status }
  const failures = head.jobs.filter((job) => job.status === "failure")
  const lines = failures.map((job) => diagnostics(job.log))
  const signature = createHash("sha256")
    .update(
      JSON.stringify(
        failures.map((job, index) => [job.name, lines[index]?.map((line) => line.replace(/\b\d+\b/g, "#"))]).sort(),
      ),
    )
    .digest("hex")
  if (
    failures.length &&
    failures.every(
      (job, index) =>
        job.log && availability.test(job.log) && (lines[index] ?? []).every((line) => availability.test(line)),
    )
  ) {
    return {
      ...evidence,
      kind: "infrastructure",
      signature,
      reason: "失败作业出现 Runner、连接或域名解析故障。先检查运行环境。",
    }
  }
  const unknown = (reason: string): CiAttribution => ({ ...evidence, kind: "unknown", reason, signature })
  if (!base) return unknown("目标分支的准确提交缺少同工作流记录，无法建立 CI 基线。")
  if (!comparable) return unknown("无法确认两个提交的工作流定义一致。")
  if (!failures.length || lines.some((value) => !value?.length)) return unknown("当前失败缺少可用于比对的诊断日志。")
  if (!["failure", "success"].includes(base.status)) return unknown("目标分支工作流尚无可比较的终态。")
  const matched = failures.map((job) => base.jobs.filter((value) => value.name === job.name))
  if (matched.some((jobs) => jobs.length !== 1) || new Set(failures.map((job) => job.name)).size !== failures.length)
    return unknown("目标分支缺少唯一的同名作业或矩阵实例。")
  const jobs = matched.map(([job]) => job)
  if (jobs.every((job) => job.status === "success"))
    return {
      ...evidence,
      kind: "regression",
      signature,
      reason: "目标提交的相同工作流和对应作业通过，当前提交出现新增失败。",
    }
  if (
    jobs.every((job, index) => {
      const prior = diagnostics(job.log)
      return job.status === "failure" && prior?.length && lines[index]?.every((line) => prior.includes(line))
    })
  )
    return { ...evidence, kind: "inherited", signature, reason: "目标提交的同工作流作业包含相同失败诊断。" }
  return unknown("目标提交也有失败或不可比较的作业，需要继续调查差异。")
}
