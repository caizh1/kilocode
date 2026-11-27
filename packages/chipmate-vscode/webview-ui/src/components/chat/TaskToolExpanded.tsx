import { createEffect, createMemo, createSignal, createUniqueId, Index, on, onCleanup, Show, untrack } from "solid-js"
import { ToolRegistry, getToolInfo, type ToolProps } from "@chipmate/chipmate-ui/message-part"
import {
  initialOpen,
  toolOpenKey,
  writeToolOpen,
  useToolApproval,
  ToolApprovalLine,
} from "@chipmate/chipmate-ui/basic-tool"
import { Collapsible } from "@chipmate/chipmate-ui/collapsible"
import { Icon } from "@chipmate/chipmate-ui/icon"
import { IconButton } from "@chipmate/chipmate-ui/icon-button"
import { Markdown } from "@chipmate/chipmate-ui/markdown"
import { useI18n } from "@chipmate/chipmate-ui/context/i18n"
import { createAutoScroll } from "@chipmate/chipmate-ui/hooks"
import { useLanguage } from "../../context/language"
import { useSession } from "../../context/session"
import { useVSCode } from "../../context/vscode"
import { childID } from "../../context/session-utils"
import type { ToolPart } from "../../types/messages"
import { taskLogEntries, taskResult, taskRunning, taskSearchCount, taskVisible } from "./task-tool-state"

function TaskLogRow(props: { part: ToolPart; search?: boolean }) {
  const { t } = useLanguage()
  const state = () => props.part.state
  const info = createMemo(() => getToolInfo(props.part.tool, state().input))
  const title = () => {
    const value = state()
    return value.status === "completed" || value.status === "running" ? value.title : undefined
  }
  const memory = () => props.part.tool === "chipmate_memory_recall"
  const label = () => {
    if (props.search) {
      const query = state().input?.query
      return typeof query === "string" && query ? query : title() || info().title
    }
    if (memory()) return t("session.subagent.memory")
    return info().subtitle || title() || info().title
  }
  const detail = () => {
    const value = state()
    if (value.status === "error") return t("session.subagent.error")
    if (taskRunning(value.status)) return t("session.subagent.running")
    if (props.search) {
      const count = taskSearchCount(props.part)
      if (count === undefined) return title()
      if (count === 0) return t("session.subagent.noResults")
      return t("session.subagent.results", { count })
    }
    if (memory() && value.status === "completed") {
      const count = value.metadata?.count
      return typeof count === "number" ? t("session.subagent.hits", { count }) : title()
    }
    return label() === info().title ? undefined : info().title
  }

  return (
    <div class="subagent-task__log-row" data-search={props.search ? "" : undefined}>
      <Show when={!props.search}>
        <Icon name={memory() ? "layers" : info().icon} size="small" />
      </Show>
      <span class="subagent-task__log-label" title={label()}>
        {label()}
      </span>
      <Show when={detail()}>
        <span class="subagent-task__log-detail" title={detail()}>
          {detail()}
        </span>
      </Show>
    </div>
  )
}

function TaskLog(props: { id: string; running: boolean; onOpen: () => void }) {
  const { t } = useLanguage()
  const session = useSession()
  const entries = createMemo(() => taskLogEntries(session.getSessionToolParts(props.id)))
  const count = () => session.getSessionToolCount(props.id)
  const partial = () => session.hasOlderMessages(props.id)
  const scroll = createAutoScroll({ working: () => props.running })
  let view: HTMLDivElement | undefined
  let body: HTMLDivElement | undefined

  createEffect(() => {
    scroll.scrollRef(props.running ? view : undefined)
    scroll.contentRef(props.running ? body : undefined)
  })

  return (
    <div class="subagent-task__record">
      <div class="subagent-task__log">
        <div class="subagent-task__record-heading">
          <span>{t("session.subagent.activity")}</span>
          <span>{t(partial() ? "session.subagent.loadedCalls" : "session.subagent.calls", { count: count() })}</span>
        </div>
        <div class="subagent-task__viewport" ref={view} onScroll={scroll.handleScroll} data-scrollable>
          <div ref={body}>
            <Show
              when={entries().length}
              fallback={
                <div class="subagent-task__empty">
                  {t(props.running ? "session.messages.taskStarting" : "session.subagent.empty")}
                </div>
              }
            >
              <Index each={entries()}>
                {(entry) => (
                  <Show when={entry().searches} fallback={<TaskLogRow part={entry().part} />}>
                    {(searches) => (
                      <Collapsible class="subagent-task__search" defaultOpen>
                        <Collapsible.Trigger class="subagent-task__log-row">
                          <Icon name="chevron-right" size="small" class="subagent-task__chevron" />
                          <Icon name="magnifying-glass" size="small" />
                          <span class="subagent-task__log-label">{t("session.subagent.localSearch")}</span>
                          <span class="subagent-task__log-detail">
                            {t("session.subagent.searches", { count: searches().length })}
                          </span>
                        </Collapsible.Trigger>
                        <Collapsible.Content class="subagent-task__queries">
                          <Index each={searches().slice(-2)}>{(part) => <TaskLogRow part={part()} search />}</Index>
                        </Collapsible.Content>
                      </Collapsible>
                    )}
                  </Show>
                )}
              </Index>
            </Show>
          </div>
        </div>
      </div>
      <Show when={count() > 0 || partial()}>
        <button type="button" class="subagent-task__all" onClick={props.onOpen}>
          {t(partial() ? "session.subagent.viewFull" : "session.subagent.viewAll", { count: count() })}
          <Icon name="arrow-right" size="small" />
        </button>
      </Show>
    </div>
  )
}

