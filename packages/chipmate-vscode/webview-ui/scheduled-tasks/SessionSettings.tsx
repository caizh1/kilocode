import { Show, createSignal } from "solid-js"
import { Button } from "@chipmate/chipmate-ui/button"
import type { TaskDefinition, SchedulerOptions } from "../../src/shared/scheduled-task"
import { Choice, Glyph } from "./presentation"

export function validSession(draft: TaskDefinition, options?: SchedulerOptions) {
  return options?.sessions.find((item) => item.id === draft.sessionID)
}

export function SessionSettings(props: {
  draft: TaskDefinition
  options?: SchedulerOptions
  pauseReason?: string
  patch(value: Partial<TaskDefinition>): void
  openSession(sessionID: string): void
  inspectPrompt(): void
}) {
  const bound = () => props.draft.sessionMode === "bound"
  const target = () => validSession(props.draft, props.options)
  const [selecting, setSelecting] = createSignal(false)
  return (
    <div class="schedule-session-settings">
      <Choice
        label="会话方式"
        valueIcon="multiple-windows"
        value={bound() ? "继续指定会话" : "每次新建会话"}
        values={["每次新建会话", "继续指定会话"]}
        change={(value) =>
          props.patch({ sessionMode: value === "继续指定会话" ? "bound" : "new", sessionID: undefined })
        }
      />
      <Show when={bound()}>
        <div class="schedule-session-target">
          <Choice
            label="目标会话"
            open={selecting()}
            onOpenChange={setSelecting}
            valueIcon="comment-discussion"
            value={props.draft.sessionID ?? ""}
            values={["", ...(props.options?.sessions.map((item) => item.id) ?? [])]}
            display={(value) =>
              props.options?.sessions.find((item) => item.id === value)?.title ?? (value || "请选择目标会话")
            }
            change={(sessionID) => props.patch({ sessionID })}
          />
          <Button disabled={!target()} onClick={() => props.openSession(props.draft.sessionID!)}>
            <Glyph name="link-external" />
            打开会话
          </Button>
        </div>
      </Show>
      <div class="schedule-context-info">
        <Glyph name="info" />
        <span>{bound() ? "执行时使用此会话的最新上下文。" : "仅使用已保存的任务指令和明确引用的资源。"}</span>
        <Show when={!bound()}>
          <Button size="small" onClick={props.inspectPrompt}>
            <Glyph name="go-to-file" />
            检查任务指令
          </Button>
        </Show>
      </div>
      <Show when={bound() && props.options && props.draft.sessionID && !target()}>
        <div role="alert" class="schedule-binding-warning">
          <Glyph name="warning" />
          <div>
            <strong>绑定会话已失效</strong>
            <p>{props.pauseReason ?? "请选择当前项目的有效会话后保存。"}</p>
            <small>{props.draft.sessionID}</small>
          </div>
          <Button onClick={() => setSelecting(true)}>
            <Glyph name="refresh" />
            重新选择会话
          </Button>
        </div>
      </Show>
    </div>
  )
}
