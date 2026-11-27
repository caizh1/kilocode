/**
 * HistoryView component
 * Unified panel for local, cloud, and optional worktree session history.
 * Contains a source tab bar and an always-visible "Import session" button.
 */

import { Component, Show, createEffect, createSignal, onCleanup, type Accessor } from "solid-js"
import { Button } from "@chipmate/chipmate-ui/button"
import { useDialog } from "@chipmate/chipmate-ui/context/dialog"
import { useLanguage } from "../../context/language"
import { useSession } from "../../context/session"
import { useLocalTabs } from "../../context/local-tabs"
import { CloudImportDialog } from "../chat/CloudImportDialog"
import SessionList from "./SessionList"
import CloudSessionList from "./CloudSessionList"
import { isInternalOfflineBuild } from "../../../../src/shared/internal-offline"

interface HistoryViewProps {
  onSelectSession: (id: string) => void
  onBack?: () => void
  onShare?: (id: string) => void
  worktreeSessionIds?: Accessor<ReadonlySet<string> | undefined>
}

type Source = "local" | "cloud" | "worktree"

const EMPTY_SESSION_IDS = new Set<string>()

const HistoryView: Component<HistoryViewProps> = (props) => {
  const language = useLanguage()
  const dialog = useDialog()
  const session = useSession()
  const tabs = useLocalTabs()
  const [tab, setTab] = createSignal<Source>("local")
  const internal = isInternalOfflineBuild()
  let local: HTMLButtonElement | undefined
  let cloud: HTMLButtonElement | undefined
  let worktree: HTMLButtonElement | undefined
  let localPanel: HTMLDivElement | undefined
  let cloudPanel: HTMLDivElement | undefined
  let worktreePanel: HTMLDivElement | undefined

  const worktreeIds = () => props.worktreeSessionIds?.()

  createEffect(() => {
    if (tab() === "worktree" && !worktreeIds()) setTab("local")
  })

  createEffect(() => {
    const panel = tab() === "local" ? localPanel : tab() === "cloud" ? cloudPanel : worktreePanel

    const frame = requestAnimationFrame(() => {
      panel
        ?.querySelector<
          HTMLInputElement | HTMLTextAreaElement
        >('[data-slot="list-search"] input, [data-slot="list-search"] textarea')
        ?.focus()
    })

    onCleanup(() => cancelAnimationFrame(frame))
  })

  function openImport() {
    dialog.show(() => (
      <CloudImportDialog
        onImport={(id) => {
          selectCloudSession(id)
        }}
      />
    ))
  }

  function selectCloudSession(id: string) {
    tabs?.previewCloud(id)
    session.selectCloudSession(id)
    props.onBack?.()
  }

  function move(event: KeyboardEvent, current: Source) {
    const sources: Source[] = internal ? ["local"] : worktreeIds() ? ["local", "cloud", "worktree"] : ["local", "cloud"]
    const index = sources.indexOf(current)
    const source =
      event.key === "Home"
        ? sources[0]
        : event.key === "End"
          ? sources.at(-1)
          : event.key === "ArrowLeft"
            ? sources[(index - 1 + sources.length) % sources.length]
            : event.key === "ArrowRight"
              ? sources[(index + 1) % sources.length]
              : undefined
    const next = source === "local" ? local : source === "cloud" ? cloud : source === "worktree" ? worktree : undefined
    if (!next) return
    event.preventDefault()
    next.focus()
  }

  return (
    <div class="history-view">
      <div class="history-view-header">
        <Button variant="ghost" size="small" icon="arrow-left" onClick={() => props.onBack?.()}>
          {language.t("common.goBack")}
        </Button>
        <div class="history-view-tabs" role="tablist" aria-label={language.t("session.history.sources")}>
          <button
            ref={local}
            id="history-tab-local"
            class="history-tab-btn"
            classList={{ "history-tab-btn--active": tab() === "local" }}
            type="button"
            role="tab"
            aria-selected={tab() === "local"}
            aria-controls="history-panel-local"
            tabIndex={tab() === "local" ? 0 : -1}
            onClick={() => setTab("local")}
            onKeyDown={(event) => move(event, "local")}
          >
            {language.t("session.tab.local")}
          </button>
          {!internal && (
            <button
              ref={cloud}
              id="history-tab-cloud"
              class="history-tab-btn"
              classList={{ "history-tab-btn--active": tab() === "cloud" }}
              type="button"
              role="tab"
              aria-selected={tab() === "cloud"}
              aria-controls="history-panel-cloud"
              tabIndex={tab() === "cloud" ? 0 : -1}
              onClick={() => setTab("cloud")}
              onKeyDown={(event) => move(event, "cloud")}
            >
              {language.t("session.tab.cloud")}
            </button>
          )}
        </div>
        {!internal && (
          <Button variant="secondary" size="small" onClick={openImport} class="history-import-btn">
            {language.t("session.cloud.import")}
          </Button>
        )}
      </div>

      <div
        class="history-view-content"
        ref={localPanel}
        id="history-panel-local"
        role="tabpanel"
        aria-labelledby="history-tab-local"
        hidden={tab() !== "local"}
      >
        {tab() === "local" && <SessionList onShare={props.onShare} onSelectSession={props.onSelectSession} />}
      </div>
      {!internal && (
        <div
          class="history-view-content"
          ref={cloudPanel}
          id="history-panel-cloud"
          role="tabpanel"
          aria-labelledby="history-tab-cloud"
          hidden={tab() !== "cloud"}
        >
          {tab() === "cloud" && <CloudSessionList onSelectSession={selectCloudSession} />}
        </div>
      )}
    </div>
  )
}

export default HistoryView
