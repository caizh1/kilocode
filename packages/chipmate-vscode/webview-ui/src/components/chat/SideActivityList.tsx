/** @jsxImportSource solid-js */
import type { SessionSideActivityResponse } from "@chipmate/sdk/v2/client"
import { createEffect, createMemo, createSignal, For, Show } from "solid-js"
import { createStore, reconcile } from "solid-js/store"

type Item = SessionSideActivityResponse["items"][number]
const states = {
  running: { icon: "loading", order: 0 },
  waiting: { icon: "clock", order: 1 },
  failed: { icon: "error", order: 2 },
  other: { icon: "info", order: 3 },
  cancelled: { icon: "circle-slash", order: 3 },
  done: { icon: "check", order: 4 },
} as const

export function activityTone(state: string): keyof typeof states {
  switch (state) {
    case "处理中":
    case "命令运行中":
    case "工具调用中":
    case "工具准备中":
      return "running"
    case "等待批准":
    case "等待回答":
    case "等待恢复":
    case "等待重试":
    case "状态待确认":
      return "waiting"
    case "失败":
    case "已超时":
    case "已拒绝":
      return "failed"
    case "已取消":
      return "cancelled"
    case "已完成":
      return "done"
    default:
      return "other"
  }
}

type Row = { id: string; item: Item; count: number; tone: keyof typeof states }

function activityRows(items: Item[]) {
  const rows = new Map<string, Row>()
  for (const item of items) {
    const group =
      item.tool === "task" && !item.command && !item.output && item.outputAt === undefined && item.exit === undefined
    const id = group ? `task:${item.state}` : item.id
    const existing = rows.get(id)
    if (existing) existing.count++
    else rows.set(id, { id, item, count: 1, tone: activityTone(item.state) })
  }
  return Array.from(rows.values()).sort((a, b) => states[a.tone].order - states[b.tone].order)
}

function ActivityEntry(props: { row: Row; stale: boolean; now: number }) {
  const item = () => props.row.item
  const running = () => props.row.tone === "running"
  const uncertain = () => props.stale && (running() || props.row.tone === "waiting")
  const tone = () => (uncertain() ? "waiting" : props.row.tone)
  const inspectable = () => !!(item().command || item().output || item().outputAt !== undefined)
  const taskSummary = () =>
    item().tool === "task" && !inspectable() && item().exit === undefined && !running() && props.row.tone !== "waiting"
  const label = () => {
    if (item().command) return item().command
    if (item().tool !== "task") return item().tool
    const task = props.row.count > 1 ? `${props.row.count} 个子任务` : "子任务"
    return taskSummary() ? task + item().state : task
  }
  const status = () => {
    if (uncertain()) return "状态待确认"
    if (item().state === "命令运行中") return `已运行 ${Math.max(0, Math.floor((props.now - item().start) / 1000))} 秒`
    if (item().exit !== undefined) return `${item().state} · 退出码 ${item().exit}`
    return item().state
  }
  const preview = createMemo(() =>
    item()
      .output?.trimEnd()
      .split(/[\r\n]/)
      .at(-1),
  )
  const lastOutput = () => {
    const time = item().outputAt
    return time === undefined ? undefined : new Date(time).toLocaleTimeString()
  }
  const [open, setOpen] = createSignal(false)
  const chevron = () => <span class="codicon codicon-chevron-right side-activity-chevron" aria-hidden="true" />
  const line = (disclosure = false) => (
    <>
      <span
        class={`side-activity-icon codicon codicon-${states[tone()].icon}`}
        classList={{ "codicon-modifier-spin": tone() === "running" }}
        aria-hidden="true"
      />
      <span class="side-activity-label" classList={{ "side-activity-command": !!item().command }} title={label()}>
        {label()}
      </span>
      <Show when={!taskSummary()}>
        <span class="side-activity-meta">{status()}</span>
      </Show>
      <Show when={disclosure}>{chevron()}</Show>
    </>
  )
  return (
    <div class="side-activity-row" data-tone={tone()}>
      <Show when={running() || !inspectable()}>
        <div class="side-activity-line">{line()}</div>
      </Show>
      <Show when={inspectable()}>
        <details class="side-activity-details" onToggle={(event) => setOpen(event.currentTarget.open)}>
          <summary
            class={running() ? "side-activity-preview" : "side-activity-line"}
            aria-label={running() ? `${preview() ? "最近输出" : "命令详情"} · ${label()}` : undefined}
          >
            <Show when={running()} fallback={line(true)}>
              {chevron()}
              <span>{preview() ? "最近输出" : "命令详情"}</span>
              <Show when={preview()}>{(text) => <code>{text()}</code>}</Show>
            </Show>
          </summary>
          <Show when={open()}>
            <div class="side-activity-log">
              <Show when={item().command}>{(command) => <code>{command()}</code>}</Show>
              <Show when={lastOutput()}>{(time) => <small>最后输出 {time()}</small>}</Show>
              <Show when={item().output}>{(output) => <pre>{output()}</pre>}</Show>
            </div>
          </Show>
        </details>
      </Show>
    </div>
  )
}

export function SideActivityList(props: { snapshot: SessionSideActivityResponse; stale: boolean; now: number }) {
  const [rows, setRows] = createStore<Row[]>([])
  // 按调用或聚合状态复用行，输出刷新、排序和命令结束时保留用户打开的明细及键盘焦点。
  createEffect(() => setRows(reconcile(activityRows(props.snapshot.items))))
  return (
    <For each={rows} fallback={<p class="side-activity-note">暂无工具活动</p>}>
      {(row) => <ActivityEntry row={row} stale={props.stale} now={props.now} />}
    </For>
  )
}
