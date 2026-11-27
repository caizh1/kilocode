import { For, Show, createUniqueId } from "solid-js"
import { Button } from "@chipmate/chipmate-ui/button"
import { TextField } from "@chipmate/chipmate-ui/text-field"
import type { ScheduleRule, SchedulerOptions, TaskDefinition } from "../../src/shared/scheduled-task"
import { Choice, Glyph } from "./presentation"
import { SessionSettings, validSession } from "./SessionSettings"

const timezones = ["UTC", ...Intl.supportedValuesOf("timeZone")]

function IconField(props: { label: string; icon: string; value: string; unit?: string; change(value: string): void }) {
  const id = createUniqueId()
  return (
    <div class="schedule-affix-field">
      <label for={id}>{props.label}</label>
      <div class="schedule-affix-control">
        <Glyph name={props.icon} />
        <TextField id={id} aria-label={props.label} value={props.value} onChange={props.change} />
        <Show when={props.unit}>
          <span class="schedule-field-unit">{props.unit}</span>
        </Show>
      </div>
    </div>
  )
}

export function TaskEditor(props: {
  draft: TaskDefinition
  kind: string
  options?: SchedulerOptions
  busy: boolean
  preview: string[]
  pauseReason?: string
  openSession(sessionID: string): void
  patch(value: Partial<TaskDefinition>): void
  changeKind(value: string): void
  changeRule(value: object): void
  chooseModel(value: string): void
  cancel(): void
  save(): void
  refresh(): void
}) {
  const rule = () => props.draft.schedule
  let prompt: HTMLDivElement | undefined
  return (
    <form
      class="schedule-editor"
      onSubmit={(event) => {
        event.preventDefault()
        props.save()
      }}
    >
      <div class="schedule-editor-scroll" data-scrollable>
        <div class="schedule-editor-columns">
          <div class="schedule-editor-fields">
            <section ref={prompt} class="schedule-panel schedule-form-section schedule-task-content">
              <h2>
                <Glyph name="calendar" />
                任务内容
              </h2>
              <TextField
                label="任务名称"
                value={props.draft.name}
                onChange={(name) => props.patch({ name })}
                required
              />
              <TextField
                multiline
                label="任务指令"
                value={props.draft.prompt}
                onChange={(prompt) => props.patch({ prompt })}
                required
              />
            </section>
            <section class="schedule-panel schedule-form-section schedule-plan">
              <h2>
                <Glyph name="clock" />
                执行计划
              </h2>
              <div class="schedule-grid schedule-rule-grid">
                <Choice
                  label="重复周期"
                  value={props.kind}
                  values={["每天", "工作日", "每周", "每月", "间隔", "一次性"]}
                  change={props.changeKind}
                />
                <Show when={rule().kind === "weekly" || rule().kind === "monthly"}>
                  <IconField
                    label="执行时间"
                    icon="clock"
                    value={(rule() as Extract<ScheduleRule, { time: string }>).time}
                    change={(time) => props.changeRule({ time })}
                  />
                </Show>
                <Show when={rule().kind === "interval"}>
                  <TextField
                    label="间隔分钟"
                    value={String((rule() as { minutes: number }).minutes)}
                    onChange={(value) => props.changeRule({ minutes: Number(value) })}
                  />
                </Show>
                <Choice
                  label="时区"
                  valueIcon="globe"
                  value={props.draft.timezone}
                  values={timezones.includes(props.draft.timezone) ? timezones : [props.draft.timezone, ...timezones]}
                  change={(timezone) => props.patch({ timezone })}
                />
              </div>
              <Show when={props.kind === "每周"}>
                <TextField
                  label="星期（1～7，以逗号分隔）"
                  value={(rule() as { days: number[] }).days?.join(",")}
                  onChange={(value) => props.changeRule({ days: value.split(/[,，]/).map(Number) })}
                />
              </Show>
              <Show when={props.kind === "每月"}>
                <TextField
                  label="每月日期"
                  value={String((rule() as { day: number }).day)}
                  onChange={(value) => props.changeRule({ day: Number(value) })}
                />
              </Show>
              <Show when={props.kind === "一次性"}>
                <TextField
                  label="执行日期时间（包含时区偏移）"
                  value={(rule() as { at: string }).at}
                  onChange={(at) => props.changeRule({ at })}
                />
              </Show>
            </section>
            <section class="schedule-panel schedule-form-section schedule-config">
              <h2>
                <Glyph name="settings" />
                执行配置
              </h2>
              <Choice
                label="执行 Agent"
                valueIcon="play"
                value={props.draft.agent}
                values={props.options?.agents ?? ["ask"]}
                change={(agent) => props.patch({ agent })}
              />
              <Choice
                label="模型"
                valueIcon="package"
                value={`${props.draft.model.providerID}/${props.draft.model.modelID}`}
                values={props.options?.models.map((item) => item.id) ?? []}
                display={(value) => props.options?.models.find((item) => item.id === value)?.label ?? value}
                change={props.chooseModel}
              />
              <SessionSettings
                draft={props.draft}
                options={props.options}
                patch={props.patch}
                pauseReason={props.pauseReason}
                openSession={props.openSession}
                inspectPrompt={() => {
                  prompt?.scrollIntoView({ block: "start" })
                  prompt?.querySelector("textarea")?.focus()
                }}
              />
              <IconField
                label="超时时间"
                icon="watch"
                unit="分钟"
                value={String(props.draft.timeoutMinutes)}
                change={(value) => props.patch({ timeoutMinutes: Number(value) })}
              />
            </section>
          </div>
          <aside class="schedule-panel schedule-preview" aria-label="执行时间预览">
            <h2>
              <Glyph name="calendar" />
              未来 5 次执行
            </h2>
            <Show when={props.preview.length} fallback={<p>配置计划后，预览下一次执行时间。</p>}>
              <ol>
                <For each={props.preview}>
                  {(value) => (
                    <li>
                      <Glyph name="calendar" />
                      <time>
                        {new Date(value)
                          .toLocaleString("zh-CN", {
                            timeZone: props.draft.timezone,
                            month: "long",
                            day: "numeric",
                            weekday: "short",
                            hour: "2-digit",
                            minute: "2-digit",
                            hour12: false,
                          })
                          .replace("日", "日 ")}
                      </time>
                    </li>
                  )}
                </For>
              </ol>
            </Show>
            <div class="schedule-preview-footer">
              <small>{props.draft.timezone}</small>
              <Button disabled={props.busy} onClick={props.refresh}>
                <Glyph name="refresh" />
                刷新预览
              </Button>
            </div>
          </aside>
        </div>
      </div>
      <footer class="schedule-editor-footer">
        <span>
          <Glyph name="info" />
          修改仅影响未来执行
        </span>
        <div class="schedule-actions">
          <Button onClick={props.cancel}>取消</Button>
          <Button
            variant="primary"
            type="submit"
            disabled={
              props.busy ||
              !props.draft.name.trim() ||
              !props.draft.prompt.trim() ||
              !props.draft.model.modelID ||
              (props.draft.sessionMode === "bound" && !validSession(props.draft, props.options))
            }
          >
            <Glyph name="save" />
            保存
          </Button>
        </div>
      </footer>
    </form>
  )
}
