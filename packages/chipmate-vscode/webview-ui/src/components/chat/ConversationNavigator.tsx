import { on, onCleanup, For, Show, createEffect, createMemo, createSignal } from "solid-js"
import { Icon } from "@chipmate/chipmate-ui/icon"
import { Spinner } from "@chipmate/chipmate-ui/dynamic-spinner"
import { Button } from "@chipmate/chipmate-ui/button"
import { Virtualizer, type VirtualizerHandle } from "virtua/solid"
import { useLanguage } from "../../context/language"
import { useSession } from "../../context/session"
import { useVSCode } from "../../context/vscode"
import { TranscriptSearch } from "./TranscriptSearch"
import {
  collectUserInputEntries,
  filterUserInputEntries,
  requestUserInputJump,
  type ConversationNavigationMode,
} from "./conversation-navigation"

import type { createInputDirectory, InputEntry } from "./input-directory"

interface ConversationNavigatorProps {
  directory: ReturnType<typeof createInputDirectory>
  mode: Exclude<ConversationNavigationMode, "closed">
  selectedMessageID: string | undefined
  onSelect: (messageID: string) => void
  onModeChange: (mode: Exclude<ConversationNavigationMode, "closed">) => void
  onClose: (restoreFocus?: boolean) => void
}

type NavigationRow = { type: "day"; key: string; label: string } | { type: "entry"; key: string; entry: InputEntry }

