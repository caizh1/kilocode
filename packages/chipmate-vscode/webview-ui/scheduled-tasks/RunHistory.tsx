import { For, Show, createSignal } from "solid-js"
import { Button } from "@chipmate/chipmate-ui/button"
import type { ScheduledRun, SchedulerCommand } from "../../src/shared/scheduled-task"
import { acquireAppearanceApi } from "../appearance/api"
import { date, Glyph, Status } from "./presentation"
import { sessionMode, taskPrompt } from "@opencode-ai/core/chipmate/scheduler/session"

export function RunHistory(props: {
  runs: ScheduledRun[]
  sessions?: { id: string; title: string }[]
  busy: boolean
  send(command: SchedulerCommand, directory: string): void
}) {
  const [selected, setSelected] = createSignal<string>()
  const detail = () => props.runs.find((run) => run.id === selected())
  const open = (run: ScheduledRun) =>
    acquireAppearanceApi().postMessage({
      type: "scheduler.openSession",
      sessionID: run.sessionID!,
      directory: run.directory,
    })
  return (
    <section aria-label="运行历史" class="schedule-history" data-detail={!!detail()}>
      <div class="schedule-panel schedule-history-list">
        <div class="schedule-table-head schedule-run-columns">
          <span>任务</span>
          <span>执行时间</span>
          <span>状态</span>
        </div>
        <Show
          when={props.runs.length}
          fallback={
            <div class="schedule-empty">
              <Glyph name="history" />
              <h2>暂无运行记录</h2>
              <p>任务执行后会在这里保留结果。</p>
            </div>
          }
        >
          <For each={props.runs}>
            {(run) => (
              <button
                class="schedule-run-row schedule-run-columns"
                data-selected={selected() === run.id}
                aria-pressed={selected() === run.id}
                onClick={() => setSelected(run.id)}
              >
                <span class="schedule-title-line">
                  <Glyph name="file-text" />
                  {run.snapshot.name}
                </span>
                <time>
                  <Glyph name="clock" />
                  {date(run.scheduledAt, run.snapshot.timezone)}
                </time>
                <Status value={run.status} />
              </button>
            )}
          </For>
        </Show>
      </div>
      <Show when={detail()}>
        {(run) => (
          <aside class="schedule-panel schedule-detail" aria-label="运行详情">
            <div class="schedule-detail-heading">
              <h2>
                <Glyph name="shield" />
                {run().snapshot.name}
              </h2>
              <Button size="small" onClick={() => setSelected(undefined)}>
                <Glyph name="close" />
                关闭详情
              </Button>
            </div>
            <div class="schedule-detail-status">
              <Status value={run().status} />
              <time>
                <Glyph name="clock" />
                {date(run().scheduledAt, run().snapshot.timezone)}
              </time>
            </div>
            <Show when={run().reason}>
              <p class="schedule-reason">
                <Glyph name="info" />
                {run().reason}
              </p>
            </Show>
            <div class="schedule-actions">
              <Show when={run().status === "waiting" && run().sessionID}>
                <Button variant="primary" onClick={() => open(run())}>
                  <Glyph name="comment-discussion" />
                  处理请求
                </Button>
              </Show>
              <Show when={["queued", "running", "waiting"].includes(run().status)}>
                <Button
                  disabled={props.busy}
                  onClick={() => props.send({ action: "cancel_run", runID: run().id }, run().directory)}
                >
                  <Glyph name="debug-stop" />
                  停止本次
                </Button>
              </Show>
              <Show when={run().sessionID}>
                <Button onClick={() => open(run())}>
                  <Glyph name="link-external" />
                  打开结果会话
                </Button>
              </Show>
            </div>
            <div class="schedule-detail-section">
              <h3>任务信息</h3>
              <dl>
                <dt>任务名称</dt>
                <dd>{run().snapshot.name}</dd>
                <dt>计划时间</dt>
                <dd>{date(run().scheduledAt, run().snapshot.timezone)}</dd>
                <dt>开始时间</dt>
                <dd>{date(run().startedAt, run().snapshot.timezone)}</dd>
                <Show when={run().endedAt}>
                  <dt>结束时间</dt>
                  <dd>{date(run().endedAt, run().snapshot.timezone)}</dd>
                </Show>
                <dt>执行 Agent</dt>
                <dd>{run().snapshot.agent}</dd>
                <dt>会话方式</dt>
                <dd>{sessionMode(run().snapshot) === "bound" ? "继续指定会话" : "每次新建会话"}</dd>
                <dt>实际会话</dt>
                <dd class="schedule-run-id">
                  {props.sessions?.find((item) => item.id === run().sessionID)?.title ?? run().sessionID ?? "尚未开始"}
                </dd>
                <dt>配置版本</dt>
                <dd>{run().taskVersion}</dd>
                <Show when={run().source}>
                  <dt>创建来源</dt>
                  <dd>
                    <Button size="small" onClick={() => open({ ...run(), sessionID: run().source!.sessionID })}>
                      <Glyph name="link-external" />
                      查看创建会话
                    </Button>
                  </dd>
                </Show>
                <dt>模型</dt>
                <dd title={`${run().snapshot.model.providerID}/${run().snapshot.model.modelID}`}>
                  {run().snapshot.model.modelID}
                </dd>
                <dt>运行标识</dt>
                <dd class="schedule-run-id">{run().id}</dd>
              </dl>
            </div>
            <div class="schedule-detail-section">
              <h3>指令快照</h3>
              <pre>{taskPrompt(run().snapshot)}</pre>
            </div>
          </aside>
        )}
      </Show>
    </section>
  )
}
