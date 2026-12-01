import { createSideChatPrompt, restoreSideChatCursor } from "./side-chat-prompt"
import { inputEventStart, measureWebviewStall } from "../../context/conversation-trace"
import { waitForPreparedConnection } from "../../utils/prepared-connection"
import { Identifier } from "../../utils/id"
import { hasDraftContent, sameSubmissionDraft } from "../../../../src/shared/session-surface"
import { useCommandIntroduction } from "../../hooks/useCommandIntroduction"
/**
 * PromptInput component
 * Text input with send/abort buttons, ghost-text autocomplete, and @ file mention support
 */

import {
  batch,
  createSignal,
  createEffect,
  on,
  For,
  Index,
  onCleanup,
  onMount,
  Show,
  untrack,
  type Accessor,
  type Component,
} from "solid-js"
import { Button } from "@chipmate/chipmate-ui/button"
import { IconButton } from "@chipmate/chipmate-ui/icon-button"
import { Tooltip } from "@chipmate/chipmate-ui/tooltip"
import { DropdownMenu } from "@chipmate/chipmate-ui/dropdown-menu"
import { FileIcon } from "@chipmate/chipmate-ui/file-icon"
import { Icon } from "@chipmate/chipmate-ui/icon"
import { showToast } from "@chipmate/chipmate-ui/toast"
import { useI18n } from "@chipmate/chipmate-ui/context/i18n"
import { useSession } from "../../context/session"
import { useLocalTabs } from "../../context/local-tabs"
import { useServer } from "../../context/server"
import { useEnterprise } from "../../context/enterprise"
import { indexingPipelineDescription, indexingPipelineTone, useIndexing } from "../../context/indexing"
import { indexingButtonVisible } from "../../context/indexing-utils"
import { useLanguage } from "../../context/language"
import { CaptureButton } from "./CaptureButton"
import { useVSCode } from "../../context/vscode"
import { useConfig } from "../../context/config"
import { useProvider } from "../../context/provider"
import { ModelSelector } from "../shared/ModelSelector"
import { ModeSwitcher } from "../shared/ModeSwitcher"
import { SandboxButtonBase, SandboxTooltipContent } from "../shared/SandboxButton"
import { PromptStatusIcon } from "../shared/PromptStatusIcon"
import { speechAction, SpeechToTextButton } from "../speech-to-text/SpeechToTextButton"
import { canUseSpeechToText, selectedSpeechToTextModel } from "../speech-to-text/availability"
import { ThinkingSelector, thinkingVariantLabel } from "../shared/ThinkingSelector"
import { useFileMention } from "../../hooks/useFileMention"
import type { MentionResult } from "../../hooks/file-mention-utils"
import { useTerminalContext } from "../../hooks/useTerminalContext"
import { useGitChangesContext } from "../../hooks/useGitChangesContext"
import { hasTerminalMention } from "../../hooks/terminal-context-utils"
import { hasGitChangesMention } from "../../hooks/git-changes-context-utils"
import { useSlashCommand, type SlashCommandEntry } from "../../hooks/useSlashCommand"
import { PromptSuggestions } from "./PromptSuggestions"
import { isInternalOfflineBuild } from "../../../../src/shared/internal-offline"
import { usePromptPrediction } from "../../hooks/usePromptPrediction"
import { useGhostText } from "../../hooks/useGhostText"
import { useSpeechToText } from "../speech-to-text/useSpeechToText"
import { useImageAttachments, type ImageAttachment } from "../../hooks/useImageAttachments"
import { usePromptReferences } from "../../hooks/usePromptReferences"
import { useFutureSkin } from "../../hooks/useFutureSkin"
import { PromptSubmit } from "./PromptSubmit"
import { PromptReferenceActions, PromptReferenceSummary } from "./PromptReferences"
import { convertToMentionPath } from "../../utils/path-mentions"
import { SessionMentionPicker } from "./SessionMentionPicker"
import { usePromptHistory } from "../../hooks/usePromptHistory"
import { cycleVariant } from "../../context/session-variant-store"
import { WandSparkles } from "@chipmate/chipmate-ui/lucide"
import {
  fileName,
  dirName,
  buildHighlightSegments,
  atEnd,
  orderedListEdit,
  insertSpacedText,
  isPromptBusy,
  isPathMention,
  applySandboxStates,
  type SandboxDefaultState,
  type SandboxState,
} from "./prompt-input-utils"
import type {
  ExtensionMessage,
  IndexingPipelineStatus,
  ReviewComment,
  SendMessageFailedMessage,
  TextPart,
  SessionSearchItem,
} from "../../types/messages"
import { formatReviewCommentsMarkdown, mergeReviewComments } from "../../utils/review-comment-markdown"
import {
  createdDraftKey,
  movePromptDraft,
  pendingDraftKey,
  scopeDraftKey,
  sessionDraftKey,
} from "../../utils/prompt-drafts"
import { useDraftStore } from "../../context/enterprise"
import { ReviewComments } from "./ReviewComments"
import { EmbeddedReviewBoundary } from "./EmbeddedReviewBoundary"
import { isEmbeddedReviewPrompt } from "./embedded-review-boundary"
import { isEnterKeyCommitNotIme } from "../../utils/ime-enter"
import { parseMemoryCommand } from "../../utils/memory-command"
import { useMemory } from "../../context/memory"
import { useSessionSurface } from "../../context/session-surface"
import { useManualCompaction } from "../../context/manual-compaction"
import {
  selectedMessage,
  selectionMessage,
  selectionPrefix,
  parseSelections,
  type TextSelection,
} from "../../../../src/shared/text-selections"
import { TextSelectionAttachments } from "./TextSelectionAttachments"
import { PROMPT_TEXT_LIMIT, PROMPT_DRAFT_LIMIT, promptEditFits } from "../../utils/prompt-limit"

const IndexingProgressButton: Component<{
  title: string
  label: string
  icon: "database" | "book"
  fillAxis: "horizontal" | "vertical"
  status: () => IndexingPipelineStatus
  onClick: () => void
}> = (props) => {
  const tone = () => indexingPipelineTone(props.status())
  const progress = () => Math.min(100, Math.max(0, props.status().percent))
  const fill = () => {
    const status = props.status()
    if (status.state === "Disabled" || status.state === "Error") return 0
    if (status.state === "Complete" && tone() === "success") return 100
    return progress()
  }
  const clip = () => {
    const inset = 100 - fill()
    if (props.fillAxis === "horizontal") return `inset(0 ${inset}% 0 0)`
    return `inset(${inset}% 0 0 0)`
  }
  const state = () => (props.status().state === "In Progress" ? "indexing" : props.status().state.toLowerCase())
  const mark = () => indexingMark(props.status())
  const label = () => {
    const status = props.status()
    const issues =
      status.errorCount > 0 || status.staleCount > 0 ? `, ${status.errorCount} errors, ${status.staleCount} stale` : ""
    return `${props.title}: ${status.state}, ${progress()}%${issues}`
  }

  return (
    <Tooltip value={<IndexingProgressTooltip title={props.title} status={props.status} />} placement="top">
      <Button
        variant="ghost"
        size="small"
        onClick={props.onClick}
        aria-label={label()}
        aria-busy={props.status().state === "In Progress"}
        data-ui="qa-indexing-item"
        data-state={state()}
        data-tone={tone()}
        data-progress={progress()}
        class="prompt-indexing-button"
      >
        <span class="prompt-indexing-codicon-stack" aria-hidden="true">
          <span class={`codicon codicon-${props.icon} prompt-indexing-codicon prompt-indexing-codicon--base`} />
          <span
            class={`codicon codicon-${props.icon} prompt-indexing-codicon prompt-indexing-codicon--fill`}
            style={`clip-path: ${clip()};`}
          />
          <span class={`codicon codicon-${mark()} prompt-indexing-status-codicon`} />
        </span>
        <span class="prompt-indexing-label" aria-hidden="true">
          {props.label}
        </span>
      </Button>
    </Tooltip>
  )
}

const indexingMark = (status: IndexingPipelineStatus) => {
  const tone = indexingPipelineTone(status)
  if (status.state === "Error") return "error"
  if (status.state === "In Progress") return "sync"
  if (tone === "success") return "check"
  if (tone === "warning") return "warning"
  return "circle-outline"
}

const IndexingProgressTooltip: Component<{
  title: string
  status: () => IndexingPipelineStatus
}> = (props) => {
  const status = props.status
  return (
    <div class="prompt-indexing-tooltip">
      <div class="prompt-indexing-tooltip__title">{props.title}</div>
      <div class="prompt-indexing-tooltip__row">
        <span>Status</span>
        <strong>{status().state}</strong>
      </div>
      <div class="prompt-indexing-tooltip__row">
        <span>Progress</span>
        <strong>
          {status().percent}% ({status().processedFiles}/{status().totalFiles})
        </strong>
      </div>
      <div class="prompt-indexing-tooltip__row">
        <span>Issues</span>
        <strong>
          {status().errorCount} errors, {status().staleCount} stale, {status().skippedCount} skipped
        </strong>
      </div>
      <Show when={status().lastFullScanAt}>
        <div class="prompt-indexing-tooltip__row">
          <span>Last full scan</span>
          <strong>{formatScanTime(status().lastFullScanAt)}</strong>
        </div>
      </Show>
      <Show when={indexingPipelineDescription(status())}>
        <div class="prompt-indexing-tooltip__detail">{indexingPipelineDescription(status())}</div>
      </Show>
    </div>
  )
}

function formatScanTime(value?: string): string {
  if (!value) return "Never"
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return value
  return date.toLocaleString()
}

interface PromptInputProps {
  sideChat?: boolean
  predictionEnabled?: boolean
  blocked?: () => boolean
  blockedReason?: () => string | undefined
  /** When true, session is busy only because a suggestion is pending — treat as idle for input */
  suggesting?: () => boolean
  /** When true, session is busy only because a question is pending — treat as idle for input */
  questioning?: () => boolean
  boxId?: string
  pendingSessionID?: string
  selectionRequest?: TextSelection
  onSelectionHandled?: () => void
  onNavigateSelection?: (selection: TextSelection) => void
}

type MermaidRepairEvent = CustomEvent<{ sessionID: string; source: string; error: string }>
type PlantUmlRepairEvent = CustomEvent<{ sessionID: string; source: string; error: string }>