export const ConversationNavigator = (props: ConversationNavigatorProps) => {
  const session = useSession()
  const language = useLanguage()
  const vscode = useVSCode()
  const sideChats = createMemo(() => session.sessions().filter((item) => item.sideChatParent === session.currentSessionID() && item.sideChatParent))
  const { query, setQuery } = props.directory
  const [scrollRef, setScrollRef] = createSignal<HTMLElement>()
  const [virtualizer, setVirtualizer] = createSignal<VirtualizerHandle>()

  const local = createMemo(() => props.directory.local()
    ? collectUserInputEntries(session.visibleMessages(), session.getParts, language.t("chat.navigation.attachment")) : [])
  const entries = () => props.directory.local() ? local() : props.directory.page().entries
  const filtered = createMemo(() => props.directory.local() ? filterUserInputEntries(local(), query(), language.locale()) : entries())
  const selectedMessageID = createMemo(() => {
    const selected = props.selectedMessageID
    if (selected && entries().some((entry) => entry.messageID === selected)) return selected
    return entries()[0]?.messageID
  })

  const dayLabel = createMemo(() => {
    const format = new Intl.DateTimeFormat(language.locale(), { month: "short", day: "numeric" })
    const today = new Date()
    const yesterday = new Date(today)
    yesterday.setDate(yesterday.getDate() - 1)
    const labels = new Map([[today.toDateString(), language.t("chat.navigation.today")], [yesterday.toDateString(), language.t("chat.navigation.yesterday")]])
    return (value: number) => {
      const date = new Date(value)
      const day = date.toDateString()
      const label = labels.get(day) ?? format.format(date)
      if (labels.size < 512) labels.set(day, label)
      return label
    }
  })
  const clock = createMemo(() => new Intl.DateTimeFormat(language.locale(), { hour: "2-digit", minute: "2-digit", hour12: false }))
  const timeLabel = (value: number) => {
    const age = Date.now() - value
    if (age >= 0 && age < 60_000) return language.t("chat.navigation.justNow")
    const date = new Date(value)
    const today = new Date()
    if (date.toDateString() !== today.toDateString()) return dayLabel()(value)
    return clock().format(date)
  }

  const rows = createMemo<NavigationRow[]>(() => {
    const result: NavigationRow[] = []
    let activeDay = ""
    for (const entry of filtered()) {
      const label = dayLabel()(entry.timestamp)
      if (label !== activeDay) {
        activeDay = label
        result.push({ type: "day", key: `day:${label}`, label })
      }
      result.push({ type: "entry", key: `entry:${entry.messageID}`, entry })
    }
    return result
  })

  let restoredSelection = false
  createEffect(() => {
    if (restoredSelection || props.mode !== "inputs") return
    const selected = props.selectedMessageID
    const handle = virtualizer()
    if (!selected || !handle) return
    const index = rows().findIndex((row) => row.type === "entry" && row.entry.messageID === selected)
    if (index < 0) return
    restoredSelection = true
    handle.scrollToIndex(index, { align: "center" })
  })

  // 筛选结果缩短后重置虚拟列表，避免保留远端滚动位置而出现空白。
  createEffect(
    on(
      [query, () => props.directory.page().before],
      () => {
        const frame = requestAnimationFrame(() => {
          if (rows().length) virtualizer()?.scrollToIndex(0, { align: "start" })
        })
        onCleanup(() => cancelAnimationFrame(frame))
      },
      { defer: true },
    ),
  )

  const jump = (entry: InputEntry) => {
    const sessionID = session.currentSessionID()
    props.onSelect(entry.messageID)
    props.onClose(false)
    requestAnimationFrame(() => requestUserInputJump({ messageID: entry.messageID, sessionID }))
  }

  return (
    <section
      data-component="conversation-navigator"
      data-mode={props.mode}
      aria-label={language.t("chat.navigation.title")}
      onKeyDown={(event) => {
        if (event.key !== "Escape" || event.defaultPrevented) return
        event.preventDefault()
        props.onClose()
      }}
    >
      <div data-slot="conversation-navigator-heading">
        <span data-slot="conversation-navigator-title">
          <Icon name="bullet-list" size="small" />
          <span>{language.t("chat.navigation.title")}</span>
        </span>
        <button
          type="button"
          data-slot="conversation-navigator-collapse"
          onClick={() => props.onClose()}
          aria-label={language.t("chat.navigation.close")}
        >
          <Icon name="close" size="small" />
        </button>
      </div>

      <Show when={sideChats().length}>
        <details class="side-chat-navigation">
          <summary>{language.t("chat.side.title")} ({sideChats().length})</summary>
          <ul>
            <For each={sideChats()}>
              {(side) => (
                <li>
                  <button type="button" onClick={() => {
                    const sessionID = session.currentSessionID()
                    if (!sessionID) return
                    vscode.postMessage({ type: "sideChat.open", sessionID, sideID: side.id })
                    props.onClose(false)
                  }}>
                    {side.title ?? language.t("chat.side.title")} · {new Date(side.createdAt).toLocaleString(language.locale())}
                  </button>
                </li>
              )}
            </For>
          </ul>
        </details>
      </Show>

      <div
        data-slot="conversation-navigator-tabs"
        role="tablist"
        aria-label={language.t("chat.navigation.title")}
        onKeyDown={(event) => {
          if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return
          event.preventDefault()
          const next =
            event.key === "Home"
              ? "inputs"
              : event.key === "End"
                ? "search"
                : props.mode === "inputs"
                  ? "search"
                  : "inputs"
          props.onModeChange(next)
          event.currentTarget.querySelector<HTMLButtonElement>(`[data-mode="${next}"]`)?.focus()
        }}
      >
        <button
          type="button"
          role="tab"
          data-mode="inputs"
          tabIndex={props.mode === "inputs" ? 0 : -1}
          aria-selected={props.mode === "inputs"}
          data-selected={props.mode === "inputs" ? "" : undefined}
          onClick={() => props.onModeChange("inputs")}
        >
          {language.t("chat.navigation.inputs")}
        </button>
        <button
          type="button"
          role="tab"
          data-mode="search"
          tabIndex={props.mode === "search" ? 0 : -1}
          aria-selected={props.mode === "search"}
          data-selected={props.mode === "search" ? "" : undefined}
          onClick={() => props.onModeChange("search")}
        >
          {language.t("chat.navigation.search")}
        </button>
      </div>

      <Show when={props.mode === "inputs"}>
        <div data-slot="conversation-navigator-tools">
          <span data-slot="conversation-navigator-count">
            {language.t(props.directory.back().length ? "chat.navigation.windowCount" : "chat.navigation.count", { count: String(entries().length) })}
          </span>
          <label data-slot="conversation-navigator-filter">
            <Icon name="filter" size="small" />
            <input
              value={query()}
              onInput={(event) => setQuery(event.currentTarget.value)}
              placeholder={language.t("chat.navigation.filter")}
              aria-label={language.t("chat.navigation.filter")}
            />
          </label>
        </div>

        <Show
          when={rows().length > 0}
          fallback={
            <div data-slot="conversation-navigator-empty" role="status">
              {query() ? language.t("chat.navigation.noMatches") : language.t("chat.navigation.empty")}
            </div>
          }
        >
          <div ref={setScrollRef} data-slot="conversation-navigator-list">
            <Show when={scrollRef()}>
              <Virtualizer ref={setVirtualizer} data={rows()} scrollRef={scrollRef()} itemSize={56} bufferSize={240}>
                {(row) => (
                  <Show
                    when={row.type === "entry" ? row.entry : undefined}
                    fallback={<div data-slot="conversation-navigator-day">{row.type === "day" ? row.label : ""}</div>}
                  >
                    {(entry) => (
                      <button
                        type="button"
                        data-slot="conversation-navigator-entry"
                        data-selected={entry().messageID === selectedMessageID() ? "" : undefined}
                        aria-current={entry().messageID === selectedMessageID() ? "location" : undefined}
                        onClick={() => jump(entry())}
                        title={entry().preview || language.t("chat.navigation.attachment")}
                      >
                        <span data-slot="conversation-navigator-dot" aria-hidden="true" />
                        <span data-slot="conversation-navigator-excerpt" dir="auto">
                          {entry().preview || language.t("chat.navigation.attachment")}
                        </span>
                        <time dateTime={new Date(entry().timestamp).toISOString()}>{timeLabel(entry().timestamp)}</time>
                      </button>
                    )}
                  </Show>
                )}
              </Virtualizer>
            </Show>
          </div>
        </Show>

        <Show when={props.directory.loading()}>
          <div data-slot="conversation-navigator-loading" role="status">
            <Spinner />
            <span>{language.t("chat.navigation.loadingEarlier")}</span>
          </div>
        </Show>
        <Show when={props.directory.error()}>
          <div role="alert">{props.directory.error()} <Button size="small" onClick={props.directory.retry}>{language.t("session.messages.retry")}</Button></div>
        </Show>
        <Show when={props.directory.back().length > 0}>
          <Button size="small" onClick={props.directory.newer}>{language.t("chat.navigation.newerInputs")}</Button>
        </Show>
        <Show when={!props.directory.local() && props.directory.page().ready}>
          <Button
            variant="secondary"
            size="small"
            disabled={props.directory.loading() || !props.directory.page().next}
            onClick={props.directory.older}
          >
            {language.t(props.directory.page().next ? "chat.navigation.loadEarlier" : props.directory.back().length ? "chat.navigation.oldestInput" : "task.header.allInputsLoaded")}
          </Button>
        </Show>
      </Show>

      <Show when={props.mode === "search"}>
        <div data-slot="conversation-navigator-search">
          <TranscriptSearch embedded onClose={props.onClose} />
        </div>
      </Show>
    </section>
  )
}