function TaskToolRenderer(props: ToolProps) {
  const i18n = useI18n()
  const { t } = useLanguage()
  const session = useSession()
  const vscode = useVSCode()
  const approval = useToolApproval()
  const approvalAgent = () => {
    const value = approval()?.approval
    return value?.source === "agent" ? value.agent : undefined
  }

  const child = createMemo(() =>
    childID({
      type: "tool",
      tool: props.tool,
      metadata: props.partMetadata,
      state: { metadata: props.metadata },
    }),
  )

  const running = () => taskRunning(props.status)
  const key = () => toolOpenKey({ tool: props.tool, partID: props.partID })
  const [open, setOpen] = createSignal(
    initialOpen({ tool: props.tool, partID: props.partID, defaultOpen: running(), forceOpen: props.forceOpen }) ??
      false,
  )
  const change = (expanded: boolean) => {
    writeToolOpen(key(), expanded)
    setOpen(expanded)
  }
  createEffect(
    on(
      () => props.forceOpen,
      (force) => {
        if (force) change(true)
      },
    ),
  )

  const visible = createMemo(() => taskVisible(open(), child()))
  createEffect(() => {
    const id = visible()
    if (!id) return
    untrack(() => session.syncSession(id))
    vscode.postMessage({ type: "streamSessionVisible", sessionID: id, visible: true })
    onCleanup(() => vscode.postMessage({ type: "streamSessionVisible", sessionID: id, visible: false }))
  })

  const type = () => {
    const value = props.input.subagent_type
    return typeof value === "string" && value ? value : props.tool
  }
  const agent = () => i18n.t("ui.tool.agent", { type: type() })
  const description = () => (typeof props.input.description === "string" ? props.input.description : undefined)
  const title = () => description() || agent()
  const status = () => {
    if (props.status === "completed") return t("session.subagent.completed")
    if (props.status === "pending") return t("session.subagent.pending")
    if (running()) return t("session.subagent.running")
    if (props.status === "error") return t("session.subagent.error")
  }
  const result = () => taskResult(props.output, child())
  const titleID = createUniqueId()
  const statusID = createUniqueId()
  const openInTab = () => {
    const id = child()
    if (id) vscode.postMessage({ type: "openSubAgentViewer", sessionID: id, title: description() })
  }

  return (
    <section class="subagent-task">
      <div class="subagent-task__heading">
        <Icon name="branch" size="small" />
        {t("session.subagent.heading")}
      </div>
      <Collapsible class="subagent-task__card" open={open()} onOpenChange={change} data-status={props.status}>
        <div class="subagent-task__header">
          <Collapsible.Trigger
            class="subagent-task__trigger"
            aria-labelledby={titleID}
            aria-describedby={status() ? statusID : undefined}
          >
            <Icon name="chevron-right" size="small" class="subagent-task__chevron" />
            <span class="subagent-task__title" id={titleID} title={title()}>
              {title()}
            </span>
            <Show when={status()}>
              <span class="subagent-task__status" id={statusID}>
                <Show when={!running()} fallback={<span class="codicon codicon-loading" aria-hidden="true" />}>
                  <Icon name={props.status === "completed" ? "circle-check" : "circle-x-outline"} size="small" />
                </Show>
                {status()}
              </span>
            </Show>
          </Collapsible.Trigger>
          <Show when={child()}>
            <IconButton
              icon="square-arrow-top-right"
              size="small"
              variant="ghost"
              aria-label={t("session.subagent.open")}
              aria-describedby={titleID}
              title={t("session.subagent.open")}
              onClick={openInTab}
            />
          </Show>
        </div>
        <Collapsible.Content class="subagent-task__body">
          <div class="subagent-task__meta">
            <Show when={description()}>
              <span class="subagent-task__agent">{agent()}</span>
            </Show>
            <Show when={approval()}>
              {(value) => (
                <Show when={approvalAgent()} fallback={<ToolApprovalLine display={value()} />}>
                  {(name) => (
                    <div data-slot="tool-approval-line" data-source="agent">
                      <Icon name="shield" size="small" />
                      <span>{t("session.subagent.approvedBy", { agent: name() })}</span>
                      <Show when={value().rule}>
                        <span data-slot="tool-approval-rule">{value().rule}</span>
                      </Show>
                      <Show when={value().outsideWorkspace}>
                        <span data-slot="tool-approval-outside-workspace">{value().outsideWorkspace}</span>
                      </Show>
                    </div>
                  )}
                </Show>
              )}
            </Show>
          </div>
          <Show
            when={child()}
            keyed
            fallback={
              <Show
                when={result()}
                fallback={
                  <Show when={running()}>
                    <div class="subagent-task__empty">{t("session.messages.taskStarting")}</div>
                  </Show>
                }
              >
                {(value) => <Markdown text={value()} />}
              </Show>
            }
          >
            {(id) => <TaskLog id={id} running={running()} onOpen={openInTab} />}
          </Show>
        </Collapsible.Content>
      </Collapsible>
    </section>
  )
}

export function registerExpandedTaskTool() {
  ToolRegistry.register({ name: "task", render: TaskToolRenderer })
}
