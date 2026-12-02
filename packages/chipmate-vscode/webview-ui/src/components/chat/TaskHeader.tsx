/**
 * TaskHeader component
 * Sticky header above the chat messages showing session title,
 * cost, context usage, and a compact button.
 * Also shows todo progress when the session has todos.
 *
 * When expanded, shows the task timeline (colored bars representing
 * session activity) and a context window progress bar.
 */

import {
  Component,
  For,
  Show,
  createMemo,
  createSignal,
  createUniqueId,
  createEffect,
  on,
  onMount,
  onCleanup,
  type JSX,
} from "solid-js"
import { IconButton } from "@chipmate/chipmate-ui/icon-button"
import { Tooltip } from "@chipmate/chipmate-ui/tooltip"
import { Icon } from "@chipmate/chipmate-ui/icon"
import { Popover } from "@chipmate/chipmate-ui/popover"
import { useSession } from "../../context/session"
import { calcTokenUsage, collapseCostBreakdown } from "../../context/session-utils"
import { useLanguage } from "../../context/language"
import { useVSCode } from "../../context/vscode"
import { TaskTimeline } from "./TaskTimeline"
import { ContextProgress } from "./ContextProgress"
import { TaskUsage } from "./TaskUsage"
import { TranscriptSearch } from "./TranscriptSearch"
import { useTranscriptSearch } from "../../context/transcript-search"
import { useManualCompaction } from "../../context/manual-compaction"
import { createInputDirectory } from "./input-directory"
import { ConversationNavigator } from "./ConversationNavigator"
import type { ConversationNavigationMode } from "./conversation-navigation"
import { formatCNY, formatUSD, hasModelUsage, tokenSummary, usageBilling } from "../../context/model-usage"
import { SessionRenameEditor } from "../shared/SessionRenameEditor"
import { target as todoTarget } from "../../context/todo-revert"
import type { Part, TodoItem, ExtensionMessage } from "../../types/messages"
import { formatCompactCount } from "../../utils/format"

interface TaskHeaderProps {
  active?: boolean
  readonly?: boolean
  navigation?: boolean
}

const HeaderButton: Component<JSX.ButtonHTMLAttributes<HTMLButtonElement> & { "data-slot"?: string }> = (props) => (
  <button {...props} />
)

