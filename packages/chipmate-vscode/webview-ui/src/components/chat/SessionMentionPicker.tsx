/** @jsxImportSource solid-js */

import { onMount, Show } from "solid-js"
import { Button } from "@chipmate/chipmate-ui/button"
import { Icon } from "@chipmate/chipmate-ui/icon"
import { List } from "@chipmate/chipmate-ui/list"
import type { SessionSearchItem } from "../../types/messages"
import { useLanguage } from "../../context/language"
import { formatRelativeDate } from "../../utils/date"

interface Props {
  sessions: SessionSearchItem[]
  loading: boolean
  error?: string
  hasMore: boolean
  includeArchived: boolean
  onSearch: (query: string) => void
  onIncludeArchived: (value: boolean) => void
  onLoadMore: () => void
  onRetry: () => void
  onSelect: (session: SessionSearchItem) => void
  onClose: () => void
}

export function SessionMentionPicker(props: Props) {
  const { t } = useLanguage()
  let root: HTMLDivElement | undefined
  onMount(() => queueMicrotask(() => root?.querySelector<HTMLInputElement>('input:not([type="checkbox"])')?.focus({ preventScroll: true })))

  return (
    <div
      ref={root}
      class="session-mention-picker"
      aria-label={t("prompt.pastChats.title")}
      aria-busy={props.loading}
      onKeyDown={(event) => {
        if (event.key !== "Escape") return
        event.preventDefault()
        event.stopPropagation()
        props.onClose()
      }}
    >
      <List<SessionSearchItem>
        items={props.sessions}
        key={(item) => item.id}
        skipFilter={() => true}
        onFilter={props.onSearch}
        search={{ placeholder: t("prompt.pastChats.search"), autofocus: true }}
        emptyMessage={props.loading ? t("prompt.pastChats.loading") : props.error ? "" : t("prompt.pastChats.empty")}
        onSelect={(item) => {
          if (item && !props.loading && !props.error) props.onSelect(item)
        }}
      >
        {(item) => (
          <span class="session-mention-item" title={item.directory}>
            <Icon name="history" class="file-mention-icon" />
            <span class="session-mention-detail">
              <span class="session-mention-title">{item.title}</span>
              <span class="session-mention-source">
                {item.worktree ?? item.directory}{item.archived ? ` · ${t("prompt.pastChats.archived")}` : ""}
              </span>
            </span>
            <span class="session-mention-time" title={new Date(item.updated).toLocaleString()}>
              {formatRelativeDate(new Date(item.updated).toISOString())}
            </span>
          </span>
        )}
      </List>
      <div class="session-mention-actions">
        <label><input type="checkbox" checked={props.includeArchived} onChange={(event) => props.onIncludeArchived(event.currentTarget.checked)} />{t("prompt.pastChats.includeArchived")}</label>
        <Show when={props.hasMore && !props.error}>
          <Button size="small" variant="ghost" disabled={props.loading} onClick={props.onLoadMore}>{t("prompt.pastChats.more")}</Button>
        </Show>
        <Show when={props.error}>
          <span role="alert">{t("prompt.pastChats.error")}</span>
          <Button size="small" variant="ghost" onClick={props.onRetry}>{t("prompt.pastChats.retry")}</Button>
        </Show>
      </div>
    </div>
  )
}
