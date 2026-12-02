import { DragDropProvider, DragDropSensors, DragOverlay, closestCenter } from "@thisbeyond/solid-dnd"
import type { DragEvent } from "@thisbeyond/solid-dnd"
import { Show, createMemo, createSignal, type Component } from "solid-js"
import { useLanguage } from "../../context/language"
import { useLocalTabs } from "../../context/local-tabs"
import { useSession } from "../../context/session"
import { focusPrompt, focusSelectedTab, focusTabElement, handleTabKey } from "../../utils/tab-navigation"
import { setTabWidths } from "../../utils/tab-widths"
import { useVSCode } from "../../context/vscode"
import { SessionTab } from "./SessionTab"
import { SessionTabList } from "./SessionTabList"
import { SessionTabMenu } from "./SessionTabMenu"
import { SessionTabSwitcher } from "./SessionTabSwitcher"
import { Button } from "@chipmate/chipmate-ui/button"
import { ConstrainDragYAxis, SortableTabContainer } from "./TabDnd"

export const SessionTabStrip: Component = () => {
  const tabs = useLocalTabs()
  const session = useSession()
  const language = useLanguage()
  const vscode = useVSCode()
  const [dragging, setDragging] = createSignal<string>()
  const [announcement, setAnnouncement] = createSignal("")
  if (!tabs) return null

  const items = createMemo(() => new Map(session.sessions().map((item) => [item.id, item])))
  const title = (id: string) => {
    if (tabs.isDraft(id)) return language.t("sidebar.session.newSession")
    const known = items().get(id)?.title ?? tabs.knownTitle(id)
    return known === undefined ? language.t("session.titleLoading") : known || language.t("session.untitled")
  }
  const working = (id: string) => {
    const status = session.allStatusMap()[id]
    return status?.type === "busy" || status?.type === "retry"
  }
  const middle = (id: string, event: MouseEvent) => {
    if (event.button !== 1) return
    event.preventDefault()
    event.stopPropagation()
    if (!tabs.isPinned(id)) close(id, false)
  }
  const key = (id: string, event: KeyboardEvent) => {
    const root = event.currentTarget instanceof HTMLElement ? event.currentTarget.closest('[role="tablist"]') : null
    if (
      (event.metaKey || event.ctrlKey) &&
      event.shiftKey &&
      (event.key === "ArrowLeft" || event.key === "ArrowRight")
    ) {
      event.preventDefault()
      const ids = tabs.ids()
      const target = tabs.move(id, event.key === "ArrowLeft" ? -1 : 1)
      if (target === undefined) return
      tabs.persist()
      setAnnouncement(`${title(id)} ${target + 1}/${ids.length}`)
      focusTabElement(root, id)
      return
    }
    handleTabKey({ ids: tabs.ids(), id, event, select: tabs.select, root })
  }
  const rows = createMemo(() =>
    tabs.ids().map((id) => ({
      id,
      title: title(id),
      active: tabs.active() === id,
      busy: working(id),
      pending: tabs.isDraft(id),
      pinned: tabs.isPinned(id),
    })),
  )
  const freeze = () => setTabWidths(true, document)
  const release = () => setTabWidths(false, document)
  const close = (id: string, restore = true) => {
    freeze()
    const active = tabs.active() === id
    tabs.close(id)
    if (!active && restore) focusSelectedTab(document, focusPrompt)
    requestAnimationFrame(release)
  }
  const closeOthers = (id: string) => {
    freeze()
    tabs.closeOthers(id)
    focusTabElement(document, id, focusPrompt)
    requestAnimationFrame(release)
  }
  const togglePin = async (id: string) => {
    if (await tabs.pin(id, !tabs.isPinned(id))) focusTabElement(document, id, focusPrompt)
  }
  const dragStart = (event: DragEvent) => {
    const id = event.draggable?.id
    if (typeof id !== "string") return
    freeze()
    setDragging(id)
  }
  const dragOver = (event: DragEvent) => {
    const from = event.draggable?.id
    const to = event.droppable?.id
    if (typeof from === "string" && typeof to === "string") tabs.reorder(from, to)
  }
  const dragEnd = () => {
    setDragging(undefined)
    release()
    tabs.persist()
  }

  return (
    <DragDropProvider
      collisionDetector={closestCenter}
      onDragStart={dragStart}
      onDragOver={dragOver}
      onDragEnd={dragEnd}
    >
      <DragDropSensors />
      <ConstrainDragYAxis />
      <div
        data-component="session-tabs"
        class="am-tab-bar session-tab-bar"
        onPointerLeave={() => {
          if (!dragging()) release()
        }}
      >
        <SessionTabList
          ids={tabs.ids}
          active={tabs.active}
          isPinned={tabs.isPinned}
          renderTab={(id) => (
            <SortableTabContainer id={id}>
              <SessionTabMenu
                showFork
                onFork={
                  !tabs.isDraft(id) && !working(id)
                    ? () => vscode.postMessage({ type: "forkSession", sessionId: id })
                    : undefined
                }
                pinned={tabs.isPinned(id)}
                onPin={tabs.isDraft(id) ? undefined : () => void togglePin(id)}
                onClose={() => close(id)}
                onCloseOthers={
                  tabs.ids().some((tab) => tab !== id && !tabs.isPinned(tab)) ? () => closeOthers(id) : undefined
                }
              >
                <SessionTab
                  title={title(id)}
                  active={tabs.active() === id}
                  busy={working(id)}
                  selecting={tabs.selecting() === id}
                  pinnedLabel={tabs.isPinned(id) ? language.t("session.tabs.pinned") : undefined}
                  closeTitle={language.t("common.closeTab")}
                  closeLabel={language.t("common.closeTab")}
                  role="tab"
                  selected={tabs.active() === id}
                  tabIndex={tabs.active() === id ? 0 : -1}
                  closeTabIndex={tabs.active() === id ? 0 : -1}
                  keyShortcuts="Meta+Shift+ArrowLeft Control+Shift+ArrowLeft Meta+Shift+ArrowRight Control+Shift+ArrowRight"
                  onSelect={(event) => tabs.select(id, event)}
                  onMiddleClick={(event) => middle(id, event)}
                  onKeyDown={(event) => key(id, event)}
                  onClose={() => close(id)}
                />
              </SessionTabMenu>
            </SortableTabContainer>
          )}
        />
        <Show when={tabs.ids().length > 1}>
          <div class="session-tab-switcher-wrap">
            <SessionTabSwitcher
              items={rows}
              labels={{
                open: language.t("session.tabs.switcher.open"),
                search: language.t("session.tabs.switcher.search"),
                close: language.t("common.closeTab"),
                current: language.t("session.tabs.switcher.current"),
                pending: language.t("session.tabs.switcher.pending"),
                busy: language.t("session.tabs.switcher.busy"),
                pinned: language.t("session.tabs.pinned"),
              }}
              onSelect={tabs.select}
              onRestore={focusPrompt}
              onClose={(id) => close(id, false)}
            />
          </div>
        </Show>
        <div class="night-city-tab-add">
          <Button
            variant="ghost"
            size="small"
            aria-label="新建会话标签"
            title="新建会话标签"
            onClick={() => tabs.add()}
          >
            <span class="codicon codicon-add" aria-hidden="true" />
          </Button>
        </div>
      </div>
      <div class="sr-only" aria-live="polite">
        {announcement()}
      </div>
      <DragOverlay>
        <Show when={tabs.selecting()}>
          {(id) => <span role="status" class="sr-only">正在切换到 {title(id())}</span>}
        </Show>
        <Show when={dragging()}>{(id) => <div class="session-tab-overlay">{title(id())}</div>}</Show>
      </DragOverlay>
    </DragDropProvider>
  )
}
