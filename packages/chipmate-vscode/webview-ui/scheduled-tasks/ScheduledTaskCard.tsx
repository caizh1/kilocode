import { For, Show } from "solid-js"
import { BasicTool } from "@chipmate/chipmate-ui/basic-tool"
import { Button } from "@chipmate/chipmate-ui/button"
import type { ToolProps } from "@chipmate/chipmate-ui/message-part"
import type { ScheduleRule, TaskDefinition } from "../../src/shared/scheduled-task"
import { getVSCodeAPI } from "../src/context/vscode"
import { date, Glyph, scheduleText, statusLabels } from "./presentation"
import "./scheduled-task-card.css"
import { sessionMode, taskPrompt } from "@opencode-ai/core/chipmate/scheduler/session"

const actions: Record<string, string> = {
  create: "创建定时任务",
  update: "修改定时任务",
  list: "查询定时任务",
  get: "查看定时任务",
  pause: "暂停定时任务",
  resume: "恢复定时任务",
  delete: "删除定时任务",
  run_now: "立即执行",
  runs: "查询运行历史",
  get_run: "查看运行结果",
  cancel_run: "停止本次运行",
  preview: "预览执行时间",
}
type Result = {
  taskID?: string
  id?: string
  name?: string
  nextAt?: number
  timezone?: string
  status?: string
  schedule?: ScheduleRule
  sessionMode?: "bound" | "new"
  sessionID?: string
  source?: { sessionID: string; messageID: string }
  prompt?: string
  resources?: TaskDefinition["resources"]
}
export function ScheduledTaskCard(props: ToolProps) {
  const result = () => (Array.isArray(props.metadata.result) ? {} : (props.metadata.result ?? {})) as Result
  const items = () =>
    ((Array.isArray(props.metadata.result) ? props.metadata.result : []) as (Result | string)[]).map((item) =>
      typeof item === "string" ? { name: item } : item,
    )
  const action = () => String(props.input.action)
  const failure = () => (action() === "create" ? "创建失败" : "操作未完成")
  const label = () =>
    ({
      create: "已创建",
      update: "已修改",
      pause: "已暂停",
      resume: "已恢复",
      delete: "已删除",
      run_now: "已提交执行",
      cancel_run: "已请求停止",
    })[action()] ?? "操作完成"
  const open = (taskID?: string) => getVSCodeAPI().postMessage({ type: "scheduledTaskAction", action: "open", taskID })
  return (
    <BasicTool
      {...props}
      defaultOpen={props.defaultOpen ?? true}
      icon="history"
      trigger={{ title: actions[action()] ?? "定时任务" }}
    >
      <div
        data-component="scheduled-task-card"
        data-state={
          props.status === "error" ? "error" : action() === "pause" || action() === "delete" ? "muted" : "success"
        }
      >
        <Show
          when={props.status === "completed"}
          fallback={
            <>
              <div class="schedule-card-title">
                <Glyph name={props.status === "error" ? "error" : "clock"} />
                <strong>{props.status === "error" ? failure() : "正在处理任务"}</strong>
              </div>
              <Show when={props.status === "error"}>
                <p>
                  {typeof props.metadata.error === "string"
                    ? props.metadata.error
                    : props.output || "请查看工具返回的错误详情。"}
                </p>
              </Show>
            </>
          }
        >
          <div class="schedule-card-heading">
            <div class="schedule-card-title">
              <Glyph name={action() === "pause" ? "debug-pause" : "pass"} />
              <strong>{label()}</strong>
              <span>{result().name ?? actions[action()]}</span>
            </div>
            <div class="schedule-card-actions">
              <Button size="small" onClick={() => open(result().taskID ?? result().id)}>
                <Glyph name="file-text" />
                查看任务
              </Button>
              <Show
                when={
                  result().id?.startsWith("schedule_") &&
                  result().status !== "deleted" &&
                  ["create", "update", "get", "resume"].includes(action())
                }
              >
                <Button
                  size="small"
                  variant="primary"
                  onClick={() =>
                    getVSCodeAPI().postMessage({ type: "scheduledTaskAction", action: "run_now", taskID: result().id })
                  }
                >
                  <Glyph name="play" />
                  立即执行
                </Button>
              </Show>
              <Show when={sessionMode(result()) === "bound" && result().sessionID}>
                <Button
                  size="small"
                  onClick={() =>
                    getVSCodeAPI().postMessage({
                      type: "scheduledTaskAction",
                      action: "open_session",
                      sessionID: result().sessionID,
                    })
                  }
                >
                  <Glyph name="link-external" />
                  打开绑定会话
                </Button>
              </Show>
            </div>
          </div>
          <TaskMetadata result={result()} action={action()} />
          <For each={items()}>
            {(item) => (
              <p class="schedule-card-item">
                {item.name ?? item.id} <span>{statusLabels[item.status ?? ""] ?? item.status}</span>
              </p>
            )}
          </For>
        </Show>
      </div>
    </BasicTool>
  )
}

function TaskMetadata(props: { result: Result; action: string }) {
  return (
    <>
      <div class="schedule-card-meta">
        <Show when={props.result.schedule}>
          <span>
            <Glyph name="multiple-windows" />
            {sessionMode(props.result) === "new"
              ? "每次新建会话"
              : props.result.source?.sessionID === props.result.sessionID
                ? "继续当前会话"
                : "继续指定会话"}
          </span>
        </Show>
        <Show when={props.action !== "pause" && props.result.schedule}>
          <span>
            <Glyph name="calendar" />
            {scheduleText(props.result.schedule!)}
          </span>
        </Show>
        <Show when={props.action !== "pause" && props.result.timezone}>
          <span>
            <Glyph name="globe" />
            {props.result.timezone}
          </span>
        </Show>
        <Show when={props.action !== "pause" && props.result.nextAt}>
          <span>
            <Glyph name="clock" />
            下次 {date(props.result.nextAt, props.result.timezone)}
          </span>
        </Show>
        <Show when={props.action === "pause"}>
          <span>任务已暂停，不会按计划执行。</span>
        </Show>
      </div>
      <Show when={props.result.prompt}>
        <details class="schedule-card-prompt">
          <summary>已保存的任务指令</summary>
          <pre>{taskPrompt({ prompt: props.result.prompt!, resources: props.result.resources })}</pre>
        </details>
      </Show>
    </>
  )
}