export const PromptInput: Component<PromptInputProps> = (props) => {
  const session = useSession()
  const tabs = useLocalTabs()
  const server = useServer()
  const enterprise = useEnterprise()
  const focusTrace = (stage: "mounted" | "unmounted" | "pointer" | "focus" | "blur", target?: EventTarget | null) => {
    const requestId = enterprise().requestId
    if (!requestId) return
    vscode.trace({
      stage: `ldap-input-${stage}`, requestId,
      result: target instanceof HTMLElement ? target.tagName : document.activeElement?.tagName,
    })
  }
  onMount(() => focusTrace("mounted"))
  onCleanup(() => focusTrace("unmounted"))
  const {
    beginPendingSend,
    clearPendingDraftDiscarded,
    clearSessionDraftDiscarded,
    drafts,
    finishPendingSend,
    imageDrafts,
    isPendingDraftDiscarded,
    isSessionDraftDiscarded,
    reviewDrafts,
    pastChatDrafts,
    savePromptDraft,
    scrollDrafts,
    selectionDrafts,
  } = useDraftStore()
  function finishPending(id: string | undefined): boolean {
    if (!id) return false
    finishPendingSend(id)
    if (!isPendingDraftDiscarded(id)) return false
    clearPendingDraftDiscarded(id)
    return true
  }

  function beginPending(id: string | undefined) {
    if (id) beginPendingSend(id)
  }
  const indexing = useIndexing()
  const { config, globalConfig, settings, features } = useConfig()
  const provider = useProvider()
  const language = useLanguage()
  const i18n = useI18n()
  const vscode = useVSCode()
  const projectMemory = useMemory()
  const surface = useSessionSurface()
  const manualCompaction = useManualCompaction()
  const sid = () => session.currentSessionID() ?? props.pendingSessionID ?? session.draftSessionID() ?? undefined
  const documentAgent = () => session.selectedAgent(sid()) === "document"
  const documentScope = () => {
    const id = sid()
    if (!id) return "documents" as const
    return session.sessions().find((item) => item.id === id)?.documentAgentScope ?? "documents"
  }
  const documentCodeEnabled = () => documentScope() === "documents_and_code"
  const restoreDocumentOnly = () => {
    const id = sid()
    if (!id || !documentCodeEnabled()) return
    vscode.postMessage({ type: "setDocumentAgentScope", sessionID: id, scope: "documents" })
  }
  const ctx = () => {
    const id = props.boxId
    if (!id || !id.startsWith("agent-manager:")) return undefined
    const rest = id.slice("agent-manager:".length)
    return rest === "unassigned" ? undefined : rest
  }
  const hasGit = () => server.gitInstalled()
  const mention = useFileMention(vscode, sid, hasGit)
  const terminal = useTerminalContext(vscode)
  const git = useGitChangesContext(vscode, ctx, hasGit)
  const imageAttach = useImageAttachments(
    () => draftKey(),
    (description) => showToast({ variant: "error", title: "图片未添加", description }),
    () => [...imageDrafts.values()].flat(),
  )
  const references = usePromptReferences({
    scope: () => draftKey(),
    text: () => text(),
    directory: () => server.workspaceDirectory(),
    element: () => textareaRef,
    setText: (value) => setText(value),
    resize: () => adjustHeight(),
    mention,
    addImage: imageAttach.add,
  })
  const night = useFutureSkin()
  createEffect(
    on(
      night,
      () => {
        const frame = requestAnimationFrame(() => adjustHeight())
        onCleanup(() => cancelAnimationFrame(frame))
      },
      { defer: true },
    ),
  )
  imageAttach.setFilePathDropHandler((paths) => {
    const cwd = server.workspaceDirectory()
    const resolved = paths.map((p) => convertToMentionPath(p, cwd))
    const ref = textareaRef
    if (!ref) return
    const val = ref.value
    const cursor = ref.selectionStart ?? val.length
    const before = val.substring(0, cursor)
    const after = val.substring(cursor)
    const inserted = resolved.map((p) => `@${p}`).join(" ")
    const result = before + inserted + " " + after
    ref.value = result
    setText(result)
    mention.addPaths(resolved, cwd)
    const pos = cursor + inserted.length + 1
    ref.setSelectionRange(pos, pos)
    ref.focus()
    adjustHeight()
  })
  const history = usePromptHistory()
  let composerRef: HTMLDivElement | undefined
  const [thinkingOpen, setThinkingOpen] = createSignal(false)
  const [moreOpen, setMoreOpen] = createSignal(false)
  createEffect(
    on(
      sid,
      () => {
        setMoreOpen(false)
        setThinkingOpen(false)
      },
      { defer: true },
    ),
  )
  let moreMenu: HTMLDivElement | undefined
  const [composerWidth, setComposerWidth] = createSignal(640)
  const compactTools = () =>
    composerWidth() < 560 + (documentAgent() ? 120 : 0) + (sandboxVisible() ? 36 : 0) + (canUseSpeech() ? 36 : 0)
  const observeComposer = (element: HTMLDivElement) => {
    composerRef = element
    const observer = new ResizeObserver(([entry]) => {
      if (entry) setComposerWidth(entry.contentRect.width)
    })
    observer.observe(element)
    onCleanup(() => observer.disconnect())
  }
  let textareaRef: HTMLTextAreaElement | undefined
  let highlightRef: HTMLDivElement | undefined
  let dropdownRef: HTMLDivElement | undefined
  let slashDropdownRef: HTMLDivElement | undefined
  let expandRef: HTMLButtonElement | undefined
  let cursor: { start: number; end: number; direction: "forward" | "backward" | "none" } | undefined

  const focusInput = () => {
    const ref = textareaRef
    if (!ref?.isConnected) return
    ref.focus({ preventScroll: true })
    if (!cursor) return
    ref.setSelectionRange(cursor.start, cursor.end, cursor.direction)
    cursor = undefined
  }

  const restoreInput = () => {
    const ref = textareaRef
    if (!ref?.isConnected) return
    adjustHeight()
    focusInput()
    const scroll = scrollDrafts.get(draftKey()) ?? 0
    ref.scrollTop = scroll
    if (highlightRef) highlightRef.scrollTop = scroll
  }

  const boxKey = () => props.boxId ?? "prompt:default"
  const blockedHelpId = () => `${boxKey().replace(/[^a-zA-Z0-9_-]/g, "-")}-blocked-help`
  const rawKey = () =>
    sessionDraftKey(session.currentSessionID()) ??
    pendingDraftKey(props.pendingSessionID ?? session.draftSessionID()) ??
    "new"
  const draftKey = () => scopeDraftKey(boxKey(), rawKey())
  const [workspaceFolders, setWorkspaceFolders] = createSignal<Partial<Record<string, string[]>>>({})
  const draftFolders = () => workspaceFolders()[draftKey()]
  const saveDraft = (
    key: string,
    next: string,
    comments: ReviewComment[],
    imgs: ImageAttachment[],
    scroll = textareaRef?.scrollTop ?? scrollDrafts.get(key) ?? 0,
    selected = selections(),
  ) => savePromptDraft(key, next, comments, imgs, scroll, selected)
  const pastChats = () => [...mention.mentionedSessions()].map(([token, item]) => ({ ...item, token }))
  const savePastChats = (key: string, items: SessionSearchItem[]) => {
    if (items.length) pastChatDrafts.set(key, items)
    else pastChatDrafts.delete(key)
  }
  const readDraft = () => ({
    pastChats: pastChats(),
    text: text(),
    comments: reviewComments(),
    selections: selections(),
    images: imageAttach.images(),
    scroll: textareaRef?.scrollTop ?? scrollDrafts.get(draftKey()) ?? 0,
  })

  const [text, setText] = createSignal("")
  const [selections, setSelections] = createSignal<TextSelection[]>([])
  const [reviewComments, setReviewComments] = createSignal<ReviewComment[]>([])
  const [enhancing, setEnhancing] = createSignal(false)
  const [collapsed, setCollapsed] = createSignal(false)
  const [reviewBoundaryExpanded, setReviewBoundaryExpanded] = createSignal(true)
  const [autoApprove, setAutoApprove] = createSignal(false)
  const [sandboxes, setSandboxes] = createSignal<Record<string, SandboxState>>({})
  const [sandboxDefault, setSandboxDefault] = createSignal<SandboxDefaultState>()
  const [sandboxRequests, setSandboxRequests] = createSignal<Record<string, string>>({})
  let sandboxRetry: ReturnType<typeof setTimeout> | undefined
  let sandboxAttempts = 0
  const sandboxID = () => {
    const id = session.currentSessionID()
    return id?.startsWith("cloud:") ? undefined : id
  }
  const sandboxVisible = () =>
    features().sandboxControls &&
    globalConfig().sandbox?.enabled === true &&
    !session.currentSessionID()?.startsWith("cloud:")
  const sandbox = () => {
    const id = sandboxID()
    return id ? sandboxes()[id] : undefined
  }
  const sandboxEnabled = () => (sandboxID() ? sandbox()?.enabled : sandboxDefault()?.enabled) ?? false
  const sandboxAvailable = () => (sandboxID() ? sandbox()?.available : sandboxDefault()?.available) ?? false
  const sandboxReason = () => (sandboxID() ? sandbox()?.reason : sandboxDefault()?.reason)
  const sandboxReady = () => (sandboxID() ? sandbox() !== undefined : sandboxDefault() !== undefined)
  const sandboxNetworkEnabled = () => config().sandbox?.network !== "allow"
  const sandboxRequest = (sessionID?: string) => sandboxRequests()[sessionID ?? ""]
  const sandboxDisabled = () =>
    !server.isConnected() || !sandboxReady() || !sandboxAvailable() || sandboxRequest(sandboxID()) !== undefined
  const requestSandbox = () => {
    if (server.connectionState() !== "connected") return
    const sessionID = sandboxID()
    if (sessionID) {
      vscode.postMessage({ type: "requestSandboxStatus", sessionID })
      return
    }
    vscode.postMessage({ type: "requestSandboxDefault", agentManagerContext: ctx() })
  }
  const toggleSandbox = () => {
    const sessionID = sandboxID()
    if (!sandboxVisible() || sandboxDisabled()) return
    const requestID = crypto.randomUUID()
    if (!sessionID) saveDraft(draftKey(), text(), reviewComments(), imageAttach.images())
    setSandboxRequests((current) => ({ ...current, [sessionID ?? ""]: requestID }))
    if (!sessionID) {
      vscode.postMessage({
        type: "setSandboxDefault",
        enabled: !sandboxDefault()!.desired,
        requestID,
        agentManagerContext: ctx(),
      })
      return
    }
    vscode.postMessage({
      type: "toggleSandbox",
      sessionID,
      requestID,
      agentManagerContext: ctx(),
    })
  }
  const slash = useSlashCommand(
    vscode,
    { action: toggleSandbox, enabled: () => sandboxVisible() && !sandboxDisabled() },
    () => {
      const hidden = new Set<string>()
      if (session.variantList(sid()).length === 0) hidden.add("variant")
      if (!sandboxVisible()) hidden.add("sandbox")
      if (isInternalOfflineBuild()) hidden.add("chipmateclaw")
      return hidden
    },
    { action: manualCompaction.request, enabled: manualCompaction.available },
  )
  const introduction = useCommandIntroduction({
    text,
    context: () => `${draftKey()}:${JSON.stringify(surface.activeKey())}`,
    enabled: () => !collapsed() && surface.canMutate(),
    commands: slash.commands,
    textarea: () => textareaRef,
    vscode,
  })
  const commandSelected = (command: SlashCommandEntry) => {
    adjustHeight()
    introduction.selected(command)
  }
  const reviewBoundaryVisible = () => isEmbeddedReviewPrompt(text()) && !slash.show()
  createEffect(
    on(reviewBoundaryVisible, (visible, previous) => {
      if (visible && previous === false) setReviewBoundaryExpanded(true)
    }),
  )

  // Save/restore input text when switching sessions.
  // Uses `on()` to track only draftKey — avoids re-running on every keystroke.
  createEffect(
    on(draftKey, (key, prev) => {
      const next = handoff
      handoff = undefined
      if (next && prev !== undefined && prev !== key) {
        saveDraft(prev, next.text, next.comments, next.images, next.scroll, next.selections)
        movePromptDraft(
          {
            text: drafts,
            comments: reviewDrafts,
            images: imageDrafts,
            scrolls: scrollDrafts,
            selections: selectionDrafts,
          },
          prev,
          key,
        )
      } else if (prev !== undefined && prev !== key) {
        saveDraft(prev, untrack(text), untrack(reviewComments), untrack(imageAttach.images))
      }
      if (next && (prev === undefined || prev === key)) {
        saveDraft(key, next.text, next.comments, next.images, next.scroll, next.selections)
      }
      if (prev !== undefined && prev !== key) savePastChats(prev, untrack(pastChats))
      if (next) savePastChats(key, next.pastChats)
      const draft = next?.text ?? drafts.get(key) ?? ""
      mention.seedSessions(pastChatDrafts.get(key) ?? [], draft, true)
      const selected = next?.selections ?? selectionDrafts.get(key) ?? []
      const pending = next?.comments ?? reviewDrafts.get(key) ?? []
      const images = next?.images ?? imageDrafts.get(key) ?? []
      const scroll = next?.scroll ?? scrollDrafts.get(key) ?? 0
      setText(draft)
      setSelections(selected)
      setReviewComments(pending)
      imageAttach.replace(images)
      setEnhancing(false)
      preEnhanceText = null
      cursor = undefined
      history.reset()
      if (textareaRef) {
        textareaRef.value = draft
        // Reset height then adjust
        textareaRef.style.height = "auto"
        textareaRef.style.height = `${Math.min(Math.max(textareaRef.scrollHeight, prediction.text() ? (highlightRef?.scrollHeight ?? 0) : 0), 200)}px`
        textareaRef.scrollTop = scroll
        if (highlightRef) highlightRef.scrollTop = scroll
      }
      window.dispatchEvent(new CustomEvent("focusPrompt", { detail: { preserveCollapsed: true } }))
    }),
  )

  let hydratedSharedKey: string | undefined
  const sharedContent = new Map<string, string>()
  let pendingSharedClear: { messageID: string; key: string; draftID?: string; revision: number } | undefined
  const [unmanagedPending, setUnmanagedPending] = createSignal(new Map<string, string>())
  const surfaceKey = () => {
    const key = surface.activeKey()
    return key ? `${key.kind}:${key.id}` : undefined
  }
  const retainSharedDraftUntilAccepted = (
    messageID: string | undefined,
    draftID: string | undefined,
    revision: number | undefined,
  ) => {
    const key = surfaceKey()
    if (!messageID || !key || revision === undefined) return
    pendingSharedClear = { messageID, key, draftID, revision }
  }
  const sharedReferences = () => [...mention.mentionedPaths()].map((path) => `@${path}`)
  const sharedDraftContent = () => {
    const scope = sid()
    const selected = session.selected(scope)
    return {
      boxId: boxKey(),
      text: text(),
      reviewComments: reviewComments(),
      images: imageAttach.images(),
      references: sharedReferences(),
      workspaceFolders: draftFolders(),
      pastChats: pastChats(),
      selections: selections(),
      inputScrollTop: textareaRef?.scrollTop ?? scrollDrafts.get(draftKey()) ?? 0,
      selection: selected
        ? {
            providerID: selected.providerID,
            modelID: selected.modelID,
            agent: session.selectedAgent(sid()),
            variant: session.currentVariant(sid()),
            override: scope ? session.hasSessionModelOverride(scope) : false,
          }
        : undefined,
    }
  }
  const commitSharedDraft = async (
    ownerKey: string | undefined,
    content: ReturnType<typeof sharedDraftContent>,
    operationId: string,
    stillCurrent: () => boolean,
    confirmPrepared: (submissionId?: string) => Promise<boolean>,
    submissionId?: string,
  ) => {
    if (!ownerKey) {
      vscode.trace({ stage: "draft-skipped", operationId, sessionID: sid() })
      return { ok: true as const, revision: surface.draft()?.revision }
    }
    if (surfaceKey() !== ownerKey) {
      showToast({ variant: "error", title: language.t("common.requestFailed"), description: "会话已切换，请重试" })
      return { ok: false as const }
    }
    try {
      const committed = await surface.commitDraft(content, operationId, sharedDraftContent(), submissionId)
      if (surfaceKey() !== ownerKey || `${committed.key.kind}:${committed.key.id}` !== ownerKey) {
        throw new Error("会话已切换，请重试")
      }
      if (!stillCurrent() && !await confirmPrepared(submissionId)) return { ok: false as const }
      return { ok: true as const, revision: committed.revision }
    } catch (error) {
      if (submissionId && surfaceKey() === ownerKey) surface.resolveSubmission(submissionId, "abandon")
      if (stillCurrent()) showToast({
        variant: "error",
        title: language.t("common.requestFailed"),
        description: error instanceof Error ? error.message : "草稿提交失败，请重试",
      })
      return { ok: false as const }
    }
  }
  const publishSharedDraft = () => {
    const key = surfaceKey()
    if (!key || hydratedSharedKey !== `${key}:${draftKey()}` || !surface.draft()) return
    const content = sharedDraftContent()
    surface.stageDraft(content)
    if (!surface.canMutate()) return
    const serialized = JSON.stringify(content)
    if (pendingSharedClear?.key === key) {
      const empty =
        !content.text &&
        content.reviewComments.length === 0 &&
        content.images.length === 0 &&
        !content.selections?.length
      if (empty) return
      pendingSharedClear = undefined
    }
    if (serialized === sharedContent.get(key)) return
    sharedContent.set(key, serialized)
    surface.updateDraft(content)
  }

  createEffect(
    on(
      () => [surface.draft(), draftKey()] as const,
      ([shared]) => {
        if (!shared || shared.key.id !== sid()) return
        const identity = `${shared.key.kind}:${shared.key.id}:${draftKey()}`
        const restoring = hydratedSharedKey !== identity
        hydratedSharedKey = identity
        const content = shared.content
        if (
          pendingSharedClear?.key === `${shared.key.kind}:${shared.key.id}` &&
          shared.revision > pendingSharedClear.revision &&
          !content.text &&
          content.reviewComments.length === 0 &&
          content.images.length === 0 &&
          !content.selections?.length
        ) {
          pendingSharedClear = undefined
        }
        if (
          shared.revision === 0 &&
          !content.text &&
          content.reviewComments.length === 0 &&
          content.images.length === 0 &&
          (text() || reviewComments().length > 0 || imageAttach.images().length > 0 || selections().length > 0)
        ) {
          publishSharedDraft()
          return
        }
        const key = `${shared.key.kind}:${shared.key.id}`
        const serialized = JSON.stringify(content)
        if (!restoring && serialized === sharedContent.get(key)) return
        sharedContent.set(key, serialized)
        setWorkspaceFolders((previous) => ({ ...previous, [draftKey()]: content.workspaceFolders }))
        const scope = sid()
        if (scope && content.selection && shared.key.kind === "draft") {
          session.setSessionAgent(scope, content.selection.agent ?? session.selectedAgent(scope))
          if (content.selection.override) {
            session.setSessionModel(scope, content.selection.providerID, content.selection.modelID)
          }
          if (content.selection.variant) {
            session.setSessionVariant(
              scope,
              content.selection.providerID,
              content.selection.modelID,
              content.selection.variant,
              content.selection.agent,
            )
          }
        }
        savePromptDraft(
          draftKey(),
          content.text,
          content.reviewComments,
          content.images as ImageAttachment[],
          content.inputScrollTop,
          content.selections ?? [],
        )
        setText(content.text)
        setSelections(content.selections ?? [])
        setReviewComments(content.reviewComments)
        imageAttach.replace(content.images as ImageAttachment[])
        mention.seedFromParts(
          content.references.filter((value) => value.startsWith("@")).map((value) => value.slice(1)),
          content.text,
        )
        savePastChats(draftKey(), content.pastChats ?? [])
        mention.seedSessions(content.pastChats ?? [], content.text, true)
        if (!textareaRef) return
        textareaRef.value = content.text
        textareaRef.scrollTop = content.inputScrollTop
        adjustHeight()
        if (highlightRef) highlightRef.scrollTop = content.inputScrollTop
      },
    ),
  )

  createEffect(() => {
    text()
    reviewComments()
    selections()
    imageAttach.images()
    session.selected(sid())
    session.selectedAgent(sid())
    session.currentVariant(sid())
    publishSharedDraft()
  })
  const clearSandboxRequest = (sessionID: string | undefined, requestID: string) => {
    setSandboxRequests((current) => {
      const key = sessionID ?? ""
      if (current[key] !== requestID) return current
      const next = { ...current }
      delete next[key]
      return next
    })
  }
  const retrySandbox = (sessionID: string) => {
    if (sandboxAttempts >= 2) return
    sandboxAttempts++
    if (sandboxRetry) clearTimeout(sandboxRetry)
    sandboxRetry = setTimeout(() => {
      sandboxRetry = undefined
      if (sandboxID() === sessionID) requestSandbox()
    }, 1000)
  }
  let enhanceCounter = 0
  let preEnhanceText: string | null = null
  let handoff: ReturnType<typeof readDraft> | undefined

  createEffect(() => {
    const sessionID = sandboxID()
    const connected = server.connectionState() === "connected"
    if (sandboxRetry) clearTimeout(sandboxRetry)
    sandboxRetry = undefined
    sandboxAttempts = 0
    if (!connected) {
      setSandboxRequests({})
      setSandboxes({})
      setSandboxDefault(undefined)
      return
    }
    if (!sessionID) {
      if (sandboxRequest(undefined)) return
      requestSandbox()
      return
    }
    requestSandbox()
  })

  const ghost = useGhostText(vscode, text, () => server.isConnected())
  const prediction = usePromptPrediction({
    enabled: () => props.predictionEnabled === true && settings()["chat.promptPredictionEnabled"] !== false,
    connected: () => server.isConnected(),
    empty: () => !hasInput() && !slash.show() && !mention.showMention(),
    postMessage: (message) => vscode.postMessage(message),
    onMessage: (listener) => vscode.onMessage(listener),
    target: () => {
      const id = session.currentSessionID()
      const model = session.selected(sid())
      if (
        !id ||
        !model ||
        session.status() !== "idle" ||
        session.submitting() ||
        session.loading() ||
        session.queue()?.queued.length
      )
        return
      const messages = session.visibleMessages()
      const last = messages.at(-1)
      if (
        !last ||
        last.role !== "assistant" ||
        last.error ||
        last.summary ||
        !last.time?.completed ||
        last.finish === "tool-calls"
      )
        return
      const source = session.completedSource?.()
      if (source !== last.id) return
      return { sessionID: id, sourceMessageID: last.id, model }
    },
  })

  createEffect(() => {
    prediction.text()
    const frame = requestAnimationFrame(() => adjustHeight())
    onCleanup(() => cancelAnimationFrame(frame))
  })
  const speech = useSpeechToText(vscode, server, language)

  const replaceReviewComments = (next: ReviewComment[]) => {
    setReviewComments(next)
    if (next.length === 0) {
      reviewDrafts.delete(draftKey())
      selectionDrafts.delete(draftKey())
      return
    }
    reviewDrafts.set(draftKey(), next)
  }

  const clearReviewComments = () => replaceReviewComments([])
  const replaceSelections = (next: TextSelection[]) => {
    setSelections(next)
    if (next.length) selectionDrafts.set(draftKey(), next)
    else selectionDrafts.delete(draftKey())
  }
  createEffect(
    on(
      () => props.selectionRequest,
      (selection) => {
        if (!selection) return
        props.onSelectionHandled?.()
        if (selection.sessionID !== session.currentSessionID() || !surface.canMutate()) return
        const next = [...selections(), selection]
        const size = selectionMessage(text(), next).length
        let used = 0
        for (const [key, value] of selectionDrafts) if (key !== draftKey()) used += selectionPrefix(value).length
        for (const [key, value] of drafts) if (key !== draftKey()) used += value.length
        if (size > PROMPT_TEXT_LIMIT || size + used > PROMPT_DRAFT_LIMIT) {
          showToast({ title: language.t("chat.selection.tooLarge") })
          return
        }
        replaceSelections(next)
        setCollapsed(false)
        queueMicrotask(focusInput)
      },
    ),
  )

  const removeReviewComment = (id: string) => {
    replaceReviewComments(reviewComments().filter((item) => item.id !== id))
  }

  // Seed prompt history from the current session's user messages (e.g., when a
  // session is loaded that has existing conversation). Tracks userMessages()
  // reactively so newly loaded sessions automatically contribute to history.
  // Strip review-comment markdown prefix so only the user's draft is stored.
  const REVIEW_PREFIX = /^## Review Comments\n[\s\S]*?\n\n/
  createEffect(() => {
    const msgs = session.userMessages()
    if (msgs.length === 0) return
    const texts = msgs.map((m) => {
      const parts = session.getParts(m.id)
      return parts
        .filter((part): part is TextPart => part.type === "text")
        .map((part) => selectedMessage(part.metadata, part.text).body.replace(REVIEW_PREFIX, ""))
        .join("")
    })
    history.seed(texts)
  })

  // Focus textarea when any part of the app requests it
  const onFocusPrompt = (event: Event) => {
    const detail = event instanceof CustomEvent ? event.detail : undefined
    if (collapsed() && detail?.preserveCollapsed) return
    const wasCollapsed = collapsed()
    if (wasCollapsed) setCollapsed(false)
    if (wasCollapsed) queueMicrotask(restoreInput)
    else focusInput()
    if (!detail?.restore) return
    const restore = () => {
      if (document.activeElement !== textareaRef) return
      window.focus()
      focusInput()
    }
    queueMicrotask(restore)
    requestAnimationFrame(() => {
      restore()
      requestAnimationFrame(restore)
      setTimeout(restore, 0)
      setTimeout(restore, 50)
    })
  }
  window.addEventListener("focusPrompt", onFocusPrompt)
  onCleanup(() => window.removeEventListener("focusPrompt", onFocusPrompt))

  const onPrefillPrompt = (event: Event) => {
    if (!(event instanceof CustomEvent) || typeof event.detail?.text !== "string") return
    const value = event.detail.text
    setText(value)
    mention.seedFromText(value)
    if (!textareaRef) return
    textareaRef.value = value
    textareaRef.setSelectionRange(value.length, value.length)
    adjustHeight()
    syncHighlightScroll()
    textareaRef.focus()
  }
  window.addEventListener("prefillPrompt", onPrefillPrompt)
  onCleanup(() => window.removeEventListener("prefillPrompt", onPrefillPrompt))

  // Start a new task, carrying over the current prompt text (without auto-sending it)
  let newTaskQueue = Promise.resolve()
  const createNewTask = async () => {
    const before = draftKey()
    handoff = readDraft()
    if (tabs) {
      if (!(await tabs.add())) handoff = undefined
      return
    }
    session.clearCurrentSession()
    if (draftKey() === before) handoff = undefined
  }
  const onNewTaskRequest = () => {
    newTaskQueue = newTaskQueue.then(createNewTask, createNewTask)
  }
  window.addEventListener("newTaskRequest", onNewTaskRequest)
  onCleanup(() => window.removeEventListener("newTaskRequest", onNewTaskRequest))

  const captured = new Map<string, ReturnType<typeof readDraft>>()
  const onAgentManagerCaptureDraft = (event: Event) => {
    if (!(event instanceof CustomEvent) || typeof event.detail?.id !== "string") return
    captured.set(event.detail.id, readDraft())
  }
  window.addEventListener("agentManagerCaptureDraft", onAgentManagerCaptureDraft)
  onCleanup(() => window.removeEventListener("agentManagerCaptureDraft", onAgentManagerCaptureDraft))

  const onAgentManagerApplyDraft = (event: Event) => {
    if (!(event instanceof CustomEvent)) return
    const id = event.detail?.id
    const sid = event.detail?.sessionId
    const box = event.detail?.boxId
    if (typeof id !== "string" || typeof sid !== "string" || typeof box !== "string") return
    const draft = captured.get(id)
    captured.delete(id)
    if (!draft) return
    const key = scopeDraftKey(box, sessionDraftKey(sid))
    saveDraft(key, draft.text, draft.comments, draft.images, draft.scroll, draft.selections)
    savePastChats(key, draft.pastChats)
  }
  window.addEventListener("agentManagerApplyDraft", onAgentManagerApplyDraft)
  onCleanup(() => window.removeEventListener("agentManagerApplyDraft", onAgentManagerApplyDraft))

  const onAgentManagerDiscardDraft = (event: Event) => {
    if (!(event instanceof CustomEvent) || typeof event.detail?.id !== "string") return
    captured.delete(event.detail.id)
  }
  window.addEventListener("agentManagerDiscardDraft", onAgentManagerDiscardDraft)
  onCleanup(() => window.removeEventListener("agentManagerDiscardDraft", onAgentManagerDiscardDraft))

  const onExport = () => {
    const id = session.currentSessionID()
    if (id) session.exportSessionTranscript(id)
  }
  window.addEventListener("exportSessionTranscript", onExport)
  onCleanup(() => window.removeEventListener("exportSessionTranscript", onExport))

  const isBusy = () =>
    isPromptBusy(session.status(), !!props.suggesting?.(), !!props.questioning?.(), !!surface.pendingSubmission() || session.submitting(props.pendingSessionID))
  const stopPrompt = () => session.abort(props.pendingSessionID, surface.pendingSubmission())
  const showIndexing = () =>
    indexingButtonVisible(
      features().indexing,
      Boolean(settings()["indexing.showButtonWhenDisabled"] ?? true),
      config(),
      globalConfig(),
    )
  const sendDisabledReason = () => {
    if (!enterprise().authenticated || enterprise().phase === "recovering") return "登录状态正在恢复"
    if (surface.recoveringSubmission()) return "原提交正在恢复"
    if (!server.isConnected()) return "后端连接尚未恢复"
  }
  const isDisabled = () => !!sendDisabledReason()
  const editBlocked = () => surface.recoveringSubmission() ||
    (!enterprise().authenticated && !enterprise().accountScope) ||
    (enterprise().phase === "recovering" && !surface.canMutate())
  const sideWritable = () => !editBlocked() && surface.canMutate() ? sid() : undefined
  const hasModel = () => !!session.selected(sid())
  const canUseSpeech = () => canUseSpeechToText(config(), provider.authStates())
  const speechModel = () => selectedSpeechToTextModel(config())
  const hasInput = () =>
    text().trim().length > 0 ||
    imageAttach.images().length > 0 ||
    reviewComments().length > 0 ||
    selections().length > 0
  const [submissions, setSubmissions] = createSignal(new Map<string, { duplicates: number }>())
  createEffect(() => {
    if (!surface.canMutate()) return
    const frame = requestAnimationFrame(() => {
      if (textareaRef?.isConnected && !textareaRef.disabled && !textareaRef.readOnly) surface.traceInput("input-ready")
    })
    onCleanup(() => cancelAnimationFrame(frame))
  })
  const submitting = () => submissions().has(draftKey())
  const canSend = () =>
    !submitting() &&
    !isDisabled() &&
    hasModel() &&
    !terminal.pending() &&
    !git.pending() &&
    !imageAttach.reading() &&
    !props.blocked?.() &&
    (speech.state() === "recording" || (hasInput() && !speech.active()))
  const sendLabel = () => {
    if (submitting()) return "正在提交"
    const reason = props.blockedReason?.()
    if (reason) return reason
    if (props.blocked?.()) return language.t("prompt.action.send.blocked")
    if (imageAttach.reading()) return "正在读取图片"
    if (!hasModel()) return language.t("prompt.action.send.selectModel")
    if (speech.state() === "recording") return language.t("prompt.action.send.recording")
    return language.t("prompt.action.send")
  }
  const showStop = () => !submitting() && isBusy() && !hasInput() && speech.state() !== "recording"
  const isAtEnd = () =>
    textareaRef ? atEnd(textareaRef.selectionStart, textareaRef.selectionEnd, textareaRef.value.length) : false
  const highlightMentions = () => {
    const paths = new Set(mention.mentionedPaths())
    for (const token of mention.mentionedSessions().keys()) paths.add(token)
    if (hasTerminalMention(text())) paths.add("terminal")
    if (hasGit() && hasGitChangesMention(text())) paths.add("git-changes")
    return paths
  }
  const placeholder = () => {
    switch (server.connectionState()) {
      case "connecting":
        return language.t("prompt.placeholder.connecting")
      case "error":
        return language.t("prompt.placeholder.error")
      default:
        return language.t(props.sideChat ? "chat.side.placeholder" : "prompt.placeholder.default")
    }
  }

  const unsubAutoApprove = vscode.onMessage((message) => {
    if (message.type === "autoApproveState") {
      setAutoApprove(message.active)
    }
  })

  const restoreFailed = (failed: SendMessageFailedMessage) => {
    const restored = selectedMessage(
      { chipmate: { review: failed.review, selections: failed.selections } },
      failed.text,
    )
    const draft = restored.body
    if (draft === undefined) return
    if (
      (failed.draftID && isPendingDraftDiscarded(failed.draftID)) ||
      (failed.sessionID && isSessionDraftDiscarded(failed.sessionID))
    ) {
      if (failed.draftID) clearPendingDraftDiscarded(failed.draftID)
      if (failed.sessionID) clearSessionDraftDiscarded(failed.sessionID)
      return
    }
    if (failed.sessionID && !session.sessions().some((item) => item.id === failed.sessionID)) return
    const target = failed.sessionID
      ? scopeDraftKey(boxKey(), sessionDraftKey(failed.sessionID))
      : failed.draftID
        ? scopeDraftKey(boxKey(), pendingDraftKey(failed.draftID))
        : !session.currentSessionID() && !session.draftSessionID() && !session.userClearedSession()
          ? scopeDraftKey(boxKey(), "new")
          : undefined
    if (!target) return
    const comments = failed.review?.comments ?? []
    const images = (failed.files ?? [])
      .filter((file) => file.mime.startsWith("image/") && file.url.startsWith("data:"))
      .map((file) => ({
        id: crypto.randomUUID(),
        filename: file.filename ?? "image",
        mime: file.mime,
        dataUrl: file.url,
      }))
    const referenced = (failed.files ?? []).flatMap((file) => {
      const token = file.source?.text.value.replace(/^@/, "")
      return file.url.startsWith("session:") && token
        ? [{ id: file.url.slice("session:".length), title: token, token, updated: 0 }]
        : []
    })
    if (target !== draftKey()) {
      if (
        drafts.get(target) ||
        reviewDrafts.get(target)?.length ||
        imageDrafts.get(target)?.length ||
        selectionDrafts.get(target)?.length
      )
        return
      saveDraft(target, draft, comments, images, scrollDrafts.get(target) ?? 0, restored.selections)
      savePastChats(target, referenced)
      return
    }
    // Do not overwrite a new draft the user started while the send was in flight.
    if (text().trim() || reviewComments().length > 0 || imageAttach.images().length > 0 || selections().length > 0)
      return
    replaceReviewComments(comments)
    replaceSelections(restored.selections)
    if (draft) {
      setText(draft)
      mention.seedFromText(draft)
      mention.seedSessions(referenced, draft, true)
      if (textareaRef) {
        textareaRef.value = draft
        adjustHeight()
        textareaRef.focus()
      }
    }
    if (images.length === 0) return
    imageAttach.replace(images)
    imageDrafts.set(target, images)
  }

  const handleSandboxMessage = (message: ExtensionMessage) => {
    if (message.type === "sandboxDefaultStatus") {
      const matching = message.requestID !== undefined && message.requestID === sandboxRequest(undefined)
      if (sandboxID() && !matching) return false
      if (!server.isConnected()) return true
      if (matching) clearSandboxRequest(undefined, message.requestID!)
      const current = sandboxDefault()
      if (!current || current.revision <= message.revision) {
        setSandboxDefault({
          desired: message.desired,
          enabled: message.enabled,
          available: message.available,
          reason: message.reason,
          revision: message.revision,
        })
      }
      if (matching && !message.available) {
        showToast({
          variant: "error",
          title: language.t("common.requestFailed"),
          description: message.reason,
        })
      }
      return true
    }

    if (message.type === "sandboxStatus") {
      const matching = message.requestID !== undefined && message.requestID === sandboxRequest(message.sessionID)
      if (!server.isConnected()) return true
      const current = sandboxes()
      if (matching) clearSandboxRequest(message.sessionID, message.requestID!)
      const next = applySandboxStates(current, message)
      if (next !== current) setSandboxes(next)
      const state = next[message.sessionID]
      if (message.sessionID === sandboxID()) {
        sandboxAttempts = 0
        if (sandboxRetry) clearTimeout(sandboxRetry)
        sandboxRetry = undefined
      }
      if (matching && !state.available) {
        showToast({
          variant: "error",
          title: language.t("common.requestFailed"),
          description: state.reason,
        })
      }
      return true
    }

    if (message.type === "sandboxStatusError") {
      const matching = message.requestID !== undefined && message.requestID === sandboxRequest(message.sessionID)
      if (!server.isConnected()) return true
      const current = sandboxes()
      const state = current[message.sessionID]
      if (matching) clearSandboxRequest(message.sessionID, message.requestID!)
      if ((state?.revision ?? -1) > message.revision) return true
      if (!message.requestID) {
        const same = state?.directory === message.directory
        setSandboxes(
          applySandboxStates(current, {
            sessionID: message.sessionID,
            directory: message.directory,
            enabled: same ? state.enabled : false,
            available: false,
            reason: message.message,
            version: same ? state.version : 0,
            revision: message.revision,
          }),
        )
        if (message.sessionID === sandboxID()) retrySandbox(message.sessionID)
      }
      if (matching) {
        showToast({
          variant: "error",
          title: language.t("common.requestFailed"),
          description: message.message,
        })
      }
      return true
    }

    if (message.type !== "configUpdated") return false
    requestSandbox()
    return true
  }

  const appendPrompt = (value: string) => {
    const current = text()
    const separator = current && !current.endsWith("\n") ? "\n\n" : ""
    const next = current + separator + value
    setText(next)
    if (!textareaRef) return
    textareaRef.value = next
    adjustHeight()
    textareaRef.focus()
    textareaRef.scrollTop = textareaRef.scrollHeight
    syncHighlightScroll()
  }

  const prepareMermaid = (event: Event) => {
    if (!(event instanceof CustomEvent)) return
    const detail = (event as MermaidRepairEvent).detail
    if (!detail?.source?.trim() || !detail.error?.trim()) return
    if (!detail.sessionID || detail.sessionID !== sid()) return
    event.preventDefault()
    appendPrompt(i18n.t("ui.mermaid.repairPrompt", { source: detail.source, error: detail.error }))
  }
  window.addEventListener("chipmate:prepare-mermaid-repair", prepareMermaid)
  onCleanup(() => window.removeEventListener("chipmate:prepare-mermaid-repair", prepareMermaid))
  const preparePlantUml = (event: Event) => {
    if (!(event instanceof CustomEvent)) return
    const detail = (event as PlantUmlRepairEvent).detail
    if (!detail?.source?.trim() || !detail.error?.trim()) return
    if (!detail.sessionID || detail.sessionID !== sid()) return
    event.preventDefault()
    appendPrompt(
      i18n
        .t("ui.mermaid.repairPrompt", { source: detail.source, error: detail.error })
        .replaceAll("Mermaid", "PlantUML")
        .replace("```mermaid", "```plantuml"),
    )
  }
  window.addEventListener("chipmate:prepare-plantuml-repair", preparePlantUml)
  onCleanup(() => window.removeEventListener("chipmate:prepare-plantuml-repair", preparePlantUml))

  const handleSubmissionResult = (message: ExtensionMessage) => {
    if (message.type === "sessionSurface.submissionResolved" &&
      (message.result === "legacy-stop" || message.result === "stop-unavailable")) return
    if (message.type === "sendMessagePending" && message.sessionID && !surface.id()) {
      setUnmanagedPending((previous) => new Map(previous).set(message.sessionID!, message.messageID))
    }
    if (message.type === "sendMessageFailed" || message.type === "sendMessageAccepted" || message.type === "sessionSurface.submissionResolved") {
      if (pendingSharedClear?.messageID === message.messageID) pendingSharedClear = undefined
      const id = message.type === "sessionSurface.submissionResolved" ? message.key.id : message.sessionID
      if (id && unmanagedPending().get(id) === message.messageID) {
        setUnmanagedPending((previous) => {
          const next = new Map(previous)
          next.delete(id)
          return next
        })
      }
    }
    if (message.type === "sendMessageFailed") restoreFailed(message)
  }

  const handleSideChat = createSideChatPrompt(sid, text, () => {
    setText("")
    drafts.delete(draftKey())
    slash.close()
    adjustHeight()
  })
  const receiveReview = (message: import("../../types/messages/extension-messages").AppendReviewCommentsMessage) => {
    if (message.sessionId && ((surface.activeKey()?.id ?? sid()) !== message.sessionId || !surface.canMutate())) return
    if (message.expires && Date.now() >= message.expires) return
    const empty = !text().trim() && reviewComments().length === 0 && imageAttach.images().length === 0
    const merged = mergeReviewComments(reviewComments(), message.comments)
    replaceReviewComments(merged)
    if (message.requestId) vscode.postMessage({ type: "reviewCommentsAccepted", requestId: message.requestId })
    if (message.autoSend && empty && !isDisabled() && hasModel() && !props.blocked?.()) {
      void handleSend()
    } else {
      textareaRef?.focus()
    }
  }
  const unsubscribe = vscode.onMessage((message) => {
    if (handleSandboxMessage(message)) return
    handleSubmissionResult(message)

    if (message.type === "setChatBoxMessage") {
      const value = message.text
      replaceSelections(parseSelections(message.selections) ?? [])
      setText(value)
      // Prefer the exact attachment paths when available (e.g. reverting to a
      // message with @mentions) — seedFromText re-derives candidate mentions
      // from raw text via regex, which truncates at the first space in a
      // filename and cannot be relied on to reconstruct spaced paths correctly.
      if (message.paths?.length) mention.seedFromParts(message.paths, value)
      else mention.seedFromText(value)
      if (message.sessions?.length) mention.seedSessions(message.sessions, message.text)
      if (textareaRef) {
        textareaRef.value = value
        restoreSideChatCursor(textareaRef, message)
        adjustHeight()
      }
    }

    if (message.type === "appendChatBoxMessage") {
      const folder = message.workspaceFolder
      if (folder && surface.activeKey()?.kind === "draft" && surface.canMutate()) {
        const key = draftKey()
        setWorkspaceFolders((previous) => ({ ...previous, [key]: [...new Set([...(previous[key] ?? []), folder])] }))
      }
      appendPrompt(message.text)
    }

    if (message.type === "appendReviewComments") receiveReview(message)

    if (message.type === "triggerTask") {
      if (isDisabled()) return
      const sel = session.selected(sid())
      if (!sel) {
        showToast({ variant: "default", title: language.t("prompt.action.send.selectModel") })
        return
      }
      session.sendMessage(message.text, sel.providerID, sel.modelID, undefined, undefined, ctx())
    }


    if (message.type === "sessionCreated") {
      if (pendingSharedClear?.draftID && pendingSharedClear.draftID === message.draftID) {
        pendingSharedClear.key = `session:${message.session.id}`
      }
      const raw = createdDraftKey(message.draftID, sandboxRequest(undefined) !== undefined)
      if (raw) {
        const source = scopeDraftKey(boxKey(), raw)
        const target = scopeDraftKey(boxKey(), sessionDraftKey(message.session.id))
        if (source === draftKey()) saveDraft(source, text(), reviewComments(), imageAttach.images())
        movePromptDraft(
          {
            text: drafts,
            comments: reviewDrafts,
            images: imageDrafts,
            scrolls: scrollDrafts,
            selections: selectionDrafts,
          },
          source,
          target,
        )
      }
      if (
        message.draftID &&
        !session.currentSessionID() &&
        (props.pendingSessionID ?? session.draftSessionID()) === message.draftID
      ) {
        session.setDraftSessionID(message.session.id)
      }
    }

    if (message.type === "action" && message.action === "focusInput") {
      textareaRef?.focus()
    }

    if (message.type === "enhancePromptResult") {
      const result = message as import("../../types/messages").EnhancePromptResultMessage
      if (result.requestId === `enhance-${draftKey()}-${enhanceCounter}`) {
        setText(result.text)
        mention.seedFromText(result.text)
        setEnhancing(false)
        if (textareaRef) {
          textareaRef.value = result.text
          adjustHeight()
          textareaRef.focus()
        }
      }
    }

    if (message.type === "enhancePromptError") {
      const result = message as import("../../types/messages").EnhancePromptErrorMessage
      if (result.requestId === `enhance-${draftKey()}-${enhanceCounter}`) {
        setEnhancing(false)
      }
    }

    if (message.type === "filePickerResult") {
      mention.insertFilePickerResult(message.path, message.requestId)
    }
  })
  vscode.postMessage({ type: "requestAutoApproveState" })

  onCleanup(() => {
    // Persist current draft before unmounting
    saveDraft(draftKey(), text(), reviewComments(), imageAttach.images())
    savePastChats(draftKey(), pastChats())
    if (sandboxRetry) clearTimeout(sandboxRetry)
    unsubAutoApprove()
    unsubscribe()
  })

  const acceptSuggestion = () => {
    const result = ghost.accept()
    if (!result) return

    const val = text() + result.text
    setText(val)

    if (textareaRef) {
      textareaRef.value = val
      adjustHeight()
      syncHighlightScroll()
    }
  }

  const syncGhost = () => ghost.sync(textareaRef)

  const scrollToActiveItem = () => {
    if (!dropdownRef) return
    const items = dropdownRef.querySelectorAll(".file-mention-item")
    const active = items[mention.mentionIndex()] as HTMLElement | undefined
    if (active) active.scrollIntoView({ block: "nearest" })
  }

  const scrollToActiveSlashItem = () => {
    if (!slashDropdownRef) return
    const items = slashDropdownRef.querySelectorAll(".slash-command-item")
    const active = items[slash.index()] as HTMLElement | undefined
    if (active) active.scrollIntoView({ block: "nearest" })
  }

  const syncHighlightScroll = () => {
    if (!textareaRef) return
    scrollDrafts.set(draftKey(), textareaRef.scrollTop)
    if (highlightRef) highlightRef.scrollTop = textareaRef.scrollTop
  }

  const adjustHeight = () => {
    if (!textareaRef) return
    textareaRef.style.height = "auto"
    textareaRef.style.height = `${Math.min(Math.max(textareaRef.scrollHeight, prediction.text() ? (highlightRef?.scrollHeight ?? 0) : 0), 200)}px`
  }

  const renderSlashItem = (cmd: SlashCommandEntry, index: Accessor<number>) => (
    <div
      class="slash-command-item"
      classList={{ "slash-command-item--active": index() === slash.index() }}
      onMouseDown={(e) => {
        e.preventDefault()
        if (textareaRef) slash.select(cmd, textareaRef, setText, commandSelected)
      }}
      onMouseEnter={() => slash.setIndex(index())}
    >
      <span class="slash-command-name">/{cmd.name}</span>
      <Show when={cmd.description}>
        <span class="slash-command-desc">{cmd.description}</span>
      </Show>
    </div>
  )

  const availableText = () => {
    let used = 0
    for (const [key, value] of drafts) if (key !== draftKey()) used += value.length
    for (const [key, value] of selectionDrafts) if (key !== draftKey()) used += selectionPrefix(value).length
    const reserved = selections().length ? selectionPrefix(selections()).length + 2 : 0
    return Math.max(0, Math.min(PROMPT_TEXT_LIMIT - reserved, PROMPT_DRAFT_LIMIT - used - reserved))
  }
  const handlePaste = (e: ClipboardEvent) => {
    if (editBlocked()) { e.preventDefault(); return }
    const inserted = e.clipboardData?.getData("text/plain")
    if (
      inserted &&
      textareaRef &&
      !promptEditFits(
        textareaRef.value.length,
        inserted.length,
        textareaRef.selectionStart,
        textareaRef.selectionEnd,
        availableText(),
      )
    ) {
      e.preventDefault()
      rejectLargeInput()
      return
    }
    imageAttach.handlePaste(e)
    // After pasting text, the textarea content changes but the layout may not
    // have reflowed yet, causing the caret position to be visually out of sync.
    // Defer height recalculation to after the browser completes the reflow.
    requestAnimationFrame(() => {
      adjustHeight()
      syncHighlightScroll()
    })
  }

  const handleInput = (e: InputEvent) => {
    const target = e.target as HTMLTextAreaElement
    const val = target.value
    if (!promptEditFits(text().length, val.length, 0, text().length, availableText())) {
      target.value = text()
      rejectLargeInput()
      return
    }
    setText(val)
    preEnhanceText = null
    adjustHeight()
    syncHighlightScroll()
    history.reset()

    slash.onInput(val, target.selectionStart ?? val.length)
    mention.onInput(val, target.selectionStart ?? val.length)
    ghost.setMentionOpen(slash.show() || mention.showMention())
    ghost.scheduleRequest(val, textareaRef)
  }

  const rejectLargeInput = () =>
    showToast({
      variant: "error",
      title: "输入文本过长",
      description:
        "单条输入最多 256K 字符，页面内文本草稿合计最多 8M 字符。请拆分输入、引用文件或先发送已有草稿。原草稿与剪贴板内容已保留。",
    })

  const handleBeforeInput = (e: InputEvent) => {
    if (
      !e.data ||
      !textareaRef ||
      promptEditFits(
        textareaRef.value.length,
        e.data.length,
        textareaRef.selectionStart,
        textareaRef.selectionEnd,
        availableText(),
      )
    )
      return
    e.preventDefault()
    rejectLargeInput()
  }

  const handlePredictionKey = (e: KeyboardEvent) => {
    if (!e.isComposing && e.keyCode !== 229 && prediction.text()) {
      if (e.key === "Tab" && !e.shiftKey && !e.altKey && !e.ctrlKey && !e.metaKey) {
        e.preventDefault()
        const value = prediction.accept()
        if (value !== undefined) {
          preEnhanceText = text()
          setText(value)
          if (textareaRef) {
            textareaRef.value = value
            textareaRef.setSelectionRange(value.length, value.length)
            adjustHeight()
          }
          syncHighlightScroll()
        }
        return true
      }
      if (e.key === "Escape") {
        e.preventDefault()
        e.stopPropagation()
        prediction.dismiss()
        return true
      }
    }

    return false
  }

  const handleListNewline = (e: KeyboardEvent) => {
    const input = textareaRef
    if (e.defaultPrevented || e.ctrlKey || e.metaKey || e.altKey || !input) return
    const cursor = input.selectionStart
    if (cursor !== input.selectionEnd) return
    const edit = orderedListEdit(input.value, cursor)
    if (!edit) return
    if (!promptEditFits(input.value.length, edit.text.length, edit.start, edit.end, availableText())) {
      e.preventDefault()
      rejectLargeInput()
      return
    }

    // 由浏览器完成编辑，保留原生撤销并经 input 事件同步草稿。
    if (edit.start !== edit.end) input.setSelectionRange(edit.start, edit.end)
    if (document.execCommand("insertText", false, edit.text)) e.preventDefault()
    else if (edit.start !== edit.end) input.setSelectionRange(cursor, cursor)
  }

  const handleKeyDown = (e: KeyboardEvent) => {
    if (handlePredictionKey(e)) return
    // Undo enhanced prompt with Ctrl+Z / ⌘Z
    if (e.key === "z" && (e.metaKey || e.ctrlKey) && !e.shiftKey && preEnhanceText !== null) {
      e.preventDefault()
      const restored = preEnhanceText
      preEnhanceText = null
      setText(restored)
      if (textareaRef) {
        textareaRef.value = restored
        adjustHeight()
      }
      return
    }

    // Atomic mention removal on backspace
    if (
      mention.handleBackspace(e, textareaRef, setText, () => {
        adjustHeight()
        syncHighlightScroll()
      })
    )
      return

    // Skip cursor over mentions on arrow keys
    if (mention.handleArrowKey(e, textareaRef)) return

    if (slash.onKeyDown(e, textareaRef, setText, commandSelected)) {
      ghost.setMentionOpen(slash.show())
      queueMicrotask(scrollToActiveSlashItem)
      return
    }

    if (mention.onKeyDown(e, textareaRef, setText, adjustHeight)) {
      ghost.setMentionOpen(mention.showMention())
      queueMicrotask(scrollToActiveItem)
      return
    }

    // Prompt history: ArrowUp/ArrowDown at cursor boundaries cycles through sent prompts
    if ((e.key === "ArrowUp" || e.key === "ArrowDown") && !e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey) {
      const start = textareaRef?.selectionStart ?? 0
      const end = textareaRef?.selectionEnd ?? 0
      if (start !== end) return // don't replace active text selection
      const cursor = start
      const direction = e.key === "ArrowUp" ? ("up" as const) : ("down" as const)
      const entry = history.navigate(direction, text(), cursor)
      if (entry !== null) {
        e.preventDefault()
        setText(entry)
        if (textareaRef) {
          textareaRef.value = entry
          adjustHeight()
          const pos = direction === "up" ? 0 : entry.length
          textareaRef.setSelectionRange(pos, pos)
        }
        return
      }
    }

    // Shift+Tab cycles reasoning effort variants (setting: chat.shiftTabCyclesVariant).
    // When disabled or no variants exist, fall through to default focus navigation.
    if (e.key === "Tab" && e.shiftKey && !e.ctrlKey && !e.metaKey && !e.altKey) {
      if (settings()["chat.shiftTabCyclesVariant"] === false) return
      const list = session.variantList(sid())
      if (list.length === 0) return
      const next = cycleVariant(session.currentVariant(sid()), list)
      if (!next) return
      e.preventDefault()
      session.selectVariant(next, sid())
      return
    }

    if (e.key === "Tab" && !e.shiftKey && ghost.text()) {
      if (!isAtEnd()) return
      e.preventDefault()
      acceptSuggestion()
      return
    }
    if (e.key === "ArrowRight" && ghost.text()) {
      if (!isAtEnd()) return
      e.preventDefault()
      acceptSuggestion()
      return
    }
    if (e.key === "Escape" && ghost.text()) {
      e.preventDefault()
      e.stopPropagation()
      ghost.dismiss()
      return
    }
    if (e.key === "Escape" && isBusy()) {
      e.preventDefault()
      e.stopPropagation()
      stopPrompt()
      return
    }
    if (!isEnterKeyCommitNotIme(e)) return
    if (e.shiftKey) return handleListNewline(e)
    e.preventDefault()
    void handleSend("enter", { queue: sendInputQueue(e) })
  }

  const canEnhance = () => !isBusy() && !isDisabled() && !enhancing()

  const handleOpenIndexingSettings = () => {
    vscode.postMessage({ type: "openSettingsTab", tab: "indexing" })
  }

  const handleEnhance = () => {
    if (isDisabled() || enhancing() || isBusy()) return
    const draft = text().trim()
    if (!draft) {
      const description = language.t("prompt.action.enhanceDescription")
      setText(description)
      if (textareaRef) {
        textareaRef.value = description
        adjustHeight()
        textareaRef.focus()
      }
      return
    }
    preEnhanceText = text()
    enhanceCounter++
    setEnhancing(true)
    vscode.postMessage({ type: "enhancePrompt", text: draft, requestId: `enhance-${draftKey()}-${enhanceCounter}` })
  }

  const insertSpeechText = (value: string) => {
    const ref = textareaRef
    const current = text()
    const start = ref?.selectionStart ?? current.length
    const end = ref?.selectionEnd ?? start
    const result = insertSpacedText(current, value, start, end)

    setText(result.text)
    if (!ref) return
    ref.value = result.text
    ref.setSelectionRange(result.pos, result.pos)
    ref.focus()
    adjustHeight()
    syncHighlightScroll()
    ghost.scheduleRequest(result.text, ref)
  }

  const startSpeech = () => {
    speech.start({ model: speechModel(), insert: insertSpeechText })
  }

  const sendInputQueue = (event: Event) => {
    const handled = performance.now()
    const started = inputEventStart(event, handled)
    return started === undefined ? undefined : handled - started
  }

  const transcribeAndSend = (queue?: number) => {
    const started = performance.now()
    const key = draftKey()
    const id = sid()
    const context = ctx()
    const value = text()
    const comments = reviewComments()
    const images = imageAttach.images()
    speech.stop({
      done: () => void handleSend("voice", { queue, transcription: performance.now() - started }),
      ready: () =>
        draftKey() === key &&
        sid() === id &&
        ctx() === context &&
        text() === value &&
        reviewComments() === comments &&
        imageAttach.images() === images,
    })
  }

  const handleSendClick = (event: MouseEvent) => {
    const queue = sendInputQueue(event)
    if (speech.state() !== "recording" || !canSend()) {
      void handleSend("button", { queue })
      return
    }
    transcribeAndSend(queue)
  }

  const runMemory = (memory: NonNullable<ReturnType<typeof parseMemoryCommand>>) => {
    if (memory.kind === "usage") {
      showToast({ variant: "error", title: language.t("chat.memory.command.failed"), description: memory.reason })
      return false
    }
    if (memory.kind === "help") {
      const value = "/memory "
      setText(value)
      if (textareaRef) {
        textareaRef.value = value
        textareaRef.setSelectionRange(value.length, value.length)
        textareaRef.focus()
      }
      slash.onInput(value, value.length)
      adjustHeight()
      return false
    }
    if (isDisabled() || speech.active() || terminal.pending() || git.pending() || props.blocked?.()) return false
    const status = projectMemory.status()
    if (
      memory.kind === "operation" &&
      (memory.operation === "remember" || memory.operation === "correct" || memory.operation === "forget") &&
      status &&
      !status.state.enabled
    ) {
      showToast({ variant: "error", title: language.t("chat.memory.project.disabled") })
      return false
    }
    if (memory.kind === "show") vscode.postMessage({ type: "memoryShow", mode: "show", sessionID: sid() })
    if (memory.kind === "operation") {
      if (memory.operation === "status") {
        vscode.postMessage({ type: "memoryShow", mode: "status", sessionID: sid() })
        return true
      }
      vscode.postMessage({
        type: "memoryOperation",
        operation: memory.operation,
        sessionID: sid(),
        ...(memory.operation === "auto" ? { mode: memory.mode } : {}),
        ...(memory.operation === "purge" ? { confirm: memory.confirm } : {}),
        ...(memory.operation === "remember" || memory.operation === "correct" ? { text: memory.text } : {}),
        ...(memory.operation === "forget" ? { query: memory.query } : {}),
      })
    }
    return true
  }

  const handleSpecialPrompt = (draft: string) => {
    if (handleSideChat(draft)) return true
    const memory = parseMemoryCommand(draft)
    if (!memory) return false
    if (runMemory(memory)) {
      history.append(draft)
      resetPrompt()
    }
    return true
  }

  const resetPrompt = () => {
    setText("")
    const key = draftKey()
    setWorkspaceFolders((previous) => {
      if (!(key in previous)) return previous
      const next = { ...previous }
      delete next[key]
      return next
    })
    clearReviewComments()
    replaceSelections([])
    imageAttach.clear()
    mention.closeMention()
    slash.close()
    drafts.delete(draftKey())
    pastChatDrafts.delete(draftKey())
    mention.seedSessions([], "", true)
    reviewDrafts.delete(draftKey())
    selectionDrafts.delete(draftKey())
    imageDrafts.delete(draftKey())
    scrollDrafts.delete(draftKey())
    if (textareaRef) textareaRef.style.height = "auto"
  }
  const submittedDraftChanged = (key: string, content: ReturnType<typeof sharedDraftContent>) => {
    if (draftKey() === key) return !sameSubmissionDraft(sharedDraftContent(), content)
    return Boolean(
      (drafts.get(key) && drafts.get(key) !== content.text) ||
        (selectionDrafts.get(key) && JSON.stringify(selectionDrafts.get(key)) !== JSON.stringify(content.selections)),
    )
  }

  const [closed, setClosed] = createSignal(false)
  onCleanup(() => setClosed(true))
  const [acceptedMissing, setAcceptedMissing] = createSignal<ReturnType<typeof surface.draft>>()
  const missingAttachments = () => {
    const draft = surface.draft()
    return draft?.missingAttachments && acceptedMissing() !== draft ? draft : undefined
  }

  const handleSend = async (
    trigger: "button" | "enter" | "voice" | "programmatic" = "programmatic",
    input?: { queue?: number; transcription?: number },
  ) => {
    const key = draftKey()
    const existing = submissions().get(key)
    if (existing) {
      existing.duplicates++
      return
    }
    if (imageAttach.reading()) return
    const selectedModel = session.selected(sid())
    if (imageAttach.images().length && selectedModel &&
      provider.providers()[selectedModel.providerID]?.models[selectedModel.modelID]?.capabilities?.input?.image === false) {
      showToast({ variant: "error", title: "当前模型不支持图片", description: "请切换到支持图片的模型，截图已保留在草稿中。" })
      return
    }
    if (missingAttachments()) {
      showToast({ title: language.t("prompt.attachments.needsConfirmation") })
      return
    }
    const attempt = { duplicates: 0 }
    const operationId = crypto.randomUUID()
    const sessionID = sid()
    const owner = surface.state()?.token
    const account = enterprise().accountScope
    const interruption = () => {
      if (closed()) return "输入页面已关闭"
      if (enterprise().accountScope !== account) return "登录状态正在恢复"
      if (draftKey() !== key || sid() !== sessionID) return "当前输入已切换会话"
      const token = surface.state()?.token
      if (token?.generation !== owner?.generation || token?.epoch !== owner?.epoch) return "会话写权已换代"
      if (surface.id() !== undefined && !surface.canMutate()) return "当前页面未持有会话写权"
      return sendDisabledReason()
    }
    let interrupted: ReturnType<typeof interruption>
    const stillCurrent = () => {
      interrupted = interruption()
      return !interrupted
    }
    const confirmPrepared = async (submissionId?: string) => {
      if (!submissionId || interruption() !== "后端连接尚未恢复") return false
      const ready = await waitForPreparedConnection(interruption)
      if (ready && stillCurrent()) return true
      interrupted = interruption()
      if (interrupted === "后端连接尚未恢复") {
        surface.resolveSubmission(submissionId, "abandon")
        showToast({ title: language.t("common.requestFailed"), description: "后端仍未连接，草稿已保留，请在恢复连接后发送。" })
      }
      return false
    }
    setSubmissions((previous) => new Map(previous).set(key, attempt))
    vscode.trace({ stage: "send-click", operationId, sessionID, trigger })
    const started = performance.now()
    if (input?.queue !== undefined)
      vscode.trace({ stage: "send-input-queue", operationId, sessionID, trigger, elapsed: input.queue })
    if (input?.transcription !== undefined)
      vscode.trace({ stage: "send-transcription", operationId, sessionID, elapsed: input.transcription })
    const stop = measureWebviewStall((elapsed) => vscode.trace({ stage: "webview-stall", operationId, elapsed }))
    let outcome: Awaited<ReturnType<typeof submit>>
    try {
      outcome = await submit(operationId, stillCurrent, confirmPrepared, key, started)
    } finally {
      stop()
      if (outcome !== true) vscode.trace({ stage: "send-abandoned", operationId, sessionID, result: typeof outcome === "string" ? outcome : interrupted, elapsed: performance.now() - started })
      if (attempt.duplicates) vscode.trace({ stage: "send-duplicates", operationId, sessionID, count: attempt.duplicates })
      setSubmissions((previous) => {
        const next = new Map(previous)
        next.delete(key)
        return next
      })
    }
  }

  const submit = async (
    operationId: string, stillCurrent: () => boolean,
    confirmPrepared: (submissionId?: string) => Promise<boolean>,
    key: string, started: number,
  ) => {
    if (!stillCurrent()) return
    const draft = text().trim()

    if (handleSpecialPrompt(draft)) return

    // Detect slash command (hoisted for both client and server command checks).
    // Prioritize exact name matches over hint/alias matches so that a server
    // command named e.g. "continue" is not hijacked by a client alias.
    const cmdMatch = draft.match(/^\/(\S+)/)
    const word = cmdMatch?.[1]
    const matched = word
      ? (slash.commands().find((c) => c.name === word) ?? slash.commands().find((c) => c.hints.includes(word)))
      : undefined

    // Client-side slash command — runs locally without a backend round-trip
    if (matched?.action) {
      if (matched.enabled && !matched.enabled()) return
      resetPrompt()
      matched.action()
      return
    }

    const imgs = imageAttach.images()
    const pending = reviewComments()
    const review = pending.length > 0 ? formatReviewCommentsMarkdown(pending) : ""
    const selectedQuotes = selections()
    const selected = selectionMessage(draft, selectedQuotes)
    const message = [review, selected].filter(Boolean).join("\n\n")
    const data = review ? { version: 1 as const, comments: pending } : undefined
    if (selectedQuotes.length && message.length > PROMPT_TEXT_LIMIT) {
      showToast({ title: language.t("chat.selection.tooLarge") })
      return
    }
    if (
      (!message && imgs.length === 0) ||
      isDisabled() ||
      speech.active() ||
      terminal.pending() ||
      git.pending() ||
      props.blocked?.()
    )
      return

    const mentionFiles = mention.parseFileAttachments(draft)
    const imgFiles = imgs.map((img) => ({ mime: img.mime, url: img.dataUrl, filename: img.filename }))
    const origin = session.currentSessionID()
    const pendingId = props.pendingSessionID ?? (!origin ? session.draftSessionID() : undefined)
    const id = origin ?? pendingId
    const sel = session.selected(id)
    if (!sel) {
      showToast({ variant: "default", title: language.t("prompt.action.send.selectModel") })
      return
    }
    beginPending(pendingId)
    const context = ctx()
    const ownerKey = surfaceKey()
    const committedContent = sharedDraftContent()

    const readContextFiles = async () => {
      if (hasTerminalMention(draft)) vscode.trace({ stage: "terminal-context-start", operationId, sessionID: id })
      const terminalStarted = performance.now()
      const terminalFile = await terminal.resolveAttachment(draft, id).catch((err: Error) => {
        if (stillCurrent()) showToast({ variant: "error", title: "Terminal context unavailable", description: err.message })
        return undefined
      })
      if (hasTerminalMention(draft) && (!stillCurrent() || !terminalFile)) vscode.trace({
        stage: "terminal-context-ended", operationId, sessionID: id, elapsed: performance.now() - terminalStarted,
        result: stillCurrent() ? "终端上下文读取失败" : "输入框已切换或关闭",
      })
      if (!stillCurrent()) return
      if (terminalFile) vscode.trace({
        stage: "terminal-context-read", operationId, sessionID: id, elapsed: performance.now() - terminalStarted,
      })
      if (hasTerminalMention(draft) && !terminalFile) {
        return "终端上下文读取失败" as const
      }

      if (hasGit() && hasGitChangesMention(draft)) vscode.trace({ stage: "git-context-start", operationId, sessionID: id })
      const gitStarted = performance.now()
      const gitFile = await git.resolveAttachment(draft, id, context).catch((err: Error) => {
        if (stillCurrent()) showToast({ variant: "error", title: "Git changes unavailable", description: err.message })
        return undefined
      })
      if (hasGit() && hasGitChangesMention(draft) && (!stillCurrent() || !gitFile)) vscode.trace({
        stage: "git-context-ended", operationId, sessionID: id, elapsed: performance.now() - gitStarted,
        result: stillCurrent() ? "Git 上下文读取失败" : "输入框已切换或关闭",
      })
      if (!stillCurrent()) return
      if (gitFile) vscode.trace({
        stage: "git-context-read", operationId, sessionID: id, elapsed: performance.now() - gitStarted,
      })
      if (hasGit() && hasGitChangesMention(draft) && !gitFile) {
        return "Git 上下文读取失败" as const
      }
      return { terminalFile, gitFile }
    }
    const files = await readContextFiles()
    if (!files || typeof files === "string") {
      finishPending(pendingId)
      return files
    }
    if (finishPending(pendingId)) return

    const allFiles = [
      ...mentionFiles,
      ...imgFiles,
      ...(files.terminalFile ? [files.terminalFile] : []),
      ...(files.gitFile ? [files.gitFile] : []),
    ]
    const attachments = allFiles.length > 0 ? allFiles : undefined

    const command = matched && !data && selectedQuotes.length === 0
    const submissionId = !command && !origin?.startsWith("cloud:") ? Identifier.ascending("message") : undefined
    const committed = await commitSharedDraft(ownerKey, committedContent, operationId, stillCurrent, confirmPrepared, submissionId)
    if (!committed.ok || !stillCurrent()) {
      finishPending(pendingId)
      return
    }
    vscode.trace({ stage: "send-prepared", operationId, sessionID: id, elapsed: performance.now() - started })
    const revision = committed.revision

    // Server-side slash command (cmdMatch/matched already computed above)
    let submitted: string | undefined
    if (command) {
      const args = draft.slice(cmdMatch![0].length).trim()
      submitted = session.sendCommand(
        matched.name,
        args,
        sel.providerID,
        sel.modelID,
        attachments,
        pendingId,
        context,
        origin ?? null,
        revision,
        operationId,
      )
    } else {
      submitted = session.sendMessage(
        message,
        sel.providerID,
        sel.modelID,
        attachments,
        pendingId,
        context,
        data,
        origin ?? null,
        revision,
        selectedQuotes,
        operationId,
        submissionId,
      )
    }

    if (!submitted) {
      if (submissionId) surface.resolveSubmission(submissionId, "abandon")
      finishPending(pendingId)
      showToast({ variant: "error", title: language.t("common.requestFailed"), description: "消息未提交，请重试" })
      return
    }

    retainSharedDraftUntilAccepted(submitted, pendingId, revision)

    history.append(draft)
    if (submittedDraftChanged(key, committedContent)) return true
    drafts.delete(key)
    pastChatDrafts.delete(key)
    reviewDrafts.delete(key)
    selectionDrafts.delete(key)
    imageDrafts.delete(key)
    scrollDrafts.delete(key)
    if (draftKey() !== key) return true

    // 正文和附件同时清空，避免共享草稿把清理中的半份内容当成新输入保存。
    batch(() => {
      history.reset()
      setText("")
      clearReviewComments()
      replaceSelections([])
      imageAttach.clear()
      mention.closeMention()
      mention.seedSessions([], "", true)
      slash.close()
    })

    if (textareaRef) textareaRef.style.height = "auto"
    return true
  }

  const collapse = () => {
    if (speech.active()) return
    const ref = textareaRef
    if (ref) {
      cursor = {
        start: ref.selectionStart,
        end: ref.selectionEnd,
        direction: ref.selectionDirection,
      }
    }
    saveDraft(draftKey(), text(), reviewComments(), imageAttach.images())
    mention.closeMention()
    slash.close()
    ghost.dismiss()
    setCollapsed(true)
    queueMicrotask(() => expandRef?.focus({ preventScroll: true }))
  }

  const expand = () => {
    setCollapsed(false)
    queueMicrotask(restoreInput)
  }

  const predictionHint = () => [
    <kbd>Tab</kbd>,
    <span>{language.t("prompt.prediction.acceptLabel")}</span>,
  ]
  const captureButton = () => (
    <CaptureButton
      scope={JSON.stringify([enterprise().accountScope, draftKey()])}
      disabled={editBlocked()}
      onImage={(image) => {
        const data = Uint8Array.from(atob(image), (char) => char.charCodeAt(0))
        imageAttach.add(new File([data], "screenshot.png", { type: "image/png" }))
      }}
    />
  )
  const [sideTools, setSideTools] = createSignal(false)
  const submitButton = () => (
    <PromptSubmit stop={showStop()} label={sendLabel()} disabled={!canSend()} busy={imageAttach.reading() || submitting()}
      submitting={submitting()} description={props.blockedReason?.() ? blockedHelpId() : undefined}
      onSend={handleSendClick} onStop={stopPrompt} />
  )
  return [
    <Show when={introduction.visible() && !collapsed() && !slash.show()}>
      <div class="spec-introduction-rail">
        <span>Spec 文档驱动开发</span>
        <Button
          variant="ghost"
          size="small"
          onMouseDown={(event: MouseEvent) => event.preventDefault()}
          onClick={introduction.open}
          disabled={introduction.busy()}
          aria-busy={introduction.busy()}
        >
          {introduction.busy() ? "正在加载…" : introduction.notice() ? "重试查看流程图" : "查看流程图"}
        </Button>
        <Show when={introduction.notice()}>
          <span class="spec-introduction-feedback" role="status">
            {introduction.notice()}
          </span>
        </Show>
      </div>
    </Show>,
    <Show when={reviewBoundaryVisible() && !collapsed()}>
      <EmbeddedReviewBoundary
        expanded={reviewBoundaryExpanded()}
        onToggle={() => setReviewBoundaryExpanded((value) => !value)}
      />
    </Show>,
    <div
      ref={observeComposer}
      class="prompt-input-container"
      data-ui="qa-composer"
      inert={surface.recoveringSubmission()}
      data-compact-tools={compactTools() ? "true" : "false"}
      data-state={collapsed() ? "collapsed" : "expanded"}
      classList={{
        "prompt-input-container--dragging": !collapsed() && imageAttach.dragging(),
        "prompt-input-container--collapsed": collapsed(),
      }}
      onDragOver={(event) => {
        if (!collapsed()) return imageAttach.handleDragOver(event)
        event.preventDefault()
      }}
      onDragLeave={(event) => {
        if (!collapsed()) imageAttach.handleDragLeave(event)
      }}
      onDrop={(event) => {
        if (!collapsed() && !editBlocked()) return imageAttach.handleDrop(event)
        event.preventDefault()
      }}
    >
      <Show
        when={!collapsed()}
        fallback={
          <div class="prompt-collapsed-rail" data-ui="qa-composer-collapsed">
            <div class="prompt-collapsed-state">
              <Icon name="layout-bottom-partial" size="small" />
              <span class="prompt-collapsed-label">{language.t("prompt.panel.collapsed")}</span>
            </div>
            <div class="prompt-collapsed-actions">
              <Show when={isBusy()}>
                <span class="prompt-collapsed-responding">{language.t("prompt.panel.responding")}</span>
                <Tooltip value={language.t("prompt.action.stop")} placement="top">
                  <Button
                    variant="ghost"
                    size="small"
                    onClick={stopPrompt}
                    aria-label={language.t("prompt.action.stop")}
                    class="prompt-stop-button"
                    data-ui="qa-action-submit"
                  >
                    <span class="codicon codicon-debug-stop prompt-action-codicon" aria-hidden="true" />
                  </Button>
                </Tooltip>
              </Show>
              <Tooltip value={language.t("prompt.panel.expand")} placement="top">
                <Button
                  ref={(element: HTMLButtonElement) => {
                    expandRef = element
                  }}
                  variant="ghost"
                  size="small"
                  onClick={expand}
                  aria-label={language.t("prompt.panel.expand")}
                  aria-expanded="false"
                  class="prompt-collapsed-expand"
                  data-ui="qa-action-expand-input"
                >
                  <Icon name="layout-bottom-full" size="small" />
                  <span class="prompt-collapsed-expand-label">{language.t("prompt.panel.expand")}</span>
                </Button>
              </Tooltip>
            </div>
          </div>
        }
      >
        <>
          <Show when={!surface.id() && unmanagedPending().has(sid() ?? "")}>
            <div class="prompt-submission-status" role="status">{language.t("prompt.submission.checking")}</div>
          </Show>
          <For each={surface.submissions()}>
            {(entry) => (
              <div class="prompt-submission-status" role="status">
                <Show when={entry.state !== "recover"}>
                  <span>{language.t(`prompt.submission.${entry.state}`)}</span>
                </Show>
                <Show when={entry.canRestore}>
                  <Button variant="ghost" size="small"
                    disabled={!surface.canMutate() || editBlocked() || submitting() || imageAttach.reading() || speech.active()}
                    onClick={async () => {
                      const key = surfaceKey()
                      if (!(await surface.restoreSubmission(entry.messageID)) && key === surfaceKey())
                        showToast({ variant: "error", title: language.t("prompt.submission.restoreFailed") })
                    }}>
                    {language.t(hasDraftContent(sharedDraftContent()) ? "prompt.submission.park" :
                      entry.state === "parked" ? "prompt.submission.restoreParked" :
                        entry.state === "checking" ? "prompt.submission.copyPending" : "prompt.submission.restore")}
                  </Button>
                </Show>
              </div>
            )}
          </For>
          <TextSelectionAttachments
            selections={selections()}
            onNavigate={props.onNavigateSelection}
            onRemove={(id) => replaceSelections(selections().filter((selection) => selection.id !== id))}
          />
          <Show when={reviewComments().length > 0}>
            <ReviewComments
              comments={reviewComments()}
              sessionID={sid()}
              onRemove={removeReviewComment}
              onClear={clearReviewComments}
            />
          </Show>
          <Show when={mention.showMention()}>
            <PromptSuggestions
              anchor={() => composerRef}
              class="file-mention-dropdown"
              ref={(element) => (dropdownRef = element)}
            >
              <Show when={mention.sessionPicker()}>
                <SessionMentionPicker
                  sessions={mention.sessionCandidates()}
                  loading={mention.sessionLoading()}
                  error={mention.sessionError()}
                  hasMore={mention.sessionHasMore()}
                  includeArchived={mention.includeArchived()}
                  onSearch={mention.searchSessions}
                  onIncludeArchived={mention.setIncludeArchived}
                  onLoadMore={mention.loadMoreSessions}
                  onRetry={mention.retrySessions}
                  onClose={() => {
                    mention.closeMention()
                    textareaRef?.focus()
                  }}
                  onSelect={(item) => {
                    if (textareaRef) mention.selectSession(item, textareaRef, setText, adjustHeight)
                  }}
                />
              </Show>
              <Show
                when={!mention.sessionPicker() && mention.mentionResults().length > 0}
                fallback={
                  <Show when={!mention.sessionPicker()}>
                    <div class="file-mention-empty">No files or folders found</div>
                  </Show>
                }
              >
                <For each={mention.mentionResults()}>
                  {(item, index) => (
                    <>
                      <div
                        class="file-mention-item"
                        classList={{ "file-mention-item--active": index() === mention.mentionIndex() }}
                        onMouseDown={(e) => {
                          e.preventDefault()
                          if (textareaRef) mention.selectMention(item, textareaRef, setText, adjustHeight)
                        }}
                        onMouseEnter={() => mention.setMentionIndex(index())}
                      >
                        {item.type === "terminal" ? (
                          <>
                            <Icon name="console" class="file-mention-icon" />
                            <span class="file-mention-name">{item.label}</span>
                            <span class="file-mention-dir">{item.description}</span>
                          </>
                        ) : item.type === "git-changes" ? (
                          <>
                            <Icon name="branch" class="file-mention-icon" />
                            <span class="file-mention-name">{item.label}</span>
                            <span class="file-mention-dir">{item.description}</span>
                          </>
                        ) : item.type === "past-chats" ? (
                          <>
                            <Icon name="history" class="file-mention-icon" />
                            <span class="file-mention-name">{language.t("prompt.pastChats.title")}</span>
                          </>
                        ) : item.type === "file-picker" ? (
                          <>
                            <Icon name="folder" class="file-mention-icon" />
                            <span class="file-mention-name">{item.label}</span>
                            <span class="file-mention-dir">{item.description}</span>
                          </>
                        ) : (
                          <>
                            <FileIcon
                              node={{ path: item.value, type: item.type === "folder" ? "directory" : "file" }}
                              class="file-mention-icon"
                            />
                            <span class="file-mention-name">
                              {item.type === "folder" ? `${fileName(item.value)}/` : fileName(item.value)}
                            </span>
                            <span class="file-mention-dir">{dirName(item.value)}</span>
                          </>
                        )}
                      </div>
                      <Show when={item.type === "file-picker" && index() < mention.mentionResults().length - 1}>
                        <div class="file-mention-separator" />
                      </Show>
                    </>
                  )}
                </For>
              </Show>
            </PromptSuggestions>
          </Show>
          <Show when={slash.show()}>
            <PromptSuggestions
              anchor={() => composerRef}
              class="slash-command-dropdown"
              ref={(element) => (slashDropdownRef = element)}
            >
              <Show
                when={slash.results().length > 0}
                fallback={<div class="slash-command-empty">No commands found</div>}
              >
                {(() => {
                  const all = slash.results()
                  const actions = all.filter((c) => c.action)
                  const server = all.filter((c) => !c.action)
                  const offset = actions.length
                  return (
                    <Show when={slash.grouped()} fallback={<For each={all}>{renderSlashItem}</For>}>
                      <>
                        <Show when={actions.length > 0}>
                          <div class="slash-command-group-label">Actions</div>
                          <For each={actions}>{renderSlashItem}</For>
                        </Show>
                        <Show when={server.length > 0}>
                          <Show when={actions.length > 0}>
                            <div class="slash-command-separator" />
                          </Show>
                          <div class="slash-command-group-label">Commands</div>
                          <For each={server}>{(cmd, index) => renderSlashItem(cmd, () => index() + offset)}</For>
                        </Show>
                      </>
                    </Show>
                  )
                })()}
              </Show>
            </PromptSuggestions>
          </Show>
          <Show when={imageAttach.images().length > 0}>
            <div class="image-attachments">
              <For each={imageAttach.images()}>
                {(img) => (
                  <div class="image-attachment">
                    <img
                      src={img.dataUrl}
                      alt={img.filename}
                      title={img.filename}
                      onClick={() =>
                        vscode.postMessage({ type: "previewImage", dataUrl: img.dataUrl, filename: img.filename })
                      }
                    />
                    <button
                      type="button"
                      class="image-attachment-remove"
                      onClick={() => imageAttach.remove(img.id)}
                      aria-label="Remove image"
                    >
                      ×
                    </button>
                  </div>
                )}
              </For>
            </div>
          </Show>
          <div class="prompt-input-wrapper" data-ui="qa-composer-input">
            <Show when={props.sideChat}>
              <Button variant="ghost" size="small" aria-label={language.t("chat.side.attach")} disabled={editBlocked() || isDisabled()} onClick={() => references.file("file")}>
                <span class="codicon codicon-attach" aria-hidden="true" />
              </Button>
            </Show>
            <div class="prompt-input-ghost-wrapper">
              <div class="prompt-input-highlight-overlay" ref={highlightRef} aria-hidden="true" dir="auto">
                <Index each={buildHighlightSegments(text(), highlightMentions())}>
                  {(seg) => (
                    <Show when={seg().highlight} fallback={<span>{seg().text}</span>}>
                      <span
                        class="prompt-input-file-mention"
                        classList={{ "prompt-input-file-mention--file": isPathMention(seg().text) }}
                        onClick={(e) => {
                          if (!isPathMention(seg().text)) return
                          e.preventDefault()
                          e.stopPropagation()
                          vscode.postMessage({ type: "openFile", filePath: seg().text.replace(/^@/, "") })
                        }}
                      >
                        {seg().text}
                      </span>
                    </Show>
                  )}
                </Index>
                <Show when={prediction.text()}>
                  <span class="prompt-input-ghost-text" data-prediction-id={prediction.requestId()}>
                    {prediction.text()}
                  </span>
                </Show>
                <Show when={!prediction.text() && ghost.text()}>
                  <span class="prompt-input-ghost-text">{ghost.text()}</span>
                </Show>
                {/* A <div> with white-space: pre-wrap collapses a trailing newline,
                but a <textarea> renders it as a real empty line. This <br> is
                added in that case so the overlay and textarea heights match. */}
                <Show when={text().endsWith("\n")}>
                  <br />
                </Show>
              </div>
              <textarea
                ref={textareaRef}
                class="prompt-input"
                classList={{ "prompt-input--disabled": editBlocked() }}
                placeholder={prediction.text() ? "" : placeholder()}
                value={text()}
                readOnly={editBlocked()}
                onCompositionStart={() => prediction.setComposing(true)}
                onCompositionEnd={() => prediction.setComposing(false)}
                onInput={handleInput}
                onBeforeInput={(event) => {
                  surface.traceInput("first-input")
                  handleBeforeInput(event)
                }}
                onKeyDown={handleKeyDown}
                onKeyUp={syncGhost}
                onPaste={handlePaste}
                onClick={syncGhost}
                onPointerDown={(event) => focusTrace("pointer", event.target)}
                onFocus={(event) => {
                  syncGhost()
                  focusTrace("focus", event.target)
                }}
                onBlur={(event) => {
                  syncGhost()
                  focusTrace("blur", event.relatedTarget)
                }}
                onSelect={() => {
                  syncGhost()
                  if (textareaRef) mention.snapSelection(textareaRef)
                }}
                onScroll={syncHighlightScroll}
                aria-disabled={editBlocked()}
                data-side-writable={sideWritable()}
                aria-describedby={props.blockedReason?.() ? blockedHelpId() : undefined}
                rows={1}
                dir="auto"
              />
            </div>
            <Show when={props.sideChat}>
              <Button variant="ghost" size="small" aria-expanded={sideTools()} aria-label={language.t("common.moreOptions")} onClick={() => setSideTools(!sideTools())}>
                <span class="codicon codicon-ellipsis" aria-hidden="true" />
              </Button>
              {submitButton()}
            </Show>
            <Show
              when={!props.sideChat}
              fallback={
                <div class="prompt-prediction-hint" aria-hidden={!prediction.text()}>
                  <Show when={prediction.text()}>{predictionHint()}</Show>
                </div>
              }
            >
              <div class="prompt-input-tools">
                {captureButton()}
                <Show when={prediction.text()}>
                  <div class="prompt-prediction-hint">{predictionHint()}</div>
                </Show>
              </div>
            </Show>
          </div>
          <Show when={props.blockedReason?.()} keyed>
            {(reason) => (
              <span id={blockedHelpId()} class="sr-only" role="status">
                {reason}
              </span>
            )}
          </Show>
          <Show when={missingAttachments()} keyed>
            {(draft) => (
              <div role="status">
                {language.t("prompt.attachments.missing")}
                <Button size="small" variant="ghost" onClick={() => setAcceptedMissing(draft)}>{language.t("prompt.attachments.confirm")}</Button>
              </div>
            )}
          </Show>
          <Show when={surface.draft()?.legacyUnowned}>
            <div role="status">{language.t("prompt.draft.legacyUnowned")}</div>
          </Show>
          <Show when={surface.saveFailed()}>
            <div role="status">草稿未保存 <Button size="small" variant="ghost" disabled={!surface.canMutate()} onClick={surface.retrySave}>重试</Button></div>
          </Show>
          <Show when={!props.sideChat || sideTools()}>
          <div class="prompt-input-hint" data-ui="qa-composer-footer">
            <Show when={props.sideChat}>{captureButton()}</Show>
            <PromptReferenceActions references={references} disabled={isDisabled() || !!props.blocked?.()} />
            <div
              class="prompt-input-hint-selectors"
              data-ui="qa-composer-selectors"
              data-document-agent={documentAgent() ? "true" : undefined}
            >
              <ModeSwitcher sessionID={sid} />
              <Show when={documentAgent()}>
                <Tooltip
                  value={
                    documentCodeEnabled()
                      ? language.t("documentAgent.scope.enabledDescription")
                      : language.t("documentAgent.scope.disabledDescription")
                  }
                  placement="top"
                >
                  <Button
                    variant="ghost"
                    size="small"
                    class="document-agent-scope-button"
                    data-scope={documentScope()}
                    aria-pressed={documentCodeEnabled()}
                    onClick={restoreDocumentOnly}
                  >
                    <span class="codicon codicon-book document-agent-scope-icon" aria-hidden="true" />
                    <span>
                      {documentCodeEnabled()
                        ? language.t("documentAgent.scope.documentsAndCode")
                        : language.t("documentAgent.scope.documentsOnly")}
                    </span>
                  </Button>
                </Tooltip>
              </Show>
              <ModelSelector sessionID={sid} />
              <ThinkingSelector class="night-city-thinking" sessionID={sid} />
              <Show when={session.hasModelOverride(sid())}>
                <Tooltip value={language.t("prompt.action.resetModel")} placement="top">
                  <Button
                    variant="ghost"
                    size="small"
                    onClick={() => session.clearModelOverride(sid())}
                    aria-label={language.t("prompt.action.resetModel")}
                    class="prompt-selector-reset"
                    data-ui="qa-selector-reset"
                  >
                    <span class="codicon codicon-close prompt-action-codicon" aria-hidden="true" />
                  </Button>
                </Tooltip>
              </Show>
            </div>
            <div class="prompt-input-hint-actions" data-ui="qa-composer-actions">
              <PromptReferenceSummary references={references} disabled={isDisabled() || !!props.blocked?.()} />
              <Show when={showIndexing()}>
                <div class="prompt-input-indexing-actions" data-ui="qa-indexing-actions">
                  <IndexingProgressButton
                    title="RAG index"
                    label="RAG"
                    icon="database"
                    fillAxis="vertical"
                    status={() => indexing.pipelines().rag}
                    onClick={handleOpenIndexingSettings}
                  />
                  <IndexingProgressButton
                    title="Documents index"
                    label="Documents"
                    icon="book"
                    fillAxis="horizontal"
                    status={() => indexing.pipelines().documents}
                    onClick={handleOpenIndexingSettings}
                  />
                </div>
              </Show>
              <span class="night-city-send-hint">Enter 发送 · Shift+Enter 换行</span>
              <div
                class="prompt-input-utility-actions"
                data-ui="qa-utility-actions"
                data-night-auto-approve={autoApprove()}
                data-night-sandbox={sandboxEnabled()}
                data-night-speech={speech.active() || speechAction.busy(speech) || speech.state() === "error"}
              >
                <Tooltip value={language.t("prompt.panel.collapse")} placement="top">
                  <IconButton
                    icon="layout-bottom-partial"
                    variant="ghost"
                    size="small"
                    onClick={collapse}
                    disabled={speech.active()}
                    aria-label={language.t("prompt.panel.collapse")}
                    aria-expanded="true"
                    class="prompt-collapse-button"
                    data-ui="qa-action-collapse-input"
                  />
                </Tooltip>
                <Tooltip
                  value={
                    autoApprove()
                      ? language.t("prompt.action.autoApprove.enabled")
                      : language.t("prompt.action.autoApprove.disabled")
                  }
                  placement="top"
                >
                  <Button
                    variant="ghost"
                    size="small"
                    onClick={() => vscode.postMessage({ type: "toggleAutoApprove" })}
                    aria-label={
                      autoApprove()
                        ? language.t("prompt.action.autoApprove.disable")
                        : language.t("prompt.action.autoApprove.enable")
                    }
                    aria-pressed={autoApprove()}
                    class={`prompt-status-button ${autoApprove() ? "prompt-status-button--active" : ""}`}
                    data-ui="qa-action-auto-approve"
                  >
                    <PromptStatusIcon name="shield" />
                  </Button>
                </Tooltip>
                <Show when={sandboxVisible()}>
                  <SandboxButtonBase
                    enabled={sandboxEnabled()}
                    available={sandboxReady() ? sandboxAvailable() : undefined}
                    reason={sandboxReason()}
                    disabled={sandboxDisabled()}
                    tooltip={<SandboxTooltipContent enabled={sandboxEnabled()} network={sandboxNetworkEnabled()} />}
                    tooltipClass="prompt-sandbox-tooltip-content"
                    onToggle={toggleSandbox}
                  />
                </Show>
                <Tooltip value={language.t("prompt.action.enhance")} placement="top">
                  <Button
                    variant="ghost"
                    size="small"
                    onClick={handleEnhance}
                    disabled={!canEnhance()}
                    aria-label={language.t("prompt.action.enhance")}
                    data-ui="qa-action-enhance"
                  >
                    <WandSparkles size={16} class={enhancing() ? "enhance-spinner" : ""} />
                  </Button>
                </Tooltip>
                <Show when={canUseSpeech()}>
                  <SpeechToTextButton speech={speech} disabled={isDisabled()} start={startSpeech} label={language.t} />
                </Show>
                <DropdownMenu
                  gutter={6}
                  placement="top-end"
                  slide
                  fitViewport
                  overflowPadding={8}
                  open={moreOpen()}
                  onOpenChange={(open) => {
                    setMoreOpen(open)
                    setThinkingOpen(false)
                  }}
                >
                  <Tooltip value={language.t("common.moreOptions")} placement="top">
                    <DropdownMenu.Trigger
                      class={`prompt-overflow-button prompt-overflow-button--${speech.state()}`}
                      data-ui="qa-action-more"
                      aria-label={language.t("common.moreOptions")}
                      aria-busy={speechAction.busy(speech)}
                      aria-pressed={sandboxEnabled() || speech.active()}
                    >
                      <span class="codicon codicon-ellipsis" aria-hidden="true" />
                      <Show
                        when={speechAction.busy(speech) || speech.state() === "recording" || speech.state() === "error"}
                      >
                        <span
                          class={`codicon codicon-${speech.state() === "error" ? "error" : speechAction.busy(speech) ? "sync" : "record"} prompt-overflow-state`}
                          aria-hidden="true"
                        />
                      </Show>
                    </DropdownMenu.Trigger>
                  </Tooltip>
                  <DropdownMenu.Portal>
                    <DropdownMenu.Content
                      class="prompt-compact-menu prompt-overflow-menu"
                      data-ui="qa-action-more-menu"
                      ref={moreMenu}
                    >
                      <Show
                        when={thinkingOpen()}
                        fallback={
                          <>
                            <Show when={compactTools() || night()}>
                              <Show when={showIndexing()}>
                                <For
                                  each={[
                                    { label: "RAG", icon: "database", status: indexing.pipelines().rag },
                                    { label: "Documents", icon: "book", status: indexing.pipelines().documents },
                                  ]}
                                >
                                  {(item) => (
                                    <DropdownMenu.Item onSelect={handleOpenIndexingSettings}>
                                      <span class={`codicon codicon-${item.icon}`} aria-hidden="true" />
                                      <DropdownMenu.ItemLabel>
                                        {item.label} {language.t("prompt.indexing.label")}
                                      </DropdownMenu.ItemLabel>
                                      <span
                                        class={`codicon codicon-${indexingMark(item.status)}`}
                                        data-tone={indexingPipelineTone(item.status)}
                                        aria-hidden="true"
                                      />
                                    </DropdownMenu.Item>
                                  )}
                                </For>
                              </Show>
                              <Show when={session.variantList(sid()).length > 0}>
                                <DropdownMenu.Item
                                  class="prompt-thinking-menu-trigger"
                                  closeOnSelect={false}
                                  onSelect={() => {
                                    setThinkingOpen(true)
                                    requestAnimationFrame(() =>
                                      moreMenu
                                        ?.querySelector<HTMLElement>('[data-ui="qa-thinking-menu"] [role="menuitem"]')
                                        ?.focus(),
                                    )
                                  }}
                                >
                                  <span class="codicon codicon-lightbulb" aria-hidden="true" />
                                  <DropdownMenu.ItemLabel>
                                    {language.t("prompt.thinking.tooltip")}
                                  </DropdownMenu.ItemLabel>
                                  <span>
                                    {thinkingVariantLabel(
                                      session.currentVariant(sid()) ?? "",
                                      language.t("prompt.thinking.variant.none"),
                                    )}
                                  </span>
                                  <Icon name="chevron-right" size="small" />
                                </DropdownMenu.Item>
                              </Show>
                              <DropdownMenu.Separator />
                              <DropdownMenu.Item onSelect={() => vscode.postMessage({ type: "toggleAutoApprove" })}>
                                <span class="codicon codicon-shield" aria-hidden="true" />
                                <DropdownMenu.ItemLabel>
                                  {autoApprove() ? "关闭自动审批" : "开启自动审批"}
                                </DropdownMenu.ItemLabel>
                              </DropdownMenu.Item>
                              <DropdownMenu.Item disabled={!canEnhance()} onSelect={handleEnhance}>
                                <span class="codicon codicon-sparkle" aria-hidden="true" />
                                <DropdownMenu.ItemLabel>{language.t("prompt.action.enhance")}</DropdownMenu.ItemLabel>
                              </DropdownMenu.Item>
                              <Show when={documentAgent()}>
                                <DropdownMenu.Item onSelect={restoreDocumentOnly} disabled={!documentCodeEnabled()}>
                                  <span class="codicon codicon-book" aria-hidden="true" />
                                  <DropdownMenu.ItemLabel>
                                    {language.t(
                                      documentCodeEnabled()
                                        ? "documentAgent.scope.documentsAndCode"
                                        : "documentAgent.scope.documentsOnly",
                                    )}
                                  </DropdownMenu.ItemLabel>
                                </DropdownMenu.Item>
                              </Show>
                            </Show>
                            <DropdownMenu.Item disabled={speech.active()} onSelect={collapse}>
                              <Icon name="layout-bottom-partial" size="small" />
                              <DropdownMenu.ItemLabel>{language.t("prompt.panel.collapse")}</DropdownMenu.ItemLabel>
                              <span class="prompt-compact-menu-state" aria-hidden="true" />
                            </DropdownMenu.Item>
                            <Show when={session.hasModelOverride(sid())}>
                              <DropdownMenu.Item onSelect={() => session.clearModelOverride(sid())}>
                                <span class="codicon codicon-close prompt-compact-menu-icon" aria-hidden="true" />
                                <DropdownMenu.ItemLabel>
                                  {language.t("prompt.action.resetModel")}
                                </DropdownMenu.ItemLabel>
                              </DropdownMenu.Item>
                            </Show>
                            <Show when={sandboxVisible()}>
                              <DropdownMenu.Item disabled={sandboxDisabled()} onSelect={toggleSandbox}>
                                <Icon name="lock" size="small" />
                                <DropdownMenu.ItemLabel>
                                  {language.t(
                                    sandboxEnabled() ? "prompt.action.sandbox.disable" : "prompt.action.sandbox.enable",
                                  )}
                                </DropdownMenu.ItemLabel>
                                <span
                                  class={`codicon codicon-${sandboxEnabled() ? "check" : "circle-outline"} prompt-compact-menu-state`}
                                  aria-hidden="true"
                                />
                              </DropdownMenu.Item>
                            </Show>
                            <Show when={canUseSpeech()}>
                              <DropdownMenu.Item
                                disabled={speechAction.locked(speech, isDisabled())}
                                onSelect={() => speechAction.run(speech, isDisabled(), startSpeech)}
                              >
                                <span class="codicon codicon-mic prompt-compact-menu-icon" aria-hidden="true" />
                                <DropdownMenu.ItemLabel>
                                  {speechAction.label(speech, language.t)}
                                </DropdownMenu.ItemLabel>
                                <Show when={speechAction.busy(speech) || speech.state() === "recording"}>
                                  <span
                                    class={`codicon codicon-${speechAction.busy(speech) ? "sync" : "record"} prompt-compact-menu-state`}
                                    aria-hidden="true"
                                  />
                                </Show>
                              </DropdownMenu.Item>
                            </Show>
                          </>
                        }
                      >
                        <DropdownMenu.Item
                          closeOnSelect={false}
                          onSelect={() => {
                            setThinkingOpen(false)
                            requestAnimationFrame(() =>
                              moreMenu?.querySelector<HTMLElement>('[role="menuitem"]')?.focus(),
                            )
                          }}
                        >
                          <Icon name="chevron-left" size="small" />
                          <DropdownMenu.ItemLabel>{language.t("common.goBack")}</DropdownMenu.ItemLabel>
                        </DropdownMenu.Item>
                        <DropdownMenu.Separator />
                        <div data-ui="qa-thinking-menu">
                          <For each={session.variantList(sid())}>
                            {(variant) => (
                              <DropdownMenu.Item
                                onSelect={() => {
                                  session.selectVariant(variant, sid())
                                  requestAnimationFrame(focusInput)
                                }}
                              >
                                <DropdownMenu.ItemLabel>
                                  {thinkingVariantLabel(variant, language.t("prompt.thinking.variant.none"))}
                                </DropdownMenu.ItemLabel>
                                <Show when={session.currentVariant(sid()) === variant}>
                                  <Icon name="check" size="small" />
                                </Show>
                              </DropdownMenu.Item>
                            )}
                          </For>
                        </div>
                      </Show>
                    </DropdownMenu.Content>
                  </DropdownMenu.Portal>
                </DropdownMenu>
                <Show when={!props.sideChat}>{submitButton()}</Show>
              </div>
            </div>
          </div>
          </Show>
        </>
      </Show>
    </div>,
  ]
}
