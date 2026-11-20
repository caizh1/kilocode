import "./presentation.css"
import { createUniqueId } from "solid-js"
import { Select } from "@chipmate/chipmate-ui/select"
import type { ScheduleRule } from "../../src/shared/scheduled-task"

export const statusLabels: Record<string, string> = {
  enabled: "已启用",
  paused: "已暂停",
  finished: "已结束",
  deleted: "已删除",
  queued: "排队中",
  running: "运行中",
  waiting: "等待用户",
  completed: "成功",
  failed: "失败",
  cancelled: "已取消",
  interrupted: "已中断",
  skipped: "已跳过",
}
const icons: Record<string, string> = {
  enabled: "play",
  paused: "debug-pause",
  finished: "check",
  deleted: "trash",
  queued: "clock",
  running: "sync",
  waiting: "comment-discussion",
  completed: "pass",
  failed: "error",
  cancelled: "circle-slash",
  interrupted: "debug-disconnect",
  skipped: "history",
}
export function Glyph(props: { name: string }) {
  return <span class={`codicon codicon-${props.name}`} aria-hidden="true" />
}
export function Status(props: { value: string }) {
  return (
    <span class="schedule-status" data-status={props.value}>
      <Glyph name={icons[props.value] ?? "circle-outline"} />
      {statusLabels[props.value] ?? props.value}
    </span>
  )
}
export const projectName = (value: string) => value.split(/[/\\]/).filter(Boolean).at(-1) ?? value
export const date = (value?: number | null, timezone?: string) =>
  value
    ? new Date(value).toLocaleString("zh-CN", {
        timeZone: timezone,
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
        hour12: false,
      })
    : "—"
export function scheduleText(rule: ScheduleRule) {
  if (rule.kind === "interval")
    return rule.minutes % 60 === 0 ? `每 ${rule.minutes / 60} 小时` : `每 ${rule.minutes} 分钟`
  if (rule.kind === "once") return `一次性 · ${date(Date.parse(rule.at))}`
  if (rule.kind === "monthly") return `每月 ${rule.day} 日 ${rule.time}`
  const days = [...rule.days].sort().join(",")
  const label =
    days === "1,2,3,4,5"
      ? "工作日"
      : days === "1,2,3,4,5,6,7"
        ? "每天"
        : `周${rule.days.map((day) => "一二三四五六日"[day - 1]).join("、")}`
  return `${label} ${rule.time}`
}
export function Choice(props: {
  label: string
  value: string
  values: string[]
  change(value: string): void
  display?(value: string): string
  disabled?: boolean
  icon?: string
  valueIcon?: string
  hideLabel?: boolean
  open?: boolean
  onOpenChange?(open: boolean): void
}) {
  const label = createUniqueId()
  const trigger = createUniqueId()
  return (
    <div class="schedule-field" data-icon={!!props.icon}>
      <label id={label} for={trigger}>
        {props.icon && <Glyph name={props.icon} />}
        <span classList={{ "sr-only": props.hideLabel }}>{props.label}</span>
      </label>
      <div class="schedule-select-control" data-prefix={!!props.valueIcon}>
        {props.valueIcon && (
          <label class="schedule-select-prefix" for={trigger} aria-hidden="true">
            <Glyph name={props.valueIcon} />
          </label>
        )}
        <Select
          options={props.values}
          current={props.value}
          label={props.display}
          disabled={props.disabled}
          open={props.open}
          onOpenChange={props.onOpenChange}
          triggerProps={{ id: trigger, "aria-labelledby": label }}
          onSelect={(value) => value !== undefined && props.change(value)}
        />
      </div>
    </div>
  )
}
