import { createContext, useContext, createMemo, createSignal, onCleanup, createEffect } from "solid-js"
import type { ParentComponent, Accessor } from "solid-js"
import { useVSCode } from "./vscode"
import type { ExtensionMessage, IndexingStatus } from "../types/messages"
import {
  applyIndexingStatusMessage,
  ensureIndexingPipelines,
  formatIndexingLabel,
  indexingTone,
  type IndexingPipelines,
  type IndexingTone,
} from "./indexing-utils"
import { useConfig } from "./config"

interface IndexingContextValue {
  status: Accessor<IndexingStatus>
  loading: Accessor<boolean>
  label: Accessor<string>
  tone: Accessor<IndexingTone>
  pipelines: Accessor<IndexingPipelines>
  watchStatus: () => void
}

const initial: IndexingStatus = {
  state: "Disabled",
  message: "Indexing disabled.",
  processedFiles: 0,
  totalFiles: 0,
  percent: 0,
}

export {
  formatIndexingDiagnostic,
  formatIndexingDiagnostics,
  formatIndexingLabel,
  formatIndexingPipelineLabel,
  hasIndexingDiagnostics,
  indexingDiagnosticMessage,
  indexingPipelineDescription,
  indexingPipelineTone,
  indexingTone,
  localizeIndexingText,
} from "./indexing-utils"

const IndexingContext = createContext<IndexingContextValue>()

export const IndexingProvider: ParentComponent<{ onDemand?: boolean }> = (props) => {
  const vscode = useVSCode()
  const { features } = useConfig()
  const [status, setStatus] = createSignal<IndexingStatus>(initial)
  const [loading, setLoading] = createSignal(true)
  const [watchers, setWatchers] = createSignal(0)

  const unsubscribe = vscode.onMessage((message: ExtensionMessage) => {
    applyIndexingStatusMessage(message, setStatus, setLoading)
  })

  onCleanup(unsubscribe)

  createEffect(() => {
    if (props.onDemand && !watchers()) return
    if (!features().indexing) {
      setStatus(initial)
      setLoading(false)
      return
    }

    setLoading(true)
    let retries = 0
    const maxRetries = 5
    const retryMs = 500

    vscode.postMessage({ type: "requestIndexingStatus" })

    const retryTimer = setInterval(() => {
      retries++
      if (!loading() || retries >= maxRetries) {
        clearInterval(retryTimer)
        return
      }
      vscode.postMessage({ type: "requestIndexingStatus" })
    }, retryMs)

    onCleanup(() => clearInterval(retryTimer))
  })

  const value: IndexingContextValue = {
    status,
    loading,
    label: createMemo(() => formatIndexingLabel(status())),
    tone: createMemo(() => indexingTone(status())),
    pipelines: createMemo(() => ensureIndexingPipelines(status())),
    watchStatus() {
      if (!props.onDemand) return
      setWatchers((count) => count + 1)
      onCleanup(() => setWatchers((count) => count - 1))
    },
  }

  return <IndexingContext.Provider value={value}>{props.children}</IndexingContext.Provider>
}

export function useIndexing(): IndexingContextValue {
  const context = useContext(IndexingContext)
  if (!context) {
    throw new Error("useIndexing must be used within an IndexingProvider")
  }
  return context
}