export const TaskHeader: Component<TaskHeaderProps> = (props) => {
  const session = useSession()
  const language = useLanguage()
  const search = useTranscriptSearch()
  const manualCompaction = useManualCompaction()

  const title = createMemo(() => session.currentSession()?.title ?? language.t("command.session.new"))
  const canRename = createMemo(() => !props.readonly && !!session.currentSession())
  const hasMessages = createMemo(() => session.messages().length > 0)

  const fmt = (n: number) => new Intl.NumberFormat(language.locale(), { style: "currency", currency: "USD" }).format(n)

  const breakdown = () => session.costBreakdown()

  const cost = createMemo(() => {
    const total = breakdown().reduce((sum, e) => sum + e.cost, 0)
    if (total === 0) return undefined
    return fmt(total)
  })

  const costTooltip = createMemo(() => {
    const items = breakdown()
    if (items.length <= 1) return <span>{language.t("context.usage.sessionCost")}</span>
    const collapsed = collapseCostBreakdown(items, (n) =>
      language.t("context.usage.olderSessions", { count: String(n) }),
    )
    return (
      <div style={{ "text-align": "left", "white-space": "nowrap" }}>
        <For each={collapsed}>{(e) => <div>{`${e.label}: ${fmt(e.cost)}`}</div>}</For>
      </div>
    )
  })

  const context = createMemo(() => {
    const usage = session.contextUsage()
    if (!usage) return undefined
    const tokens = usage.tokens.toLocaleString(language.locale())
    const pct = usage.percentage !== null ? `${usage.percentage}%` : undefined
    return { tokens, pct, compact: formatCompactCount(usage.tokens) }
  })

  const tokens = createMemo(() => {
    const usage = session.modelUsage()
    return hasModelUsage(usage) ? tokenSummary(usage) : calcTokenUsage(session.visibleMessages())
  })

  const hasTimeline = createMemo(() => {
    for (const m of session.visibleMessages()) {
      if (m.role !== "assistant") continue
      if (session.getParts(m.id).some((p) => p.type !== "step-start")) return true
    }
    return false
  })

  const vscode = useVSCode()
  const active = () => props.active !== false
  const [openPanel, setPanel] = createSignal<"usage" | "todos" | "menu">()
  const panel = () => (active() ? openPanel() : undefined)
  const expanded = () => panel() === "usage"
  const [narrow, setNarrow] = createSignal(false)
  const id = createUniqueId()
  const [todoList, setTodoList] = createSignal<HTMLUListElement>()
  const [headerRow, setHeaderRow] = createSignal<HTMLDivElement>()
  const [navigationMode, setNavigationMode] = createSignal<ConversationNavigationMode>("closed")
  const directory = createInputDirectory(session.currentSessionID, navigationMode, () => {
    const boundary = session.currentSession()?.revert
    return boundary ? `${boundary.messageID}/${boundary.partID ?? ""}` : ""
  })
  const [selectedNavigationMessageID, setSelectedNavigationMessageID] = createSignal<string>()
  let restorePromptFrame = 0
  let restoreNavigationTriggerFrame = 0
  let triggerRequestedClose = false

  const compactCost = createMemo(() => {
    const totals = session.modelUsage()?.totals
    if (!totals) return cost()
    const billing = usageBilling(totals)
    const values: string[] = []
    if (billing.settledSteps > 0) values.push(formatCNY(billing.amountCNY, language.locale()))
    if (billing.otherCostUSD > 0) values.push(formatUSD(billing.otherCostUSD, language.locale()))
    if (billing.pendingSteps > 0) values.push(language.t("context.usage.billing.pending"))
    if (billing.unavailableSteps > 0) values.push(language.t("context.usage.billing.unavailable"))
    return values.join(" · ") || undefined
  })
  const compactCostTooltip = createMemo(() =>
    session.modelUsage() ? <span>{language.t("context.usage.sessionCost")}</span> : costTooltip(),
  )

  // Read initial value from VS Code settings
  onMount(() => vscode.postMessage({ type: "requestTimelineSetting" }))
  createEffect(() => {
    if (!active()) setPanel(undefined)
  })
  createEffect(() => {
    const row = headerRow()
    if (!row) return
    const observer = new ResizeObserver(([entry]) => {
      if (entry) setNarrow(entry.contentRect.width < 420)
    })
    observer.observe(row)
    onCleanup(() => observer.disconnect())
  })
  const handler = (e: MessageEvent<ExtensionMessage>) => {
    if (active() && e.data.type === "timelineSettingLoaded" && e.data.visible) setPanel("usage")
  }
  window.addEventListener("message", handler)
  onCleanup(() => window.removeEventListener("message", handler))

  // "ChipMate: Toggle Chat Search" (Command Palette) toggles the search
  // bar from here rather than TranscriptSearch.tsx itself: that component
  // only mounts once search.active() is already true (it's behind a
  // <Show>), so it can never be what turns search on in the first place —
  // and it also wouldn't exist anymore to react to a request to close it.
  // TaskHeader is mounted the whole time there's an active chat, so it's
  // the right place to react to the external toggle request.
  const resetSearch = () => {
    search.setQuery("")
    search.setCount(0)
    search.setIndex(0)
  }
  const restorePromptFocus = () => {
    if (restorePromptFrame) cancelAnimationFrame(restorePromptFrame)
    restorePromptFrame = requestAnimationFrame(() => {
      restorePromptFrame = 0
      window.dispatchEvent(new CustomEvent("focusPrompt", { detail: { restore: true } }))
    })
  }
  const closeNavigation = (restoreFocus = true) => {
    const wasSearch = search.active()
    setNavigationMode("closed")
    if (wasSearch && restoreFocus) search.closeSearch()
    else search.setActive(false)
    if (!wasSearch && restoreFocus) restorePromptFocus()
    resetSearch()
  }
  const selectNavigationMode = (mode: Exclude<ConversationNavigationMode, "closed">) => {
    setNavigationMode(mode)
    search.setActive(mode === "search")
  }
  const openSearch = () => {
    if (props.navigation === false) {
      if (search.active()) search.closeSearch()
      else search.setActive(true)
      return
    }
    if (navigationMode() === "search") {
      closeNavigation()
      return
    }
    selectNavigationMode("search")
  }
  window.addEventListener("focusTranscriptSearch", openSearch)
  onCleanup(() => window.removeEventListener("focusTranscriptSearch", openSearch))

  const closeNavigationOnEscape = (event: KeyboardEvent) => {
    if (event.key !== "Escape" || navigationMode() === "closed") return
    event.preventDefault()
    event.stopImmediatePropagation()
    closeNavigation()
  }
  window.addEventListener("keydown", closeNavigationOnEscape, { capture: true })
  onCleanup(() => window.removeEventListener("keydown", closeNavigationOnEscape, { capture: true }))

  const changeNavigationOpen = (open: boolean) => {
    if (open) {
      if (navigationMode() === "closed") selectNavigationMode("inputs")
      return
    }
    if (navigationMode() !== "closed") closeNavigation(false)
    if (!triggerRequestedClose) return
    triggerRequestedClose = false
    if (restoreNavigationTriggerFrame) cancelAnimationFrame(restoreNavigationTriggerFrame)
    restoreNavigationTriggerFrame = requestAnimationFrame(() => {
      restoreNavigationTriggerFrame = 0
      document.querySelector<HTMLElement>('[data-slot="conversation-navigator-trigger"]')?.focus()
    })
  }

  createEffect(
    on(
      session.currentSessionID,
      () => {
        setNavigationMode("closed")
        setSelectedNavigationMessageID(undefined)
        setPanel(undefined)
        search.setActive(false)
        resetSearch()
      },
      { defer: true },
    ),
  )

  createEffect(
    on(
      () => props.navigation !== false,
      (eligible) => {
        if (eligible) return
        setNavigationMode("closed")
        setSelectedNavigationMessageID(undefined)
        search.setActive(false)
        resetSearch()
      },
      { defer: true },
    ),
  )

  // Whenever search closes via an explicit user action — the header toggle
  // button, the command palette toggle above, the search bar's own "X", or
  // Escape — send focus back to the chat input rather than leaving it
  // stranded on whatever control was just clicked/removed. Watches
  // `closeSignal` rather than `active()` transitions so that MessageList
  // silently resetting the widget on a session/tab change (which also
  // flips `active()` false) can't trigger this same aggressive restore and
  // steal focus back from the tab strip's own focus handling. `defer: true`
  // skips the initial run so mounting doesn't immediately steal focus.
  createEffect(
    on(
      () => search.closeSignal(),
      () => {
        restorePromptFocus()
      },
      { defer: true },
    ),
  )

  onCleanup(() => {
    if (restorePromptFrame) cancelAnimationFrame(restorePromptFrame)
    if (restoreNavigationTriggerFrame) cancelAnimationFrame(restoreNavigationTriggerFrame)
  })

  const changePanel = (next: "usage" | "todos" | "menu" | undefined) => {
    if (!active()) return
    const previous = expanded()
    setPanel(next)
    if (previous !== expanded())
      vscode.postMessage({ type: "updateSetting", key: "showTaskTimeline", value: expanded() })
  }
  createEffect(() => {
    if (panel() === "todos" && !session.todos().length) changePanel(undefined)
  })

  const todos = createMemo(() => session.todos())
  const hasTodos = createMemo(() => todos().length > 0)
  const doneCount = createMemo(() => todos().filter((t: TodoItem) => t.status === "completed").length)
  const totalCount = createMemo(() => todos().length)
  const allDone = createMemo(() => doneCount() === totalCount() && totalCount() > 0)

  const todoSummary = createMemo(() => {
    const done = doneCount()
    const total = totalCount()
    if (total === 0) return ""
    if (done === total) return language.t("task.todos.allDone", { count: String(total) })
    return language.t("task.todos.progress", { done: String(done), total: String(total) })
  })

  const [renaming, setRenaming] = createSignal<{ id: string; title: string }>()

  const startRename = () => {
    if (props.readonly) return
    const info = session.currentSession()
    if (!info) return
    setRenaming({ id: info.id, title: info.title ?? "" })
  }

  const commitRename = (title: string) => {
    const info = renaming()
    if (!info) return
    setRenaming(undefined)
    if (title === info.title) return
    session.renameSession(info.id, title)
  }

  const cancelRename = () => {
    setRenaming(undefined)
  }

  createEffect(() => {
    const info = renaming()
    if (info && session.currentSession()?.id !== info.id) setRenaming(undefined)
  })

  const donePart = (idx: number): Part | undefined =>
    todoTarget({ messages: session.messages(), parts: session.allParts() }, idx)

  const revertTodo = (part: Part | undefined) => {
    if (props.readonly || session.status() !== "idle") return
    if (part?.type !== "tool") return
    if (!part.messageID) return
    session.revertSession(part.messageID, part.id)
  }

  createEffect(() => {
    const visible = panel()
    if (visible !== "usage" && visible !== "todos") return
    const frame = requestAnimationFrame(() => {
      document.getElementById(`${id}-${visible}`)?.querySelector<HTMLElement>("[data-autofocus]")?.focus()
    })
    onCleanup(() => cancelAnimationFrame(frame))
  })

  createEffect(() => {
    const list = todoList()
    if (!list || panel() !== "todos") return
    const frame = requestAnimationFrame(() => {
      const current = list.querySelector<HTMLElement>('[data-status="in_progress"]')
      const target = current?.previousElementSibling ?? current
      if (target) list.scrollTop += target.getBoundingClientRect().top - list.getBoundingClientRect().top
    })
    onCleanup(() => cancelAnimationFrame(frame))
  })

  const usagePanel = () => (
    <section data-component="task-header-graph" id={`${id}-usage`} aria-label={language.t("task.header.usage")}>
      <div data-slot="task-header-section-heading">
        <h3>{language.t("task.header.usage")}</h3>
        <button
          type="button"
          data-autofocus
          aria-label={language.t("common.close")}
          onClick={() => changePanel(undefined)}
        >
          <Icon name="close" size="small" />
        </button>
      </div>
      <Show when={hasTimeline()} fallback={<p data-slot="task-header-empty">{language.t("task.header.noActivity")}</p>}>
        <h4>{language.t("task.header.activity")}</h4>
        <TaskTimeline />
      </Show>
      <ContextProgress detailed />
      <Show when={tokens()}>{(tk) => <TaskUsage tokens={tk()} usage={session.modelUsage()} />}</Show>
      <Show when={!session.modelUsage() && compactCost()}>
        {(value) => (
          <Tooltip value={compactCostTooltip()}>
            <span>
              {language.t("context.usage.sessionCost")} {value()}
            </span>
          </Tooltip>
        )}
      </Show>
    </section>
  )
  const todoPanel = () => (
    <section data-component="task-header-todos" id={`${id}-todos`} aria-label={language.t("task.header.todos")}>
      <div data-slot="task-header-section-heading">
        <h3>{language.t("task.header.todoTitle")}</h3>
        <span>{todoSummary()}</span>
        <IconButton
          icon="close"
          size="small"
          variant="ghost"
          onClick={() => changePanel(undefined)}
          aria-label={language.t("common.close")}
          data-autofocus
        />
      </div>
      <div data-slot="task-header-todos-progress" aria-hidden="true">
        <span style={{ width: `${(doneCount() / totalCount()) * 100}%` }} />
      </div>
      <ul ref={setTodoList} data-slot="task-header-todos-list">
        <For each={todos()}>
          {(todo: TodoItem, idx) => {
            const part = createMemo(() => (todo.status === "completed" ? donePart(idx()) : undefined))
            return (
              <li data-slot="task-header-todo" data-status={todo.status}>
                <span
                  class={`codicon codicon-${todo.status === "completed" ? "pass" : todo.status === "in_progress" ? "record" : todo.status === "cancelled" ? "circle-slash" : "circle-large-outline"}`}
                  aria-hidden="true"
                />
                <div data-slot="task-header-todo-body">
                  <span
                    data-slot="task-header-todo-content"
                    data-completed={todo.status === "completed" ? "" : undefined}
                  >
                    {todo.content}
                  </span>
                  <span data-slot="task-header-todo-state">{language.t(`task.header.state.${todo.status}`)}</span>
                  <Show when={!props.readonly && part()}>
                    <button
                      type="button"
                      data-slot="task-header-todo-revert"
                      disabled={session.status() !== "idle"}
                      onClick={() => revertTodo(part())}
                      aria-label={language.t("task.header.revertLabel", { content: todo.content })}
                    >
                      {language.t("task.header.revert")}
                    </button>
                  </Show>
                </div>
              </li>
            )
          }}
        </For>
      </ul>
      <p data-slot="task-header-todos-hint">{language.t("task.header.todosHint")}</p>
    </section>
  )
  const floatingProps = {
    placement: "bottom-end" as const,
    gutter: 8,
    slide: true,
    fitViewport: true,
    overflowPadding: 8,
    modal: false,
  }

  return (
    <Show when={hasMessages()}>
      <div data-component="task-header-shell">
        <div
          ref={setHeaderRow}
          data-component="task-header"
          data-qa-navigation-compact={props.navigation !== false ? "" : undefined}
        >
          <div data-slot="task-header-title">
            <Show
              when={!renaming()}
              fallback={
                <SessionRenameEditor
                  title={renaming()?.title ?? ""}
                  autosize
                  onSave={commitRename}
                  onCancel={cancelRename}
                />
              }
            >
              <span
                data-slot="task-header-title-trigger"
                data-renamable={canRename() ? "" : undefined}
                title={title()}
                tabIndex={canRename() ? 0 : undefined}
                role={canRename() ? "button" : undefined}
                onDblClick={startRename}
                onKeyDown={(e) => {
                  if (!canRename() || (e.key !== "Enter" && e.key !== " ")) return
                  e.preventDefault()
                  startRename()
                }}
              >
                <span data-slot="task-header-title-label" dir="auto">
                  {title()}
                </span>
              </span>
            </Show>
          </div>
          <div data-slot="task-header-metrics">
            <Show when={context()}>
              {(ctx) => (
                <Tooltip
                  value={ctx().pct ? `${ctx().tokens} tokens (${ctx().pct} of context)` : `${ctx().tokens} tokens`}
                  placement="bottom"
                >
                  <span data-slot="task-header-context">
                    <strong>{ctx().compact}</strong>
                  </span>
                </Tooltip>
              )}
            </Show>
            <Show when={!props.readonly}>
              <Tooltip value={language.t("command.session.compact")} placement="bottom">
                <IconButton
                  icon="compress"
                  size="small"
                  variant="ghost"
                  disabled={!manualCompaction.available()}
                  onClick={manualCompaction.request}
                  aria-label={language.t("command.session.compact")}
                />
              </Tooltip>
            </Show>
          </div>

          <div data-slot="task-header-actions">
            <Show when={!narrow() && hasTodos()}>
              <Popover
                {...floatingProps}
                open={panel() === "todos"}
                onOpenChange={(open) => changePanel(open ? "todos" : undefined)}
                class="task-header-popover"
                contentLabel={language.t("task.header.todoTitle")}
                triggerAs={HeaderButton}
                triggerProps={{
                  "data-slot": "task-header-todos-trigger",
                  "aria-label": todoSummary(),
                  title: todoSummary(),
                }}
                trigger={
                  <>
                    <Icon name="checklist" size="small" />
                    <span data-all-done={allDone() ? "" : undefined}>
                      {doneCount()}/{totalCount()}
                    </span>
                  </>
                }
              >
                {todoPanel()}
              </Popover>
            </Show>
            <Show when={props.navigation !== false}>
              <Popover
                placement="bottom-end"
                gutter={8}
                slide
                fitViewport
                overflowPadding={8}
                open={navigationMode() !== "closed"}
                onOpenChange={changeNavigationOpen}
                modal={false}
                contentLabel={language.t("chat.navigation.title")}
                class={`conversation-navigator-popover conversation-navigator-popover--${navigationMode()}`}
                triggerAs={HeaderButton}
                triggerProps={{
                  type: "button",
                  "data-slot": "conversation-navigator-trigger",
                  "aria-label": language.t("chat.navigation.title"),
                  title: language.t("chat.navigation.title"),
                  onClick: () => {
                    triggerRequestedClose = navigationMode() !== "closed"
                  },
                }}
                trigger={
                  <>
                    <Icon name="bullet-list" size="small" />
                    <span>{language.t("chat.navigation.title")}</span>
                  </>
                }
              >
                <ConversationNavigator
                  directory={directory}
                  mode={navigationMode() as Exclude<ConversationNavigationMode, "closed">}
                  selectedMessageID={selectedNavigationMessageID()}
                  onSelect={setSelectedNavigationMessageID}
                  onModeChange={selectNavigationMode}
                  onClose={closeNavigation}
                />
              </Popover>
            </Show>
            <Show when={props.navigation === false}>
              <Tooltip value={language.t("chat.search.toggle")} placement="bottom">
                <IconButton
                  icon="magnifying-glass"
                  size="small"
                  variant="ghost"
                  class="task-header-search-toggle"
                  data-active={search.active() ? "" : undefined}
                  onClick={openSearch}
                  aria-label={language.t("chat.search.toggle")}
                  aria-pressed={search.active()}
                />
              </Tooltip>
            </Show>

            <Show
              when={!narrow()}
              fallback={
                <Popover
                  {...floatingProps}
                  open={!!panel()}
                  onOpenChange={(open) => changePanel(open ? "menu" : undefined)}
                  class="task-header-popover"
                  contentLabel={language.t("common.moreOptions")}
                  triggerAs={HeaderButton}
                  triggerProps={{ "data-slot": "task-header-more", "aria-label": language.t("common.moreOptions") }}
                  trigger={<span class="codicon codicon-ellipsis" aria-hidden="true" />}
                >
                  <Show
                    when={panel() === "todos"}
                    fallback={
                      <Show
                        when={expanded()}
                        fallback={
                          <div data-slot="task-header-menu">
                            <Show when={hasTodos()}>
                              <button data-autofocus type="button" onClick={() => changePanel("todos")}>
                                <Icon name="checklist" size="small" />
                                <span>{language.t("task.header.todoTitle")}</span>
                                <span>
                                  {doneCount()}/{totalCount()}
                                </span>
                              </button>
                            </Show>
                            <button data-autofocus type="button" onClick={() => changePanel("usage")}>
                              <span class="codicon codicon-graph" aria-hidden="true" />
                              <span>{language.t("task.header.usage")}</span>
                            </button>
                          </div>
                        }
                      >
                        {usagePanel()}
                      </Show>
                    }
                  >
                    {todoPanel()}
                  </Show>
                </Popover>
              }
            >
              <Popover
                {...floatingProps}
                open={expanded()}
                onOpenChange={(open) => changePanel(open ? "usage" : undefined)}
                class="task-header-popover"
                contentLabel={language.t("task.header.usage")}
                triggerAs={HeaderButton}
                triggerProps={{
                  "data-slot": "task-header-expand",
                  "aria-label": language.t("task.header.usage"),
                  title: language.t("task.header.usage"),
                }}
                trigger={<span class="codicon codicon-graph" aria-hidden="true" />}
              >
                {usagePanel()}
              </Popover>
            </Show>
          </div>
        </div>
        <Show when={props.navigation === false && search.active()}>
          <TranscriptSearch />
        </Show>
      </div>
    </Show>
  )
}
