import { For, Show } from "solid-js"
import { Button } from "@chipmate/chipmate-ui/button"
import type { ScheduledRun, ScheduledTask, SchedulerCommand } from "../../src/shared/scheduled-task"
import { date, Glyph, scheduleText, Status } from "./presentation"

export function TaskList(props: {
  tasks: ScheduledTask[]
  runs: ScheduledRun[]
  busy: boolean
  selected?: string
  edit(task: ScheduledTask): void
  create(): void
  send(command: SchedulerCommand, directory: string): void
  open(run: ScheduledRun): void
}) {
  const waiting = (task: ScheduledTask) => props.runs.find((run) => run.taskID === task.id && run.status === "waiting")
  return (
    <section aria-label="任务列表" class="schedule-panel schedule-list">
      <Show
        when={props.tasks.length}
        fallback={
          <div class="schedule-empty">
            <Glyph name="history" />
            <h2>暂无定时任务</h2>
            <p>在 QA 中描述工作内容和时间，或新建一个任务。</p>
            <Button variant="primary" onClick={props.create}>
              <Glyph name="add" />
              新建任务
            </Button>
          </div>
        }
      >
        <div class="schedule-table-head schedule-task-columns" aria-hidden="true">
          <span>任务名称</span>
          <span>执行计划</span>
          <span>下次执行</span>
          <span>状态</span>
          <span>操作</span>
        </div>
        <For each={props.tasks}>
          {(task) => (
            <article class="schedule-row schedule-task-columns" data-selected={props.selected === task.id}>
              <div class="schedule-summary">
                <div class="schedule-title-line">
                  <Glyph name={waiting(task) ? "pass" : task.schedule.kind === "interval" ? "beaker" : "file-text"} />
                  <button class="schedule-title" onClick={() => props.edit(task)}>
                    {task.name}
                  </button>
                </div>
                <p class="schedule-excerpt">{task.prompt}</p>
                <small>
                  <Glyph name="globe" />
                  {task.timezone}
                </small>
              </div>
              <span class="schedule-rule">
                <Glyph name={task.schedule.kind === "interval" ? "sync" : "calendar"} />
                {scheduleText(task.schedule)}
              </span>
              <span class="schedule-next">
                <Glyph name="clock" />
                {date(task.nextAt, task.timezone)}
              </span>
              <Status value={waiting(task) ? "waiting" : task.status} />
              <div class="schedule-actions">
                <Button
                  size="small"
                  variant="ghost"
                  disabled={props.busy}
                  onClick={() => props.send({ action: "run_now", taskID: task.id }, task.directory)}
                >
                  <Glyph name="play" />
                  立即执行
                </Button>
                <Button size="small" variant="ghost" disabled={props.busy} onClick={() => props.edit(task)}>
                  <Glyph name="edit" />
                  编辑
                </Button>
                <Button
                  size="small"
                  variant="ghost"
                  disabled={props.busy}
                  onClick={() =>
                    props.send(
                      {
                        action: task.status === "enabled" ? "pause" : "resume",
                        taskID: task.id,
                        version: task.version,
                      },
                      task.directory,
                    )
                  }
                >
                  <Glyph name={task.status === "enabled" ? "debug-pause" : "play"} />
                  {task.status === "enabled" ? "暂停" : "恢复"}
                </Button>
                <Button
                  size="small"
                  variant="ghost"
                  disabled={props.busy}
                  onClick={() =>
                    props.send({ action: "delete", taskID: task.id, version: task.version }, task.directory)
                  }
                >
                  <Glyph name="trash" />
                  删除
                </Button>
                <Show when={waiting(task)}>
                  {(run) => (
                    <Button size="small" variant="ghost" class="schedule-link" onClick={() => props.open(run())}>
                      <Glyph name="comment-discussion" />
                      处理请求
                    </Button>
                  )}
                </Show>
              </div>
            </article>
          )}
        </For>
      </Show>
      <footer class="schedule-panel-note">
        <Glyph name="info" />
        仅在项目打开且后端连接时执行
      </footer>
    </section>
  )
}
