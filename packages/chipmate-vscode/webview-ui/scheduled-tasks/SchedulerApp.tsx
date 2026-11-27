import { Show, createSignal, onCleanup, onMount } from "solid-js"
import { Button } from "@chipmate/chipmate-ui/button"
import { acquireAppearanceApi } from "../appearance/api"
import type {
  ScheduledTask,
  TaskDefinition,
  ScheduleRule,
  SchedulerCommand,
  SchedulerMessage,
  SchedulerViewState,
} from "../../src/shared/scheduled-task"
import { Choice, Glyph, projectName, statusLabels } from "./presentation"
import { TaskList } from "./TaskList"
import { TaskEditor } from "./TaskEditor"
import { RunHistory } from "./RunHistory"
import { normalizeDefinition } from "@opencode-ai/core/chipmate/scheduler/session"

const api = acquireAppearanceApi() as { postMessage(message: SchedulerMessage): void }
const blank = (): TaskDefinition => ({
  name: "",
  prompt: "",
  timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
  schedule: { kind: "weekly", days: [1, 2, 3, 4, 5], time: "09:00" },
  agent: "ask",
  model: { providerID: "", modelID: "" },
  timeoutMinutes: 60,
  sessionMode: "new",
})

export function SchedulerApp() {
  const [state, setState] = createSignal<SchedulerViewState>({
    tasks: [],
    runs: [],
    directories: [],
    serverTime: Date.now(),
  })
  const [directory, setDirectory] = createSignal("")
  const [editing, setEditing] = createSignal<"new" | ScheduledTask>()
  const [draft, setDraft] = createSignal(blank())
  const [kind, setKind] = createSignal("工作日")
  const [tab, setTab] = createSignal("tasks")
  const [filter, setFilter] = createSignal("全部状态")
  const [selected, setSelected] = createSignal("")
  const [error, setError] = createSignal("")
  const [notice, setNotice] = createSignal("")
  const [busy, setBusy] = createSignal(false)
  const [loaded, setLoaded] = createSignal(false)
  const [preview, setPreview] = createSignal<string[]>([])
  const tasks = () => state().tasks.filter((task) => task.directory === directory())
  const runs = () => state().runs.filter((run) => run.directory === directory())
  const patch = (value: Partial<TaskDefinition>) => {
    setDraft({ ...draft(), ...value })
    setPreview([])
  }
  const send = (command: SchedulerCommand, target = directory()) => {
    setError("")
    setBusy(true)
    api.postMessage({
      type: "scheduler.command",
      directory: target,
      command: { ...command, key: command.key ?? crypto.randomUUID() },
    })
  }
  const chooseModel = (id: string) => {
    const index = id.indexOf("/")
    patch({ model: { providerID: id.slice(0, index), modelID: id.slice(index + 1) } })
  }
  const open = (task?: ScheduledTask) => {
    setEditing(task ?? "new")
    setDraft(task ? normalizeDefinition(structuredClone(task)) : blank())
    setPreview([])
    setError("")
    setNotice("")
    if (task) {
      setDirectory(task.directory)
      api.postMessage({ type: "scheduler.options", directory: task.directory })
    }
    const rule = task?.schedule
    const days = rule?.kind === "weekly" ? [...rule.days].sort().join(",") : ""
    setKind(
      rule?.kind === "interval"
        ? "间隔"
        : rule?.kind === "once"
          ? "一次性"
          : rule?.kind === "monthly"
            ? "每月"
            : !rule || days === "1,2,3,4,5"
              ? "工作日"
              : days === "1,2,3,4,5,6,7"
                ? "每天"
                : "每周",
    )
    if (!task && state().options?.models[0]) chooseModel(state().options!.models[0].id)
  }
  const changeKind = (value: string) => {
    setKind(value)
    patch({
      schedule:
        value === "间隔"
          ? { kind: "interval", minutes: 30, anchor: new Date().toISOString() }
          : value === "一次性"
            ? { kind: "once", at: new Date(Date.now() + 3600_000).toISOString() }
            : value === "每月"
              ? { kind: "monthly", day: 1, time: "09:00" }
              : {
                  kind: "weekly",
                  days: value === "每天" ? [1, 2, 3, 4, 5, 6, 7] : value === "每周" ? [1] : [1, 2, 3, 4, 5],
                  time: "09:00",
                },
    })
  }
  const listener = (event: MessageEvent) => {
    if (event.data.type === "scheduler.state") {
      const value = event.data.value as SchedulerViewState
      setState(value)
      setLoaded(true)
      if (!directory() && value.directories[0]) setDirectory(value.directories[0])
      if (value.selected) {
        const task = value.tasks.find((item) => item.id === value.selected)
        if (task) {
          setSelected(task.id)
          setDirectory(task.directory)
        }
      }
    }
    if (event.data.type === "scheduler.result") {
      setBusy(false)
      if (Array.isArray(event.data.value)) setPreview(event.data.value)
      else if (event.data.value?.version) {
        if (editing())
          setNotice(`已保存 · ${event.data.value.sessionMode === "bound" ? "继续指定会话" : "每次新建会话"}`)
        setEditing(undefined)
      }
    }
    if (event.data.type === "scheduler.error") {
      setError(event.data.message)
      setBusy(false)
      setLoaded(true)
    }
  }
  onMount(() => {
    window.addEventListener("message", listener)
    api.postMessage({ type: "scheduler.ready" })
  })
  onCleanup(() => window.removeEventListener("message", listener))
  const cancel = () => {
    setEditing(undefined)
    setError("")
  }
  return (
    <main data-component="scheduled-tasks" data-editing={!!editing()} data-tab={tab()}>
      <header class="schedule-header">
        <Show
          when={editing()}
          fallback={
            <>
              <div class="schedule-heading">
                <Glyph name={tab() === "runs" ? "calendar" : "clock"} />
                <h1>定时任务</h1>
                <p>管理项目中的自动执行计划</p>
              </div>
              <Button variant="primary" disabled={!directory() || busy()} onClick={() => open()}>
                <Glyph name="add" />
                新建任务
              </Button>
            </>
          }
        >
          <div class="schedule-heading">
            <Button onClick={cancel}>
              <Glyph name="arrow-left" />
              返回任务列表
            </Button>
            <h1>{editing() === "new" ? "新建定时任务" : "编辑定时任务"}</h1>
          </div>
        </Show>
      </header>
      <Show when={notice()}>
        <div role="status" class="schedule-notice">
          <Glyph name="pass" />
          {notice()}
        </div>
      </Show>
      <Show when={error()}>
        <div role="alert" class="schedule-error">
          <span>
            <Glyph name="warning" />
            {error()}
          </span>
          <Button
            size="small"
            onClick={() => {
              setError("")
              api.postMessage({ type: "scheduler.ready" })
            }}
          >
            <Glyph name="refresh" />
            刷新
          </Button>
        </div>
      </Show>
      <Show
        when={editing()}
        fallback={
          <div class="schedule-content" data-scrollable>
            <div class="schedule-tabs" role="tablist" aria-label="定时任务页面">
              <Button
                role="tab"
                aria-selected={tab() === "tasks"}
                onClick={() => {
                  setTab("tasks")
                  setFilter("全部状态")
                }}
              >
                <Glyph name="calendar" />
                任务计划 <span class="schedule-count">{tasks().length}</span>
              </Button>
              <Button
                role="tab"
                aria-selected={tab() === "runs"}
                onClick={() => {
                  setTab("runs")
                  setFilter("全部状态")
                }}
              >
                <Glyph name="play-circle" />
                运行历史 <span class="schedule-count">{runs().length}</span>
              </Button>
            </div>
            <div class="schedule-filters">
              <Choice
                label="当前项目"
                icon="folder"
                value={directory()}
                values={state().directories}
                display={projectName}
                change={(value) => {
                  setDirectory(value)
                  setSelected("")
                  setFilter("全部状态")
                  api.postMessage({ type: "scheduler.options", directory: value })
                }}
              />
              <Show when={tab() === "runs"}>
                <Choice
                  label="任务"
                  icon="list-unordered"
                  value={selected() || "all"}
                  values={["all", ...tasks().map((task) => task.id)]}
                  display={(value) => tasks().find((task) => task.id === value)?.name ?? "全部任务"}
                  change={(value) => setSelected(value === "all" ? "" : value)}
                />
              </Show>
              <Choice
                label="状态"
                icon="filter"
                hideLabel
                value={filter()}
                values={
                  tab() === "tasks"
                    ? ["全部状态", "已启用", "已暂停", "已结束", "等待用户"]
                    : ["全部状态", "成功", "失败", "已跳过", "已中断", "等待用户", "运行中", "排队中", "已取消"]
                }
                change={setFilter}
              />
            </div>
            <Show
              when={loaded()}
              fallback={
                <div role="status" class="schedule-empty">
                  <Glyph name="sync" />
                  <p>正在加载任务</p>
                </div>
              }
            >
              <Show
                when={tab() === "tasks"}
                fallback={
                  <RunHistory
                    sessions={state().options?.sessions}
                    runs={runs().filter(
                      (run) =>
                        (!selected() || run.taskID === selected()) &&
                        (filter() === "全部状态" || statusLabels[run.status] === filter()),
                    )}
                    busy={busy()}
                    send={send}
                  />
                }
              >
                <TaskList
                  selected={selected()}
                  tasks={tasks().filter(
                    (task) =>
                      filter() === "全部状态" ||
                      (filter() === "等待用户"
                        ? runs().some((run) => run.taskID === task.id && run.status === "waiting")
                        : statusLabels[task.status] === filter()),
                  )}
                  runs={runs()}
                  busy={busy()}
                  edit={open}
                  create={() => open()}
                  send={send}
                  open={(run) =>
                    api.postMessage({
                      type: "scheduler.openSession",
                      sessionID: run.sessionID!,
                      directory: run.directory,
                    })
                  }
                />
              </Show>
            </Show>
          </div>
        }
      >
        <TaskEditor
          draft={draft()}
          kind={kind()}
          options={state().options}
          busy={busy()}
          preview={preview()}
          pauseReason={editing() !== "new" ? (editing() as ScheduledTask | undefined)?.pauseReason : undefined}
          openSession={(sessionID) =>
            api.postMessage({ type: "scheduler.openSession", sessionID, directory: directory() })
          }
          patch={patch}
          changeKind={changeKind}
          chooseModel={chooseModel}
          changeRule={(value) => patch({ schedule: { ...draft().schedule, ...value } as ScheduleRule })}
          cancel={cancel}
          refresh={() => send({ action: "preview", definition: draft() })}
          save={() => {
            const task = editing()
            send({
              action: task === "new" ? "create" : "update",
              taskID: task === "new" ? undefined : task?.id,
              version: task === "new" ? undefined : task?.version,
              definition: draft(),
            })
          }}
        />
      </Show>
    </main>
  )
}
