import { reconcilePendingPrompts } from "./pending-prompts"
import { createHistoryRevert } from "./history-revert"
import { createSessionPromptActions, showStopOptions } from "./session-prompt-actions"
import { foldHistoryPart, foldHistoryParts, isHistoryMessage, historySubmissionFits, historyBytes, createHistoryBudget, createHistorySurface } from "./history-budget"
import { createCompletedSources } from "./prompt-prediction"
/**
 * Session context
 * Manages session state, messages, and handles SSE events from the extension.
 * Also owns global (extension-lifetime) model selection (provider context is catalog-only).
 */

import {
  createContext,
  useContext,
  createSignal,
  createMemo,
  createEffect,
  on,
  onMount,
  onCleanup,
  batch,
  untrack,
} from "solid-js"
import { createSessionReads, type SessionReadsUI } from "./session-reads"
import type { ParentComponent, Accessor } from "solid-js"
import { createStore, produce, reconcile } from "solid-js/store"
import { useVSCode } from "./vscode"
import { useServer } from "./server"
import { useProvider } from "./provider"
import { useConfig } from "./config"
import { useLanguage } from "./language"
import { createCostAlertHandler } from "./cost-alert"
import { showToast } from "@chipmate/chipmate-ui/toast"
import type {
  SessionInfo,
  SessionModelUsage,
  SessionUpdate,
  Message,
  Part,
  PartDelta,
  SessionStatus,
  SessionStatusInfo,
  SessionCloseReason,
  PermissionRequest,
  QuestionRequest,
  SuggestionRequest,
  TodoItem,
  ModelSelection,
  ContextUsage,
  AgentInfo,
  SkillInfo,
  ExtensionMessage,
  FileAttachment,
  SendMessageFailedMessage,
  McpStatusEntry,
  MessageLoadMode,
  ToolPart,
} from "../types/messages"
import { removeSessionPermissions, upsertPermission } from "./permission-queue"
import {
  computeStatus,
  calcContextUsage,
  buildFamilyCosts,
  buildFamilyParentsFromTools,
  buildFamilyLabelsFromTools,
  buildCostBreakdown,
  buildSessionToolParts,
  childID,
  reconcileSessionToolParts,
  removeSessionToolPart,
  removeSessionToolPartsForMessage,
  upsertSessionToolPart,
} from "./session-utils"
import { Identifier } from "../utils/id"
import { resolveModelSelection } from "./model-selection"
import { resolveMessagePrefs } from "./session-preferences"
import { isColleagueCopy } from "../../../src/shared/colleague-messaging"
import { errorIDs, sessionErrorMessage } from "./session-errors"
import { PartStash } from "./part-stash"
import { createLiveHistory } from "./live-history"
import { confirmedParts, mergeParts } from "./session-parts"
import { mergeMessages, sameReconcileShape } from "./session-reconcile"
import { state as todoState } from "./todo-revert"
import { getVariant, sessionVariantKeys, transferVariants, variantKey } from "./session-variant-store"
import { CHIPMATE_PROVIDER_ID, parseModelString } from "../../../src/shared/provider-model"
import type { ReviewMessageData } from "../../../src/shared/review-comments"
import { messageContextMetadata, type TextSelection } from "../../../src/shared/text-selections"
import { visibleMessages as filterVisibleMessages } from "./session-queue"
import { useDraftStore } from "./enterprise"
import { createAbortState } from "./abort-state"
import { clearIfOn, createCloudPrune } from "./session-cloud-prune"
import { isSameSessionTree } from "./model-usage"
import { createDraftAgentSeed } from "./session-agent"
import {
  compactionActive,
  compactionBoundary,
  createCompactionDisplay,
  type CompactionStatus,
} from "./compaction-activity"

const RECENT_LIMIT = 5
const MESSAGE_PAGE_LIMIT = 80

/** Remove ids from a Set immutably, returning the original when nothing changed. */
function dropSet(prev: Set<string>, ids: Iterable<string>): Set<string> {
  const next = new Set(prev)
  for (const id of ids) next.delete(id)
  return next.size === prev.size ? prev : next
}

type MessageMutation = Exclude<MessageLoadMode, "focus"> | "append" | "update"

interface MessagePageState {
  initialLoaded: boolean
  loadingInitial: boolean
  loadingOlder: boolean
  before?: string
  hasMore: boolean
  lastMutation?: MessageMutation
  windowed?: boolean
}

interface SkillRemoveState {
  requestId: string
  phase?: "validating" | "removing" | "refreshing" | "reconciling"
  success?: boolean
  error?: string
}

const emptyPageState: MessagePageState = {
  initialLoaded: false,
  loadingInitial: false,
  loadingOlder: false,
  hasMore: false,
}

interface SessionStore {
  sessions: Record<string, SessionInfo>
  messages: Record<string, Message[]> // sessionID -> messages
  parts: Record<string, Part[]> // messageID -> parts
  toolParts: Record<string, ToolPart[]> // sessionID -> compact per-session tool index
  todos: Record<string, TodoItem[]> // sessionID -> todos
  modelSelections: Record<string, ModelSelection | null> // agentName -> model (global, extension-lifetime)
  sessionOverrides: Record<string, ModelSelection> // sessionID -> per-session model override (compare mode)
  agentSelections: Record<string, string> // sessionID -> agent name
  variantSelections: Record<string, string> // session/agent scoped variant key -> variant name
  recentModels: ModelSelection[]
  favoriteModels: ModelSelection[]
  modelUsage: Record<string, { requestID: string; data?: SessionModelUsage }>
}

interface SessionContextValue extends SessionReadsUI {
  currentSessionID: Accessor<string | undefined>
  currentSession: Accessor<SessionInfo | undefined>
  setCurrentSessionID: (id: string | undefined) => void

  // All sessions (sorted most recent first)
  sessions: Accessor<SessionInfo[]>
  sessionInventory: Accessor<string[] | undefined>

  // Session status
  status: Accessor<SessionStatus>
  statusInfo: Accessor<SessionStatusInfo>
  compactionDisplay: (messageID: string, value: CompactionStatus, now: number) => CompactionStatus
  queue: (sessionID?: string) => { queued: string[]; active?: string; revision?: number } | undefined
  closeReason: Accessor<SessionCloseReason | undefined>
  completedSource: Accessor<string | undefined>
  statusText: Accessor<string | undefined>
  busySince: Accessor<number | undefined>
  submitting: (draft?: string) => boolean
  isSubmitting: (id: string) => boolean
  loading: Accessor<boolean>
  loadingOlderMessages: Accessor<boolean>
  hasOlderMessages: (sessionID?: string) => boolean
  messageMutation: Accessor<MessageMutation | undefined>

  // Messages for current session
  messages: Accessor<Message[]>

  // Messages for current session with soft-reverted turns hidden
  visibleMessages: Accessor<Message[]>

  // User messages for current session (role === "user")
  userMessages: Accessor<Message[]>

  // All messages keyed by sessionID (includes child sessions)
  allMessages: () => Record<string, Message[]>

  // All parts keyed by messageID (includes child sessions)
  allParts: () => Record<string, Part[]>

  // All session statuses keyed by sessionID (for DataBridge)
  allStatusMap: () => Record<string, SessionStatusInfo>

  // Parts for a specific message
  getParts: (messageID: string) => Part[]

  // Tool parts for a specific session, maintained incrementally for streaming views
  getSessionToolParts: (sessionID: string) => ToolPart[]
  getSessionToolCount: (sessionID: string) => number

  // Hidden after model changes so switching models can clear stale provider errors
  // without removing messages and their checkpoint restore actions.
  isErrorHidden: (messageID: string) => boolean

  // Move stashed parts into the reactive store for the given message IDs.
  // Called by VscodeSessionTurn when the virtualizer renders a turn.
  hydrateParts: (messageIDs: string[]) => void

  // Todos for current session
  todos: Accessor<TodoItem[]>

  // Pending permission requests (unscoped — all tracked sessions)
  permissions: Accessor<PermissionRequest[]>
  respondingPermissions: Accessor<Set<string>>

  // Pending question requests (unscoped — all tracked sessions)
  questions: Accessor<QuestionRequest[]>
  questionErrors: Accessor<Set<string>>
  suggestions: Accessor<SuggestionRequest[]>
  suggestionErrors: Accessor<Set<string>>
  respondingSuggestions: Accessor<Set<string>>

  // Scoped permissions/questions — filtered to a session's family (self + subagents)
  scopedPermissions: (sessionID: string | undefined) => PermissionRequest[]
  scopedQuestions: (sessionID: string | undefined) => QuestionRequest[]
  scopedSuggestions: (sessionID: string | undefined) => SuggestionRequest[]

  // Model selection (global, extension-lifetime)
  selected: (sessionID?: string) => ModelSelection | null
  configModel: (sessionID?: string) => ModelSelection | null
  selectModel: (providerID: string, modelID: string, sessionID?: string) => void
  hasModelOverride: (sessionID?: string) => boolean
  clearModelOverride: (sessionID?: string) => void

  // Cost and context usage for the current session
  costBreakdown: Accessor<Array<{ label: string; cost: number }>>
  contextUsage: Accessor<ContextUsage | undefined>
  modelUsage: Accessor<SessionModelUsage | undefined>
  refreshModelUsage: () => void

  // Skills loaded from the CLI backend
  skills: Accessor<SkillInfo[]>
  refreshSkills: () => void
  skillRemoveState: Accessor<SkillRemoveState | undefined>
  removeSkill: (skill: SkillInfo) => string | undefined

  // Agent/mode selection (per-session)
  agents: Accessor<AgentInfo[]>
  allAgents: Accessor<AgentInfo[]>
  removeAgent: (name: string) => void
  removeMcp: (name: string) => void

  // MCP server status (runtime connect/disconnect)
  mcpStatus: Accessor<Record<string, McpStatusEntry>>
  mcpLoading: Accessor<string | null>
  connectMcp: (name: string) => void
  disconnectMcp: (name: string) => void
  authenticateMcp: (name: string) => void
  refreshMcpStatus: () => void
  selectedAgent: (sessionID?: string) => string
  selectAgent: (name: string, sessionID?: string) => void
  getSessionAgent: (sessionID: string) => string
  getSessionModel: (sessionID: string) => ModelSelection | null
  hasSessionModelOverride: (sessionID: string) => boolean
  setSessionModel: (sessionID: string, providerID: string, modelID: string) => void
  setSessionAgent: (sessionID: string, name: string) => void
  setSessionVariant: (sessionID: string, providerID: string, modelID: string, value: string, agent?: string) => void

  // Thinking variant for the selected model
  variantList: (sessionID?: string) => string[]
  currentVariant: (sessionID?: string) => string | undefined
  selectVariant: (value: string, sessionID?: string) => void

  // Model favorites
  favoriteModels: Accessor<ModelSelection[]>
  toggleFavorite: (providerID: string, modelID: string) => void

  // Revert/undo state for the current session
  revert: Accessor<SessionInfo["revert"]>
  revertedCount: Accessor<number>
  summary: Accessor<SessionInfo["summary"]>

  // Live worktree diff stats (polled from CLI backend)
  worktreeStats: Accessor<{ files: number; additions: number; deletions: number } | undefined>

  // Actions
  revertSession: (messageID: string, partID?: string) => void
  unrevertSession: () => void
  deleteQueuedMessage: (sessionID: string, messageID: string) => void
  sendMessage: (
    text: string,
    providerID: string,
    modelID: string,
    files?: FileAttachment[],
    draftID?: string,
    context?: string,
    review?: ReviewMessageData,
    origin?: string | null,
    sessionSurfaceDraftRevision?: number,
    selections?: TextSelection[],
    operationId?: string,
    submissionId?: string,
  ) => string | undefined
  sendCommand: (
    command: string,
    args: string,
    providerID: string,
    modelID: string,
    files?: FileAttachment[],
    draftID?: string,
    context?: string,
    origin?: string | null,
    sessionSurfaceDraftRevision?: number,
    operationId?: string,
  ) => string | undefined
  abort: (draft?: string, staged?: string, turn?: string) => void
  compact: () => void
  respondToPermission: (
    permissionId: string,
    response: "once" | "always" | "reject",
    approvedAlways: string[],
    deniedAlways: string[],
  ) => void
  replyToQuestion: (requestID: string, answers: string[][]) => void
  rejectQuestion: (requestID: string) => void
  closeQuestion: (requestID: string) => void
  acceptSuggestion: (requestID: string, index: number) => void
  dismissSuggestion: (requestID: string) => void
  createSession: () => void
  clearCurrentSession: () => void
  loadSessions: () => void
  loadOlderMessages: () => void
  historyWindowed: () => boolean
  loadRecentMessages: () => void
  releaseSessionCache: (id: string) => void
  selectSession: (id: string) => void
  deleteSession: (id: string) => void
  renameSession: (id: string, title: string) => void
  exportSessionTranscript: (id: string) => void
  syncSession: (sessionID: string) => void

  // Cloud session preview
  cloudPreviewId: Accessor<string | null>
  selectCloudSession: (cloudSessionId: string) => void
  draftSessionID: Accessor<string | undefined>
  setDraftSessionID: (id: string | undefined) => void
  userClearedSession: Accessor<boolean>
}

export const SessionContext = createContext<SessionContextValue>()
export const SessionProvider: ParentComponent<{ onDemandMcp?: boolean }> = (props) => {
  const { clearSessionDraftDiscarded, deleteDraftsForSession } = useDraftStore()
  const vscode = useVSCode()
  const server = useServer()
  const [sessionInventory, setSessionInventory] = createSignal<string[]>()
  const reads = createSessionReads({
    connected: server.isConnected, focused: () => currentSessionID(), cached: id => loaded().has(id),
    loading: value => setLoading(value), failed: id => patchPage(id, { loadingInitial: false }),
    post: vscode.postMessage, limit: MESSAGE_PAGE_LIMIT,
  })
  const provider = useProvider()
  const { config } = useConfig()
  const language = useLanguage()

  const [currentSessionID, setCurrentSessionID] = createSignal<string | undefined>()
  const [draftSessionID, setDraftSessionID] = createSignal<string | undefined>()
  const [userClearedSession, setUserClearedSession] = createSignal(false)

  const [statusMap, setStatusMap] = createStore<Record<string, SessionStatusInfo>>({})
  const [queueMap, setQueueMap] = createStore<
    Record<string, { queued: string[]; active?: string; revision?: number } | undefined>
  >({})
  const queue = (sessionID = currentSessionID()) => queueMap[sessionID ?? ""]
  const prediction = createCompletedSources(currentSessionID)
  const [closeMap, setCloseMap] = createStore<Record<string, SessionCloseReason | undefined>>({})
  const [busySinceMap, setBusySinceMap] = createStore<Record<string, number>>({})
  const [submissionMap, setSubmissionMap] = createStore<Record<string, number>>({})
  const pendingSubmissions = new Map<string, string>()
  const ordinarySubmissions = new Set<string>()
  const submissionBytes = new Map<string, number>()
  const aborts = createAbortState()

  const idle: SessionStatusInfo = { type: "idle" }
  const compactions = createCompactionDisplay()

  // Derived accessors for the current session (backwards compatible)
  const statusInfo = () => {
    const id = currentSessionID()
    return id ? (statusMap[id] ?? idle) : idle
  }
  const status = () => statusInfo().type as SessionStatus
  const compactionDisplay = (messageID: string, value: CompactionStatus, now: number) =>
    compactions.resolve(messageID, value, statusInfo(), now)
  const closeReason = () => {
    const id = currentSessionID()
    return id ? closeMap[id] : undefined
  }
  const clearClose = (id: string) =>
    setCloseMap(
      produce((map) => {
        delete map[id]
      }),
    )
  const busySince = () => {
    const id = currentSessionID() ?? draftSessionID()
    return id ? busySinceMap[id] : undefined
  }
  const submitting = (draft?: string) => {
    const id = currentSessionID() ?? draft ?? draftSessionID()
    return id ? isSubmitting(id) : false
  }
  const isSubmitting = (id: string) => (submissionMap[id] ?? 0) > 0

  const [loading, setLoading] = createSignal(false)
  const [loaded, setLoaded] = createSignal<Set<string>>(new Set())
  const [pages, setPages] = createStore<Record<string, MessagePageState>>({})

  // Parts stash: holds parts from messagesLoaded outside the reactive store
  // until a VscodeSessionTurn is rendered by the virtualizer and calls
  // hydrateParts(). This avoids writing parts for off-screen messages into
  // the store, which would trigger expensive DOM work for invisible content.
  const stash = new PartStash()
  const historyGenerations = new Map<string, number>()
  const closedSessions = new Set<string>()

  // Pending permissions
  const [permissions, setPermissions] = createSignal<PermissionRequest[]>([])

  // Permission IDs that have been responded to but not yet confirmed by the server
  const [respondingPermissions, setRespondingPermissions] = createSignal<Set<string>>(new Set())

  // Pending questions
  const [questions, setQuestions] = createSignal<QuestionRequest[]>([])
  const cah = createCostAlertHandler(vscode.postMessage, handleQuestionRequest, handleQuestionResolved, language.t)

  // Tracks question IDs that failed so the UI can reset sending state
  const [questionErrors, setQuestionErrors] = createSignal<Set<string>>(new Set())
  const [suggestions, setSuggestions] = createSignal<SuggestionRequest[]>([])
  const [suggestionErrors, setSuggestionErrors] = createSignal<Set<string>>(new Set())
  const [respondingSuggestions, setRespondingSuggestions] = createSignal<Set<string>>(new Set())

  // Tracks whether the user has explicitly set a model override per agent (to
  // prevent the default-sync effect from overwriting it).
  const [userSetAgents, setUserSetAgents] = createSignal<Record<string, boolean>>({})

  // Agents (modes) loaded from the CLI backend
  const [agents, setAgents] = createSignal<AgentInfo[]>([])
  const [allAgents, setAllAgents] = createSignal<AgentInfo[]>([])
  const [defaultAgent, setDefaultAgent] = createSignal("code")
  const [pendingChipMateModel, setPendingChipMateModel] = createSignal<{
    modelID?: string
    agent?: string
    after: number
  } | null>(null)
  const [catalog, setCatalog] = createSignal(0)

  // Skills loaded from the CLI backend
  const [skills, setSkills] = createSignal<SkillInfo[]>([])
  const [skillRemoveState, setSkillRemoveState] = createSignal<SkillRemoveState>()

  const removeAgent = (name: string) => {
    setAgents((prev) => prev.filter((a) => a.name !== name))

    // Clear stale selections so selectedAgentName() falls back to the default
    if (pendingAgentSelection() === name) {
      setPendingAgentSelection(null)
    }
    setStore(
      "agentSelections",
      produce((selections) => {
        for (const sid of Object.keys(selections)) {
          if (selections[sid] === name) delete selections[sid]
        }
      }),
    )

    vscode.postMessage({ type: "removeAgent", name })
  }

  const removeMcp = (name: string) => {
    vscode.postMessage({ type: "removeMcp", name })
  }

  // MCP runtime status
  const [mcpStatus, setMcpStatus] = createSignal<Record<string, McpStatusEntry>>({})
  const [mcpLoading, setMcpLoading] = createSignal<string | null>(null)

  const connectMcp = (name: string) => {
    if (mcpLoading()) return
    if (!server.isConnected()) return
    setMcpLoading(name)
    vscode.postMessage({ type: "connectMcp", name })
  }

  const disconnectMcp = (name: string) => {
    if (mcpLoading()) return
    if (!server.isConnected()) return
    setMcpLoading(name)
    vscode.postMessage({ type: "disconnectMcp", name })
  }

  const authenticateMcp = (name: string) => {
    if (mcpLoading()) return
    if (!server.isConnected()) return
    setMcpLoading(name)
    vscode.postMessage({ type: "authenticateMcp", name })
  }

  let mcpRequested = !props.onDemandMcp
  const refreshMcpStatus = () => {
    mcpRequested = true
    vscode.postMessage({ type: "requestMcpStatus" })
  }

  // Pending agent selection for before a session exists
  const [pendingAgentSelection, setPendingAgentSelection] = createSignal<string | null>(null)

  // Cloud session preview state
  const [cloudPreviewId, setCloudPreviewId] = createSignal<string | null>(null)
  const [hiddenErrors, setHiddenErrors] = createSignal<Set<string>>(new Set())

  // Live worktree diff stats from extension polling
  const [worktreeStats, setWorktreeStats] = createSignal<
    { files: number; additions: number; deletions: number } | undefined
  >()

  // Tracks optimistic messageIDs that haven't been confirmed by the server yet.
  // Prevents handleMessagesLoaded from wiping them when it replaces the array.
  const pendingOptimistic = new Map<string, Set<string>>()
  // Sessions can be created/imported while an older list request is still in flight.
  // Keep them until a later list payload confirms them or deletion arrives.
  const freshSessions = new Set<string>()

  const startSubmission = (sid: string, messageID: string, payload: unknown) => {
    pendingSubmissions.set(messageID, sid)
    submissionBytes.set(messageID, historyBytes(payload) + 64 * 1024)
    setSubmissionMap(sid, (count = 0) => count + 1)
    if (!busySinceMap[sid]) setBusySinceMap(sid, Date.now())
  }
  const finishSubmission = (messageID: string) => {
    aborts.finish(messageID)
    const sid = pendingSubmissions.get(messageID)
    if (!sid) return
    pendingSubmissions.delete(messageID)
    submissionBytes.delete(messageID)
    const count = submissionMap[sid] ?? 0
    if (count > 1) {
      setSubmissionMap(sid, count - 1)
      return
    }
    setSubmissionMap(
      produce((map) => {
        delete map[sid]
      }),
    )
    if ((statusMap[sid] ?? idle).type !== "idle") return
    setBusySinceMap(
      produce((map) => {
        delete map[sid]
      }),
    )
  }
  const confirmSubmissions = (sid: string) => {
    for (const [id, scope] of pendingSubmissions) {
      if (scope !== sid) continue
      aborts.finish(id)
      pendingSubmissions.delete(id)
      submissionBytes.delete(id)
    }
    setSubmissionMap(
      produce((map) => {
        delete map[sid]
      }),
    )
  }

  // Store for sessions, messages, parts, todos, modelSelections, agentSelections
  const [store, setStore] = createStore<SessionStore>({
    sessions: {},
    messages: {},
    parts: {},
    toolParts: {},
    todos: {},
    modelSelections: {},
    sessionOverrides: {},
    agentSelections: {},
    variantSelections: {},
    recentModels: [],
    favoriteModels: [],
    modelUsage: {},
  })
  const [modelUsageReady, setModelUsageReady] = createSignal(false)
  let modelUsageQueued = false

  function refreshModelUsage() {
    const sessionID = currentSessionID()
    if (!sessionID || sessionID.startsWith("cloud:")) return
    const requestID = crypto.randomUUID()
    setStore("modelUsage", sessionID, { requestID, data: store.modelUsage[sessionID]?.data })
    vscode.postMessage({ type: "requestSessionModelUsage", sessionID, requestID })
  }

  function queueModelUsageRefresh() {
    if (modelUsageQueued) return
    modelUsageQueued = true
    queueMicrotask(() => {
      modelUsageQueued = false
      refreshModelUsage()
    })
  }

  // Per-session agent selection
  const selectedAgentName = createMemo<string>(() => {
    const sessionID = currentSessionID()
    if (sessionID) {
      return store.agentSelections[sessionID] ?? defaultAgent()
    }
    return pendingAgentSelection() ?? defaultAgent()
  })

  function agentForScope(sessionID?: string) {
    if (sessionID) return store.agentSelections[sessionID] ?? defaultAgent()
    return selectedAgentName()
  }
  const agentDrafts = createDraftAgentSeed({
    selections: () => store.agentSelections,
    pending: pendingAgentSelection,
    active: (draft) => !!submissionMap[draft],
    set: (draft, agent) => setStore("agentSelections", draft, agent),
    drop: (draft) =>
      setStore(
        "agentSelections",
        produce((agents) => void delete agents[draft]),
      ),
  })
  const agentNames = createMemo(() => new Set(agents().map((agent) => agent.name)))

  const { pendingCloudPrune, prune: pruneCloudOrphans } = createCloudPrune((m) => setStore("parts", produce(m)), {
    remove(id) {
      stash.remove(id)
      enforceHistoryBudget({ part: id })
    },
  })

  /** Per-mode model from config (e.g. config.agent.code.model). */
  function getModeModel(agentName: string): ModelSelection | null {
    return parseModelString(config().agent?.[agentName]?.model)
  }

  /** Global default model from config (config.model). */
  function getGlobalModel(): ModelSelection | null {
    return parseModelString(config().model) ?? provider.defaultSelection()
  }

  function resolveModel(
    agentName: string,
    override?: ModelSelection | null,
    remembered?: ModelSelection | null,
  ): ModelSelection | null {
    return resolveModelSelection({
      providers: provider.providers(),
      connected: provider.connected(),
      override,
      mode: remembered ?? getModeModel(agentName),
      global: getGlobalModel(),
      recent: store.recentModels,
      fallback: null,
    })
  }

  // Keep model selection in sync with provider/mode default until the user
  // explicitly overrides it.
  createEffect(() => {
    const agentName = selectedAgentName()
    if (userSetAgents()[agentName]) return
    const sel = resolveModel(agentName)
    setStore("modelSelections", agentName, sel)
  })

  const currentSelected = createMemo<ModelSelection | null>(() => {
    const sid = currentSessionID()
    if (sid) {
      const session = store.sessionOverrides[sid]
      if (session) {
        const agentName = agentForScope(sid)
        return resolveModel(agentName, session, store.modelSelections[agentName])
      }
    }
    const agentName = selectedAgentName()
    return resolveModel(agentName, store.modelSelections[agentName])
  })

  // Precedence: scoped override > per-agent global/default > config/default.
  function selected(sessionID?: string): ModelSelection | null {
    if (!sessionID) return currentSelected()
    const session = store.sessionOverrides[sessionID]
    if (session) {
      const agentName = agentForScope(sessionID)
      return resolveModel(agentName, session, store.modelSelections[agentName])
    }
    const agentName = agentForScope(sessionID)
    return resolveModel(agentName, store.modelSelections[agentName])
  }

  function pushRecent(selection: ModelSelection) {
    const key = `${selection.providerID}/${selection.modelID}`
    const filtered = store.recentModels.filter((r) => `${r.providerID}/${r.modelID}` !== key)
    const updated = [selection, ...filtered].slice(0, RECENT_LIMIT)
    setStore("recentModels", updated)
    vscode.postMessage({ type: "persistRecents", recents: updated })
  }

  function applyModel(agentName: string, selection: ModelSelection, sessionID?: string) {
    pushRecent(selection)
    if (sessionID) {
      setStore("sessionOverrides", sessionID, selection)
      return
    }
    // Always remember the per-mode model choice so switching modes restores
    // the last-used model (mirrors CLI TUI's model.json behavior).
    setUserSetAgents((prev) => ({ ...prev, [agentName]: true }))
    setStore("modelSelections", agentName, selection)
    // Persist to model.json via the extension host
    vscode.postMessage({
      type: "persistModelSelection",
      agent: agentName,
      providerID: selection.providerID,
      modelID: selection.modelID,
    })
  }

  function selectModel(providerID: string, modelID: string, sessionID?: string) {
    const sid = sessionID ?? currentSessionID()
    applyModel(agentForScope(sid), { providerID, modelID }, sid)
    if (sid) {
      hideErrors(sid)
    }
  }

  function selectChipMateModel(modelID?: string, agent?: string) {
    if (!modelID && !agent) return
    setPendingChipMateModel({ ...(modelID && { modelID }), ...(agent && { agent }), after: catalog() })
    if (modelID) vscode.postMessage({ type: "requestProviders" })
  }

  const unsubChipMateModel = vscode.onMessage((message: ExtensionMessage) => {
    if (message.type === "providersLoaded") {
      setCatalog((value) => value + 1)
      return
    }
    if (message.type === "selectChipMateModel") selectChipMateModel(message.modelID, message.agent)
  })
  onCleanup(unsubChipMateModel)

  createEffect(() => {
    const pending = pendingChipMateModel()
    if (!pending || agents().length === 0 || (pending.modelID && catalog() <= pending.after)) return
    setPendingChipMateModel(null)
    if (pending.modelID && !provider.providers()[CHIPMATE_PROVIDER_ID]?.models[pending.modelID]) {
      console.warn("[ChipMate New] Ignoring unavailable ChipMate catalog model:", pending.modelID)
      return
    }
    if (pending.agent && !agentNames().has(pending.agent)) {
      console.warn("[ChipMate New] Ignoring unavailable ChipMate agent:", pending.agent)
      return
    }
    if (pending.agent) selectAgent(pending.agent)
    if (pending.modelID) selectModel(CHIPMATE_PROVIDER_ID, pending.modelID)
  })

  function promptAgent(sessionID?: string) {
    const name = agentForScope(sessionID)
    return name !== defaultAgent() ? name : undefined
  }

  function hideErrors(sid: string) {
    const ids = errorIDs(store.messages[sid] ?? [])
    if (ids.length === 0) return
    setHiddenErrors((prev) => {
      const next = new Set(prev)
      for (const id of ids) next.add(id)
      return next
    })
  }

  function clearModeModelSelection(agentName: string, persist = false) {
    setUserSetAgents((prev) => {
      const next = { ...prev }
      delete next[agentName]
      return next
    })
    setStore(
      "modelSelections",
      produce((selections) => {
        delete selections[agentName]
      }),
    )
    if (persist) vscode.postMessage({ type: "clearModelSelection", agent: agentName })
  }

  function shouldClearModeModelSelection(agentName: string) {
    return getModeModel(agentName) !== null && userSetAgents()[agentName] === true
  }

  function clearHiddenErrors(ids: string[]) {
    if (ids.length === 0) return
    setHiddenErrors((prev) => {
      const next = new Set(prev)
      for (const id of ids) next.delete(id)
      if (next.size === prev.size) return prev
      return next
    })
  }

  function configModel(sessionID?: string): ModelSelection | null {
    const agentName = agentForScope(sessionID)
    return resolveModel(agentName)
  }

  /** True when the active model differs from what the config dictates. */
  function hasModelOverride(sessionID?: string) {
    const sel = selected(sessionID)
    const cfg = configModel(sessionID)
    if (!sel || !cfg) return false
    return sel.providerID !== cfg.providerID || sel.modelID !== cfg.modelID
  }

  /** Clear the per-mode model override, falling back to config default. */
  function clearModelOverride(sessionID?: string) {
    const sid = sessionID ?? currentSessionID()
    const agentName = sid ? agentForScope(sid) : selectedAgentName()
    // Always clear the persisted per-mode model selection so the user's
    // configured (or fallback) model becomes effective, not the last manual pick.
    clearModeModelSelection(agentName, true)
    if (sid) {
      setStore(
        "sessionOverrides",
        produce((overrides) => {
          delete overrides[sid]
        }),
      )
      hideErrors(sid)
    }
  }

  // Handle agentsLoaded immediately (not in onMount) so we never miss
  // the initial push that arrives before the DOM mounts. This mirrors the
  // pattern used by ProviderProvider for providersLoaded.
  const unsubAgents = vscode.onMessage((message: ExtensionMessage) => {
    if (message.type !== "agentsLoaded") {
      return
    }
    setAgents(message.agents)
    setAllAgents(message.allAgents ?? message.agents)
    setDefaultAgent(message.defaultAgent)

    const names = new Set(message.agents.map((a) => a.name))

    // Reset pending selection if the agent no longer exists (e.g. after org switch)
    const pending = pendingAgentSelection()
    if (!pending || !names.has(pending)) {
      setPendingAgentSelection(message.defaultAgent)
    }

    // Clear per-session selections that reference a mode no longer available
    setStore(
      "agentSelections",
      produce((selections) => {
        for (const sid of Object.keys(selections)) {
          if (selections[sid] && !names.has(selections[sid]!)) delete selections[sid]
        }
      }),
    )

    // Rescan already-loaded message history so sessions whose messagesLoaded
    // arrived before agentsLoaded (and therefore got no agent selection) are
    // backfilled now that we know the valid agent names.
    batch(() => {
      for (const [sid, msgs] of Object.entries(store.messages)) {
        recoverPrefs(sid, msgs, names)
      }
    })
  })

  // 后端尚未就绪时，由 extensionDataReady 触发补读。
  vscode.postMessage({ type: "requestAgents" })

  // Skills loaded from the CLI backend
  const unsubSkills = vscode.onMessage((message: ExtensionMessage) => {
    if (message.type === "skillsLoaded") {
      setSkills(message.skills)
      return
    }
    if (message.type === "skillRemoveProgress") {
      setSkillRemoveState({ requestId: message.requestId, phase: message.phase })
      return
    }
    if (message.type === "skillRemoveResult") {
      setSkillRemoveState({ requestId: message.requestId, success: message.success, error: message.error })
    }
  })

  const refreshSkills = () => {
    vscode.postMessage({ type: "requestSkills" })
  }

  const removeSkill = (skill: SkillInfo) => {
    if (!skill.removeToken || !skill.scope) return undefined
    const requestId = crypto.randomUUID()
    setSkillRemoveState({ requestId, phase: "validating" })
    vscode.postMessage({
      type: "removeLocalSkill",
      requestId,
      targetToken: skill.removeToken,
      skillId: skill.name
        .trim()
        .toLowerCase()
        .replace(/[^a-z0-9._-]+/g, "-")
        .replace(/^-+|-+$/g, ""),
      scope: skill.scope,
    })
    return requestId
  }

  const prompts = reconcilePendingPrompts({ permissions, questions, permissionResolved: handlePermissionResolved, questionResolved: handleQuestionResolved })
  const unsubPermissions = vscode.onMessage((message: ExtensionMessage) => {
    prompts.handle(message)
    switch (message.type) {
      case "permissionRequest":
        handlePermissionRequest(message.permission)
        break
      case "permissionResolved":
        handlePermissionResolved(message.permissionID)
        break
      case "permissionError":
        handlePermissionError(message.permissionID, message.stale)
        break
    }
  })
  onCleanup(unsubPermissions)

  // MCP status loaded from CLI backend
  const unsubMcpStatus = vscode.onMessage((message: ExtensionMessage) => {
    if (message.type === "mcpStatusLoaded") {
      setMcpStatus(message.status)
      setMcpLoading(null)
    }
  })

  if (mcpRequested) refreshMcpStatus()

  const fallback = setTimeout(() => {
    if (agents().length === 0) vscode.postMessage({ type: "requestAgents" })
    if (mcpRequested && Object.keys(mcpStatus()).length === 0) refreshMcpStatus()
  }, 3000)

  const unsubReady = vscode.onMessage((message: ExtensionMessage) => {
    if (message.type !== "extensionDataReady") return
    unsubReady()
    clearTimeout(fallback)
    if (agents().length === 0) vscode.postMessage({ type: "requestAgents" })
    if (mcpRequested && Object.keys(mcpStatus()).length === 0) refreshMcpStatus()
  })

  onCleanup(() => {
    unsubAgents()
    unsubSkills()
    unsubMcpStatus()
    unsubReady()
    clearTimeout(fallback)
  })

  const variantList = (sessionID?: string) => {
    const sel = selected(sessionID)
    if (!sel) return []
    const model = provider.findModel(sel)
    if (!model?.variants) return []
    return Object.keys(model.variants)
  }

  const currentVariant = (sessionID?: string) => {
    const sid = sessionID ?? currentSessionID()
    const sel = selected(sid)
    if (!sel) return undefined
    const list = variantList(sid)
    if (list.length === 0) return undefined
    return getVariant(store.variantSelections, sel, list, agentForScope(sid), sid)
  }

  const selectVariant = (value: string, sessionID?: string) => {
    const sid = sessionID ?? currentSessionID()
    const sel = selected(sid)
    if (!sel) return
    const key = variantKey(sel, agentForScope(sid), sid)
    setStore("variantSelections", key, value)
    if (!sid) vscode.postMessage({ type: "persistVariant", key, value })
  }

  // Load persisted variants from extension globalState
  const unsubVariants = vscode.onMessage((message: ExtensionMessage) => {
    if (message.type !== "variantsLoaded") return
    for (const [k, v] of Object.entries(message.variants)) {
      if (k.startsWith("session/")) continue
      setStore("variantSelections", k, v)
    }
  })

  vscode.postMessage({ type: "requestVariants" })

  onCleanup(unsubVariants)

  // Load persisted per-mode model selections from model.json via extension host.
  // Uses replace semantics so a reset (empty payload) clears old entries.
  const unsubSelections = vscode.onMessage((message: ExtensionMessage) => {
    if (message.type !== "modelSelectionsLoaded") return
    setStore("modelSelections", reconcile(message.selections))
    const flags: Record<string, boolean> = {}
    for (const name of Object.keys(message.selections)) {
      flags[name] = true
    }
    setUserSetAgents(flags)
  })
  vscode.postMessage({ type: "requestModelSelections" })
  onCleanup(unsubSelections)

  // Load persisted recent models from extension globalState
  const unsubRecents = vscode.onMessage((message: ExtensionMessage) => {
    if (message.type !== "recentsLoaded") return
    setStore("recentModels", message.recents)
  })
  vscode.postMessage({ type: "requestRecents" })
  onCleanup(unsubRecents)

  // Load persisted favorite models from extension globalState
  const unsubFavorites = vscode.onMessage((message: ExtensionMessage) => {
    if (message.type !== "favoritesLoaded") return
    setStore("favoriteModels", message.favorites)
  })
  vscode.postMessage({ type: "requestFavorites" })
  onCleanup(unsubFavorites)

  // Clear model overrides that match the previous config model (not intentional user overrides).
  // When config.model changes, old overrides that were just default values should be cleared
  // so sessions fall through to resolveModel() and pick up the new config model.
  const [lastConfigModel, setLastConfigModel] = createSignal<ModelSelection | null>(getGlobalModel())
  createEffect(() => {
    const newConfigModel = getGlobalModel()
    const oldConfigModel = untrack(() => lastConfigModel())
    if (oldConfigModel) {
      if (newConfigModel) {
        const modelChanged =
          oldConfigModel.providerID !== newConfigModel.providerID || oldConfigModel.modelID !== newConfigModel.modelID
        if (modelChanged) {
          setStore(
            "sessionOverrides",
            produce((overrides) => {
              for (const sid of Object.keys(overrides)) {
                const override = overrides[sid]
                if (
                  override &&
                  override.providerID === oldConfigModel.providerID &&
                  override.modelID === oldConfigModel.modelID
                ) {
                  delete overrides[sid]
                }
              }
            }),
          )
        }
      } else {
        setStore(
          "sessionOverrides",
          produce((overrides) => {
            for (const sid of Object.keys(overrides)) {
              const override = overrides[sid]
              if (
                override &&
                override.providerID === oldConfigModel.providerID &&
                override.modelID === oldConfigModel.modelID
              ) {
                delete overrides[sid]
              }
            }
          }),
        )
      }
    }
    setLastConfigModel(newConfigModel)
  })

  function handleError(message: Extract<ExtensionMessage, { type: "error" }>) {
    if (!message.sessionID || message.sessionID === currentSessionID()) setLoading(false)
    if (message.sessionID) patchPage(message.sessionID, { loadingInitial: false, loadingOlder: false })
  }

  function toggleFavorite(providerID: string, modelID: string) {
    const key = `${providerID}/${modelID}`
    const idx = store.favoriteModels.findIndex((f) => `${f.providerID}/${f.modelID}` === key)
    const updated =
      idx >= 0 ? store.favoriteModels.filter((_, i) => i !== idx) : [...store.favoriteModels, { providerID, modelID }]
    const action = idx >= 0 ? "remove" : "add"
    setStore("favoriteModels", updated)
    vscode.postMessage({ type: "toggleFavorite", action, providerID, modelID })
  }

  function handleStreamMessage(message: ExtensionMessage): boolean {
    if (message.type === "partUpdated") {
      handlePartUpdated(message.sessionID, message.messageID, message.part, message.delta)
      return true
    }

    if (message.type === "partsUpdated") {
      batch(() => {
        for (const update of message.updates) {
          handlePartUpdated(update.sessionID, update.messageID, update.part, update.delta)
        }
      })
      return true
    }

    if (message.type === "partRemoved") {
      handlePartRemoved(message.sessionID, message.messageID, message.partID)
      return true
    }

    return false
  }

  function handleModelUsageMessage(message: ExtensionMessage): boolean {
    if (message.type !== "sessionModelUsageLoaded") return false
    const state = store.modelUsage[message.sessionID]
    if (state?.requestID === message.requestID) {
      setStore("modelUsage", message.sessionID, { requestID: message.requestID, data: message.data })
    }
    return true
  }

  function refreshModelUsageForMessage(message: ExtensionMessage) {
    if (message.type === "sessionModelUsageChanged") {
      if (modelUsageRelated(message.sessionID)) queueModelUsageRefresh()
      return
    }
    if (message.type === "partUpdated") {
      if (message.part.type === "step-finish" && modelUsageRelated(message.sessionID)) queueModelUsageRefresh()
      return
    }
    if (message.type === "partsUpdated") {
      if (message.updates.some((item) => item.part.type === "step-finish" && modelUsageRelated(item.sessionID))) {
        queueModelUsageRefresh()
      }
      return
    }
    if (message.type === "partRemoved" || message.type === "messageRemoved" || message.type === "sessionDeleted") {
      if (modelUsageRelated(message.sessionID, store.sessions[message.sessionID]?.parentID)) queueModelUsageRefresh()
      return
    }
    if (message.type === "sessionCreated" && modelUsageRelated(message.session.id, message.session.parentID)) {
      queueModelUsageRefresh()
      return
    }
    if (message.type === "extensionDataReady") queueModelUsageRefresh()
  }

  function handleSessionError(message: Extract<ExtensionMessage, { type: "sessionError" }>) {
    const sid = message.sessionID ?? currentSessionID()
    const error = sessionErrorMessage(message, sid, store.messages[sid ?? ""] ?? [], queueMap[sid ?? ""]?.active)
    if (error) handleMessageCreated(error)
  }

  function handleExtensionMessage(message: ExtensionMessage): void {
    prediction.handle(message)
    // Route suggestion messages (extracted to stay within complexity limit)
    routeSuggestionMessage(message)
    if (handleModelUsageMessage(message)) return
    refreshModelUsageForMessage(message)
    if (handleStreamMessage(message)) return
    handleCommandCompletion(message)
    cah.handleMessage(message)
    switch (message.type) {
      case "sessionCreated":
        handleSessionCreated(message.session, message.draftID)
        break

      case "messagesLoaded":
        handleMessagesLoaded(message.sessionID, message.messages, {
          mode: message.mode,
          cursor: message.cursor,
          hasMore: message.hasMore,
          since: message.since,
          windowed: message.windowed,
          generation: message.generation,
        })
        break

      case "messageCreated":
        handleMessageCreated(message.message)
        break

      case "sessionStatus":
        handleSessionStatus(message.sessionID, message.status, message.attempt, message.message, message.next)
        break

      case "sessionQueue":
        if (message.revision !== undefined && (queueMap[message.sessionID]?.revision ?? -1) >= message.revision) break
        setQueueMap(message.sessionID, {
          queued: [...message.queued],
          active: message.active,
          revision: message.revision,
        })
        if (closedSessions.has(message.sessionID)) releaseSessionCache(message.sessionID)
        break

      case "sessionTurnClosed":
        setCloseMap(message.sessionID, message.reason)
        break

      case "todoUpdated":
        handleTodoUpdated(message.sessionID, message.items)
        break

      case "questionRequest":
        handleQuestionRequest(message.question)
        break

      case "questionResolved":
        handleQuestionResolved(message.requestID)
        break

      case "questionError":
        handleQuestionError(message.requestID)
        break

      case "clearPendingPrompts":
        setPermissions([])
        setQuestions([])
        setSuggestions([])
        setRespondingPermissions(new Set<string>())
        setSuggestionErrors(new Set<string>())
        setRespondingSuggestions(new Set<string>())
        break

      case "sessionsLoaded":
        handleSessionsLoaded(message)
        break

      case "sessionUpdated":
        handleSessionUpdated(message.session)
        break

      case "sessionDeleted":
        handleSessionDeleted(message.sessionID)
        break

      case "messageRemoved":
        handleMessageRemoved(message.sessionID, message.messageID)
        break

      case "sessionError":
        handleSessionError(message)
        break

      case "error":
        handleError(message)
        break

      case "sendMessageFailed":
        handleSendMessageFailed(message as unknown as SendMessageFailedMessage)
        break

      case "cloudSessionDataLoaded":
        handleCloudSessionDataLoaded(message.cloudSessionId, message.title, message.messages)
        break

      case "cloudSessionImported":
        handleCloudSessionImported(message.cloudSessionId, message.session)
        break

      case "cloudSessionImportFailed": {
        const failedKey = `cloud:${message.cloudSessionId}`
        pruneCloudOrphans(failedKey)
        enforceHistoryBudget({ session: failedKey })
        setStore(
          "sessions",
          produce((sessions) => {
            delete sessions[failedKey]
          }),
        )
        setStore(
          "messages",
          produce((messages) => {
            delete messages[failedKey]
          }),
        )
        setStore(
          "toolParts",
          produce((toolParts) => {
            delete toolParts[failedKey]
          }),
        )
        // cloudPreviewId stores the raw cloud session id (see selectCloudSession),
        // not the synthetic "cloud:<id>" key used for session/draft ids.
        clearIfOn(cloudPreviewId, () => setLoading(false), message.cloudSessionId)
        clearIfOn(cloudPreviewId, () => setCloudPreviewId(null), message.cloudSessionId)
        clearIfOn(currentSessionID, () => setCurrentSessionID(undefined), failedKey)
        clearIfOn(draftSessionID, () => setDraftSessionID(undefined), failedKey)
        showToast({
          variant: "error",
          title: language.t("session.cloud.import.failed") ?? "Failed to import cloud session",
          description: message.error,
        })
        console.error("[ChipMate New] Cloud session import failed:", message.error)
        break
      }

      case "worktreeStatsLoaded":
        setWorktreeStats({ files: message.files, additions: message.additions, deletions: message.deletions })
        break
    }
  }

  // Handle messages from extension
  onMount(() => {
    const unsubscribe = vscode.onMessage((message) => {
      if (!historySurface.handle(message) && reads.accepts(message)) handleExtensionMessage(message)
    })
    setModelUsageReady(true)
    onCleanup(unsubscribe)
  })

  // Event handlers
  function handleSessionCreated(session: SessionInfo, draftID?: string) {
    freshSessions.add(session.id)
    if (draftID) aborts.move(draftID, session.id)
    batch(() => {
      setStore("sessions", session.id, session)

      if (draftID && submissionMap[draftID]) {
        const submissions = submissionMap[draftID]
        for (const [id, scope] of pendingSubmissions) {
          if (scope === draftID) pendingSubmissions.set(id, session.id)
        }
        setSubmissionMap(session.id, (count = 0) => count + submissions)
        setSubmissionMap(
          produce((map) => {
            delete map[draftID]
          }),
        )
        if (busySinceMap[draftID] && !busySinceMap[session.id]) {
          setBusySinceMap(session.id, busySinceMap[draftID])
        }
        setBusySinceMap(
          produce((map) => {
            delete map[draftID]
          }),
        )
      }

      const drafts = draftID ? store.messages[draftID] : undefined
      if (draftID && drafts?.length) {
        const current = store.messages[session.id] ?? []
        const ids = new Set(current.map((message) => message.id))
        const promoted = drafts
          .filter((message) => !ids.has(message.id))
          .map((message) => ({ ...message, sessionID: session.id }))
        setStore("messages", session.id, [...current, ...promoted])
        setStore(
          "messages",
          produce((messages) => {
            delete messages[draftID]
          }),
        )

        enforceHistoryBudget({ session: draftID })
        enforceHistoryBudget({ session: session.id })
        const pending = pendingOptimistic.get(draftID)
        if (pending) {
          const merged = pendingOptimistic.get(session.id) ?? new Set<string>()
          for (const id of pending) merged.add(id)
          pendingOptimistic.set(session.id, merged)
          pendingOptimistic.delete(draftID)
        }
        setLoaded((prev) => {
          if (prev.has(session.id)) return prev
          const next = new Set(prev)
          next.add(session.id)
          return next
        })
        patchPage(session.id, { initialLoaded: true, lastMutation: "append" })
        setPages(
          produce((state) => {
            delete state[draftID]
          }),
        )
      }

      // Only initialize messages if none exist yet — a cloud session import
      // (handleCloudSessionImported) may have already populated messages for
      // this session ID. The SSE session.created event can race with the
      // cloudSessionImported message, and wiping to [] causes a flash of
      // the empty/welcome screen.
      if (!store.messages[session.id]?.length) {
        setStore("messages", session.id, [])
      }
      if (!store.toolParts[session.id]) setStore("toolParts", session.id, [])

      const pendingAgent = draftID ? store.agentSelections[draftID] : pendingAgentSelection()
      const pendingModel = draftID ? store.sessionOverrides[draftID] : undefined
      if (draftID) {
        const entries = transferVariants(store.variantSelections, draftID, session.id)
        for (const [key, value] of Object.entries(entries)) {
          setStore("variantSelections", key, value)
          vscode.postMessage({ type: "persistVariant", key, value })
        }
        if (pendingAgent) setStore("agentSelections", session.id, pendingAgent)
        if (pendingModel) setStore("sessionOverrides", session.id, pendingModel)
        setStore(
          "agentSelections",
          produce((agents) => {
            delete agents[draftID]
          }),
        )
        setStore(
          "sessionOverrides",
          produce((models) => {
            delete models[draftID]
          }),
        )
        setStore(
          "variantSelections",
          produce((variants) => {
            for (const key of sessionVariantKeys(variants, draftID)) delete variants[key]
          }),
        )
        agentDrafts.promote(draftID)
      } else if (pendingAgent && !store.agentSelections[session.id]) {
        setStore("agentSelections", session.id, pendingAgent)
        setPendingAgentSelection(null)
      }
      const active = currentSessionID()
      const draft = draftSessionID()
      if (draftID && (draft === draftID || active === draftID)) {
        setCurrentSessionID(session.id)
        setDraftSessionID(session.id)
        setUserClearedSession(false)
      }
    })
  }

  function patchPage(sessionID: string, patch: Partial<MessagePageState>) {
    setPages(sessionID, { ...(pages[sessionID] ?? emptyPageState), ...patch })
  }

  function recoverPrefs(sessionID: string, messages: Message[], names = agentNames()) {
    const local = isColleagueCopy(sessionID) ? (store.sessions[sessionID]?.colleaguePreferences ?? {}) : undefined
    const prefs = resolveMessagePrefs(messages, names, local)
    if (prefs.agent && !store.agentSelections[sessionID]) setStore("agentSelections", sessionID, prefs.agent)
    if (prefs.model && !store.sessionOverrides[sessionID]) setStore("sessionOverrides", sessionID, prefs.model)
    if (prefs.model && prefs.variant) {
      const agent = prefs.agent ?? store.agentSelections[sessionID] ?? defaultAgent()
      const key = variantKey(prefs.model, agent, sessionID)
      if (!store.variantSelections[key]) setStore("variantSelections", key, prefs.variant)
    }
  }

  const live = createLiveHistory(id => queueMap[id], id => pendingOptimistic.get(id))

  function setTools(sessionID: string, tools: ToolPart[]) {
    setStore("toolParts", sessionID, reconcileSessionToolParts(tools))
  }

  function rebuildToolParts(sessionID: string, messages: Message[], parts?: Record<string, Part[]>) {
    const tools = buildSessionToolParts(
      messages,
      (msg) => parts?.[msg.id] ?? store.parts[msg.id] ?? stash.peek(msg.id) ?? msg.parts,
    )
    setTools(sessionID, tools)
  }

  function messageParts(messages: Message[]): Record<string, Part[]> {
    const parts: Record<string, Part[]> = {}
    for (const msg of messages) {
      if (msg.parts && msg.parts.length > 0) parts[msg.id] = msg.parts
    }
    return parts
  }

  function patchToolPart(sessionID: string | undefined, messageID: string, part: Part) {
    const sid = sessionID ?? part.sessionID
    if (!sid) return
    if (part.type !== "tool") return
    const tools = upsertSessionToolPart(store.toolParts[sid] ?? [], part, { id: messageID, sessionID: sid })
    setTools(sid, tools)
  }

  function dropToolPart(sessionID: string | undefined, partID: string) {
    if (!sessionID) return
    setTools(sessionID, removeSessionToolPart(store.toolParts[sessionID] ?? [], partID))
  }

  function dropMessageTools(sessionID: string, messageID: string) {
    setTools(sessionID, removeSessionToolPartsForMessage(store.toolParts[sessionID] ?? [], messageID))
  }

  const historySurface = createHistorySurface({ current: currentSessionID, sessions: () => Object.keys(store.messages), release: releaseSessionCache, select: selectSession, enforce: () => enforceHistoryBudget() })
  const historySource = {
    budget: historySurface.budget,
    messages: () => store.messages,
    parts: (id: string) => store.parts[id] ?? stash.peek(id) ?? [],
    protected: live.protected,
  }
  const enforceHistoryBudget = createHistoryBudget({
    ...historySource,
    orphans: () => store.parts,
    removeOrphans: (ids) => {
      for (const id of ids) {
        for (const part of store.parts[id] ?? []) if (part.sessionID) dropMessageTools(part.sessionID, id)
        stash.remove(id)
      }
      if (ids.length) setStore("parts", produce((parts) => { for (const id of ids) delete parts[id] }))
    },
    trim: (id, messages, removed, page) => {
      for (const message of removed) { stash.remove(message); compactions.remove(message) }
      clearHiddenErrors(removed)
      setStore("parts", produce((parts) => { for (const message of removed) delete parts[message] }))
      setStore("messages", id, messages)
      rebuildToolParts(id, messages)
      patchPage(id, page)
    },
  })

  function handleMessagesLoaded(
    sessionID: string,
    messages: Message[],
    input: { mode?: Exclude<MessageLoadMode, "focus">; cursor?: string; hasMore?: boolean; since?: number; generation?: number; windowed?: boolean } = {},
  ) {
    if ((input.generation ?? 0) !== (historyGenerations.get(sessionID) ?? 0)) return
    if (closedSessions.has(sessionID) && !retainSessionBody(sessionID)) return
    messages = messages.map((message) => ({ ...message, parts: message.parts && foldHistoryParts(message.parts) }))
    const mode = input.mode ?? "replace"
    live.recover(sessionID, messages, !!queueMap[sessionID]?.active || statusMap[sessionID]?.type === "busy")
    const reset = mode === "prepend"

    // Reconcile fast-path: if the tail matches local state shape-wise, every
    // message+part-count already agrees with the server. Skip the reactive
    // store churn entirely — virtualizer and rendering stay untouched.
    if (
      mode === "reconcile" &&
      sameReconcileShape(
        store.messages[sessionID] ?? [],
        messages,
        (message) => store.parts[message.id] ?? message.parts,
      )
    ) {
      const parts = messageParts(messages)
      for (const msg of messages) {
        if (store.parts[msg.id]) delete parts[msg.id]
      }
      rebuildToolParts(sessionID, messages, parts)
      patchPage(sessionID, { initialLoaded: true, lastMutation: "update" })
      return
    }

    batch(() => {
      setLoaded((prev) => {
        if (prev.has(sessionID)) return prev
        const next = new Set(prev)
        next.add(sessionID)
        return next
      })
      if (sessionID === currentSessionID()) setLoading(false)

      const current = store.messages[sessionID] ?? []
      const merged =
        mode === "prepend" || mode === "reconcile"
          ? mergeMessages(current, messages, mode)
          : live.include(sessionID, messages, current)
      const loadedParts: Record<string, Part[]> = {}
      // "replace" mode (session switch): assign directly — reconcile's O(n)
      // diff is unnecessary when the entire list is new, and its reactive
      // proxy creation for each message object dominated the trace (~900ms).
      // "prepend" / "reconcile": reconcile to preserve existing proxies.
      if (mode === "replace") {
        const retained = new Set(merged.map((message) => message.id))
        const removed = current.filter((message) => !retained.has(message.id)).map((message) => message.id)
        for (const id of removed) {
          stash.remove(id)
          compactions.remove(id)
        }
        clearHiddenErrors(removed)
        setStore("parts", produce((parts) => { for (const id of removed) delete parts[id] }))
        setStore("messages", sessionID, merged)
      } else {
        setStore("messages", sessionID, reconcile(merged, { key: "id" }))
      }

      for (const msg of messages) {
        const parts = msg.parts ?? []
        const activeParts = live.parts(msg, id => store.parts[id] ?? stash.peek(id))
        if (activeParts) {
          setStore("parts", msg.id, reconcile(activeParts, { key: "id" }))
          stash.remove(msg.id)
          continue
        }
        if (mode === "reconcile" && store.parts[msg.id]) {
          // Reconcile on a message already hydrated into the reactive store:
          // write parts directly so visible turns pick up server corrections,
          // but do not erase proven newer streamed text absent from a stale snapshot.
          const merged = mergeParts(store.parts[msg.id], parts, input.since ?? Number.POSITIVE_INFINITY)
          setStore("parts", msg.id, reconcile(merged, { key: "id" }))
          stash.remove(msg.id)
          continue
        }
        if (parts.length > 0) {
          loadedParts[msg.id] = parts
          // Stash parts outside the reactive store. They hydrate on demand
          // when the virtualizer renders the corresponding turn.
          stash.put(msg.id, parts)
          continue
        }
        if (mode === "reconcile") stash.remove(msg.id)
      }

      rebuildToolParts(sessionID, merged, loadedParts)

      // "reconcile" is a background tail refresh, not a page navigation —
      // preserve the existing pagination cursor/hasMore so "load earlier"
      // keeps working.
      if (mode === "reconcile") {
        patchPage(sessionID, { initialLoaded: true, lastMutation: "update" })
      } else {
        setPages(sessionID, {
          initialLoaded: true,
          loadingInitial: false,
          loadingOlder: false,
          before: input.cursor,
          hasMore: input.hasMore ?? Boolean(input.cursor),
          lastMutation: mode,
          windowed: input.windowed || (mode === "prepend" && pages[sessionID]?.windowed) || false,
        })
      }

      const revert = store.sessions[sessionID]?.revert ?? undefined
      if (revert) resetTodos(sessionID, revert)
      recoverPrefs(sessionID, merged)

      const cloudIDs = pendingCloudPrune.get(sessionID)
      if (cloudIDs?.size) {
        const live = new Set(messages.map((m) => m.id))
        setStore(
          "parts",
          produce((p) => {
            for (const id of cloudIDs) if (!live.has(id)) delete p[id]
          }),
        )
        for (const id of cloudIDs) {
          stash.remove(id)
          enforceHistoryBudget({ part: id })
        }
        pendingCloudPrune.delete(sessionID)
      }
    })
    enforceHistoryBudget({ session: sessionID, older: mode === "prepend" })
    if (reset) requestAnimationFrame(() => patchPage(sessionID, { lastMutation: undefined }))
  }

  function handleMessageCreated(message: Message) {
    if (closedSessions.has(message.sessionID) && !retainSessionBody(message.sessionID)) return
    live.remember(message)
    if (message.parts) message = { ...message, parts: foldHistoryParts(message.parts) }
    if (message.role === "assistant") clearSessionDraftDiscarded(message.sessionID)
    pendingOptimistic.get(message.sessionID)?.delete(message.id)
    // A file update can precede message confirmation. Retain those real parts.
    if (store.parts[message.id]?.some((part) => part.id.startsWith("optimistic:"))) {
      setStore("parts", message.id, confirmedParts(store.parts[message.id]!))
    }

    const current = store.messages[message.sessionID] ?? []
    const index = current.findIndex(item => item.id === message.id)
    const next = [...current]
    const position = index < 0 ? current.length : index
    next[position] = index < 0 ? message : { ...current[index], ...message }
    setStore("messages", message.sessionID, next)
    patchPage(message.sessionID, { initialLoaded: true, lastMutation: index < 0 ? "append" : "update" })

    recoverPrefs(message.sessionID, [message])

    if (message.parts && message.parts.length > 0) {
      stash.remove(message.id)
      setStore("parts", message.id, foldHistoryParts(message.parts))
    }
    rebuildToolParts(message.sessionID, store.messages[message.sessionID] ?? [])
    enforceHistoryBudget({ session: message.sessionID, message: store.messages[message.sessionID]![position]! })
  }

  function handleCommandCompletion(message: ExtensionMessage): void {
    if (message.type === "sessionCommandCompleted") finishSubmission(message.messageID)
    if (message.type !== "sessionSurface.submissionResolved") return
    const { messageID, key, result } = message
    if (result === "legacy-stop" || result === "stop-unavailable") {
      if (key.id !== (currentSessionID() ?? draftSessionID())) return
      const title = result === "legacy-stop" ? "prompt.submission.legacyStop" : "prompt.submission.stopUnavailable"
      showStopOptions(language.t(title), language.t("prompt.submission.stopAll"), key.kind === "session" ? () => {
        if (currentSessionID() === key.id && server.isConnected()) abortAll(key.id)
      } : undefined)
      return
    }
    if (!messageID) return
    if (result === "failed" && pendingOptimistic.get(key.id)?.delete(messageID)) {
      handleMessageRemoved(key.id, messageID)
    }
    if (result !== "saved") finishSubmission(messageID)
    if (result === "stopped" && (currentSessionID() ?? draftSessionID()) === key.id) {
      showToast({ variant: "default", title: language.t("prompt.submission.stopped") })
    }
  }

  function handlePartUpdated(
    sessionID: string | undefined,
    messageID: string | undefined,
    part: Part,
    delta?: PartDelta,
  ) {
    if (sessionID && closedSessions.has(sessionID) && !retainSessionBody(sessionID)) return
    // Get messageID from the part itself if not provided in the message
    const effectiveMessageID = messageID || part.messageID

    if (!effectiveMessageID) {
      console.warn("[ChipMate New] Part updated without messageID:", part.id, part.type)
      return
    }

    const originalPart = part
    part = foldHistoryPart(part)
    if (part !== originalPart) dropToolPart(sessionID ?? part.sessionID, part.id)
    if (part.type === "text" && part.metadata?.chipmateBody) delta = undefined
    enforceHistoryBudget({ part: effectiveMessageID })
    if (sessionID) patchPage(sessionID, { lastMutation: "update" })
    patchToolPart(sessionID, effectiveMessageID, part)

    // If the stash has parts for this message, hydrate them first so the
    // SSE update merges into the full part list rather than an empty array.
    const stashed = stash.peek(effectiveMessageID)
    if (stashed) {
      stash.remove(effectiveMessageID)
      setStore("parts", effectiveMessageID, stashed)
    }

    setStore(
      "parts",
      produce((parts) => {
        const current = parts[effectiveMessageID]
        if (!current || current[0]?.id.startsWith("optimistic:")) {
          parts[effectiveMessageID] = confirmedParts(current ?? [])
        }

        const existingIndex = parts[effectiveMessageID].findIndex((p) => p.id === part.id)

        if (existingIndex >= 0) {
          // Update existing part
          const existing = parts[effectiveMessageID][existingIndex]
          if (
            delta?.type === "text-delta" &&
            delta.textDelta &&
            (existing.type === "text" || existing.type === "reasoning")
          ) {
            // Append text delta to text or reasoning parts
            ;(existing as { text: string }).text += delta.textDelta
            parts[effectiveMessageID][existingIndex] = foldHistoryPart(existing)
          } else {
            // Preserve the proxy identity so Solid does not remount tool UI
            // during streaming updates and restart pending animations.
            const target = existing as unknown as Record<string, unknown>
            for (const key of Object.keys(target)) {
              if (!(key in part)) delete target[key]
            }
            Object.assign(existing, part)
          }
        } else {
          // Add new part
          parts[effectiveMessageID].push(part)
        }
        parts[effectiveMessageID] = foldHistoryParts(parts[effectiveMessageID])
      }),
    )
    const head = store.parts[effectiveMessageID]?.[0]
    if (head && isHistoryMessage(head) && (sessionID ?? part.sessionID))
      dropMessageTools((sessionID ?? part.sessionID)!, effectiveMessageID)
  }

  function handlePartRemoved(sessionID: string | undefined, messageID: string, partID: string) {
    if (sessionID) patchPage(sessionID, { lastMutation: "update" })
    dropToolPart(sessionID, partID)
    stash.removePart(messageID, partID)
    enforceHistoryBudget({ part: messageID })

    setStore(
      "parts",
      produce((parts) => {
        const list = parts[messageID]
        if (!list) return
        const idx = list.findIndex((p) => p.id === partID)
        if (idx < 0) return
        list.splice(idx, 1)
      }),
    )
  }

  function handleSessionStatus(
    sessionID: string,
    newStatus: SessionStatus,
    attempt?: number,
    message?: string,
    next?: number,
  ) {
    const shouldAbort = aborts.update(sessionID, newStatus)
    if (newStatus !== "retry") confirmSubmissions(sessionID)
    const prev = statusMap[sessionID] ?? { type: "idle" }
    const info: SessionStatusInfo =
      newStatus === "retry"
        ? { type: "retry", attempt: attempt ?? 0, message: message ?? "", next: next ?? 0 }
        : newStatus === "offline"
          ? { type: "offline", message: message ?? "" }
          : { type: newStatus }
    setStatusMap(sessionID, info)
    // Track busy start time and discard the previous turn's terminal state.
    if (prev.type === "idle" && newStatus !== "idle") {
      clearClose(sessionID)
      if (!busySinceMap[sessionID]) setBusySinceMap(sessionID, Date.now())
    }
    if (newStatus === "idle") {
      live.forget(sessionID)
      setBusySinceMap(
        produce((map) => {
          delete map[sessionID]
        }),
      )
      // Session is idle - any remaining pending optimistic IDs are either
      // already confirmed (messageCreated removed them) or orphaned (queued
      // callbacks were dropped on abort). Clean up the tracking set; the
      // messages themselves will be reconciled on the next messagesLoaded.
      pendingOptimistic.delete(sessionID)
    }
    if (newStatus === "idle" && closedSessions.has(sessionID)) releaseSessionCache(sessionID)
    if (shouldAbort) vscode.postMessage({ type: "abort", sessionID })
  }

  function handlePermissionRequest(permission: PermissionRequest) {
    if (aborts.has(permission.sessionID) || prompts.resolved(permission.id)) return
    setPermissions((prev) => upsertPermission(prev, permission))
  }

  function handlePermissionResolved(permissionID: string) {
    prompts.remember(permissionID)
    setPermissions((prev) => prev.filter((p) => p.id !== permissionID))
    setRespondingPermissions((prev) => {
      if (!prev.has(permissionID)) return prev
      const next = new Set(prev)
      next.delete(permissionID)
      return next
    })
  }

  function handlePermissionError(permissionID: string, stale?: boolean) {
    setRespondingPermissions((prev) => {
      if (!prev.has(permissionID)) return prev
      const next = new Set(prev)
      next.delete(permissionID)
      return next
    })
    if (stale) {
      setPermissions((prev) => prev.filter((p) => p.id !== permissionID))
      return
    }
    showToast({
      variant: "error",
      title: language.t("settings.permissions.toast.updateFailed.title"),
    })
  }

  function handleQuestionRequest(question: QuestionRequest) {
    if (aborts.has(question.sessionID) || prompts.resolved(question.id)) return
    setQuestions((prev) => {
      const idx = prev.findIndex((q) => q.id === question.id)
      if (idx === -1) return [...prev, question]
      const next = prev.slice()
      next[idx] = question
      return next
    })
  }

  function handleQuestionResolved(requestID: string) {
    prompts.remember(requestID)
    setQuestions((prev) => prev.filter((q) => q.id !== requestID))
    setQuestionErrors((prev) => {
      const next = new Set(prev)
      next.delete(requestID)
      return next
    })
  }

  function handleQuestionError(requestID: string) {
    setQuestionErrors((prev) => new Set(prev).add(requestID))
  }

  function handleSuggestionRequest(suggestion: SuggestionRequest) {
    setSuggestions((prev) => {
      const idx = prev.findIndex((item) => item.id === suggestion.id)
      if (idx === -1) return [...prev, suggestion]
      const next = prev.slice()
      next[idx] = suggestion
      return next
    })
  }

  function handleSuggestionResolved(requestID: string) {
    setSuggestions((prev) => prev.filter((item) => item.id !== requestID))
    setRespondingSuggestions((prev) => {
      if (!prev.has(requestID)) return prev
      const next = new Set(prev)
      next.delete(requestID)
      return next
    })
    setSuggestionErrors((prev) => {
      if (!prev.has(requestID)) return prev
      const next = new Set(prev)
      next.delete(requestID)
      return next
    })
  }

  function handleSuggestionError(requestID: string) {
    setRespondingSuggestions((prev) => {
      if (!prev.has(requestID)) return prev
      const next = new Set(prev)
      next.delete(requestID)
      return next
    })
    setSuggestionErrors((prev) => new Set(prev).add(requestID))
  }

  /**
   * Route suggestion-related extension messages.
   * Extracted from the main message handler to stay within the complexity limit.
   */
  function routeSuggestionMessage(message: ExtensionMessage) {
    switch (message.type) {
      case "suggestionRequest":
        handleSuggestionRequest(message.suggestion)
        break
      case "suggestionResolved":
        handleSuggestionResolved(message.requestID)
        break
      case "suggestionError":
        handleSuggestionError(message.requestID)
        break
    }
  }

  function handleSendMessageFailed(message: SendMessageFailedMessage) {
    if (message.messageID) ordinarySubmissions.delete(message.messageID)
    const sid = message.sessionID ?? message.draftID
    if (message.messageID) finishSubmission(message.messageID)
    if (!message.messageID && sid) aborts.clear(sid)
    if (sid && message.messageID) {
      pendingOptimistic.get(sid)?.delete(message.messageID)
      handleMessageRemoved(sid, message.messageID)
    }

    showToast({
      variant: "error",
      title: language.t("prompt.toast.promptSendFailed.title") ?? "Failed to send message",
      description: message.error,
    })

    if (!message.sessionID && message.draftID) {
      if (draftSessionID() !== message.draftID) agentDrafts.prune(message.draftID)
    }
  }

  function visibleToolParts(sessionID: string, messages: Message[]): ToolPart[] {
    const ids = new Set(messages.map((msg) => msg.id))
    return (store.toolParts[sessionID] ?? []).filter((part) => !part.messageID || ids.has(part.messageID))
  }

  /**
   * BFS walk over message parts to discover all session IDs in a session's
   * family tree (self + subagents + sub-subagents). Reads directly from the
   * store so it's reactive — automatically updates when new parts arrive.
   */
  function sessionIDs(rootID: string, source: (sessionID: string) => Message[]): Set<string> {
    const ids = new Set<string>([rootID])
    const queue = [rootID]
    while (queue.length > 0) {
      const sid = queue.pop()!
      for (const p of visibleToolParts(sid, source(sid))) {
        // Webview ToolState omits runtime metadata; task parts still carry it from the backend.
        const child = childID(
          p as {
            type: string
            tool?: string
            metadata?: { sessionId?: string }
            state?: { metadata?: { sessionId?: string } }
          },
        )
        if (child && !ids.has(child)) {
          ids.add(child)
          queue.push(child)
        }
      }
    }
    return ids
  }

  function sessionFamily(rootID: string): Set<string> {
    return sessionIDs(rootID, (sid) => store.messages[sid] ?? [])
  }

  function modelUsageRelated(sessionID: string, parentID?: string | null): boolean {
    const current = currentSessionID()
    if (!current) return false
    const ids = store.modelUsage[current]?.data?.sessionIDs
    if (ids?.includes(sessionID) || (!!parentID && ids?.includes(parentID))) return true
    const family = sessionFamily(current)
    if (family.has(sessionID) || (!!parentID && family.has(parentID))) return true
    return isSameSessionTree(current, sessionID, (id) => store.sessions[id], parentID)
  }

  function visibleFamily(rootID: string): Set<string> {
    return sessionIDs(rootID, visible)
  }

  createEffect(() => {
    if (!modelUsageReady() || !server.isConnected() || !currentSessionID()) return
    untrack(refreshModelUsage)
  })

  /** Return permissions scoped to the given session's family (self + subagents). */
  function scopedPermissions(sessionID: string | undefined): PermissionRequest[] {
    if (!sessionID) return []
    const family = sessionFamily(sessionID)
    return permissions().filter((p) => family.has(p.sessionID))
  }

  /** Return questions scoped to the given session's family (self + subagents). */
  function scopedQuestions(sessionID: string | undefined): QuestionRequest[] {
    if (!sessionID) return []
    const family = sessionFamily(sessionID)
    return questions().filter((q) => family.has(q.sessionID))
  }

  function scopedSuggestions(sessionID: string | undefined): SuggestionRequest[] {
    if (!sessionID) return []
    const family = sessionFamily(sessionID)
    return suggestions().filter((item) => family.has(item.sessionID))
  }

  function handleTodoUpdated(sessionID: string, items: TodoItem[]) {
    setStore("todos", sessionID, items)
  }

  function resetTodos(sessionID: string, revert?: NonNullable<SessionInfo["revert"]>) {
    const items = todoState({
      messages: store.messages[sessionID] ?? [],
      parts: (messageID) => store.parts[messageID] ?? stash.peek(messageID),
      revert,
    })
    setStore("todos", sessionID, items)
  }

  function handleSessionUpdated(session: SessionUpdate) {
    const changed = session.revert !== undefined
    const prev = store.sessions[session.id]?.revert
    const next = session.revert ?? undefined
    setStore("sessions", session.id, session)
    if (session.colleaguePreferences) recoverPrefs(session.id, [])
    if (!changed || (prev?.messageID === next?.messageID && prev?.partID === next?.partID)) return
    clearClose(session.id)
    resetTodos(session.id, next)
  }

  function handleSessionsLoaded(message: Extract<ExtensionMessage, { type: "sessionsLoaded" }>) {
    const { sessions: loaded, preserveSessionIds: preserve, partial } = message
    const ids = new Set(loaded.map((s) => s.id))
    for (const id of ids) freshSessions.delete(id)
    const kept = new Set([...(preserve ?? []), ...freshSessions])
    batch(() => {
      // Reconcile: remove sessions not in the loaded list to prevent stale
      // entries from other projects accumulating in the store.
      // Sessions whose worktree directories failed to list are preserved —
      // their absence is transient, not a real deletion.
      setStore(
        "sessions",
        produce((sessions) => {
          for (const id of Object.keys(sessions)) {
            if (partial || id.startsWith("cloud:")) continue
            if (kept?.has(id)) continue
            if (!ids.has(id)) delete sessions[id]
          }
        }),
      )
      for (const s of loaded) {
        setStore("sessions", s.id, s)
        if (s.colleaguePreferences) recoverPrefs(s.id, [])
      }
      if (!partial) setSessionInventory([...ids, ...(preserve ?? [])])
    })
  }

  // 仅释放可从磁盘重新取得的正文；草稿、审批、队列及会话元数据保留。
  function retainSessionBody(id: string) {
    return (historySurface.visible() && currentSessionID() === id) || isSubmitting(id) ||
      (statusMap[id] !== undefined && statusMap[id].type !== "idle") ||
      Boolean(queueMap[id]?.active || queueMap[id]?.queued.length) ||
      Boolean(pendingOptimistic.get(id)?.size)
  }

  function releaseSessionCache(id: string) {
    closedSessions.add(id)
    if (retainSessionBody(id)) return
    live.forget(id)
    const generation = (historyGenerations.get(id) ?? 0) + 1
    historyGenerations.set(id, generation)
    vscode.postMessage({ type: "releaseSessionCache", sessionID: id, generation })
    const ids = [...new Set([...(store.messages[id] ?? []).map((message) => message.id), ...Object.keys(store.parts).filter((message) => store.parts[message]?.some((part) => part.sessionID === id))])]
    enforceHistoryBudget({ session: id })
    for (const message of ids) {
      enforceHistoryBudget({ part: message })
      stash.remove(message)
      compactions.remove(message)
    }
    clearHiddenErrors(ids)
    pendingCloudPrune.delete(id)
    batch(() => {
      setStore(produce((state) => {
        delete state.messages[id]
        delete state.toolParts[id]
        for (const message of ids) delete state.parts[message]
      }))
      setPages(produce((state) => { delete state[id] }))
      setLoaded((previous) => {
        const next = new Set(previous)
        next.delete(id)
        return next
      })
    })
  }

  function handleSessionDeleted(sessionID: string) {
    live.forget(sessionID)
    pendingOptimistic.delete(sessionID)
    freshSessions.delete(sessionID)
    aborts.clear(sessionID)
    confirmSubmissions(sessionID)
    batch(() => {
      // Collect message IDs so we can clean up their parts (store + stash)
      const msgs = store.messages[sessionID] ?? []
      const msgIds = msgs.map((m) => m.id)
      for (const id of msgIds) {
        stash.remove(id)
        compactions.remove(id)
      }
      clearHiddenErrors(msgIds)

      setStore(
        produce((s) => {
          delete s.sessions[sessionID]
          delete s.messages[sessionID]
          for (const id of msgIds) delete s.parts[id]
          delete s.toolParts[sessionID]
          delete s.todos[sessionID]
          for (const [id, state] of Object.entries(s.modelUsage)) {
            if (id === sessionID || state.data?.sessionIDs.includes(sessionID)) delete s.modelUsage[id]
          }
          delete s.agentSelections[sessionID]
          delete s.sessionOverrides[sessionID]
          for (const key of sessionVariantKeys(s.variantSelections, sessionID)) delete s.variantSelections[key]
        }),
      )
      // prettier-ignore
      setPages(produce((map) => { delete map[sessionID] }))
      // Clean up pending questions/errors for the deleted session
      const deleted = questions()
        .filter((q) => q.sessionID === sessionID)
        .map((q) => q.id)
      if (deleted.length > 0) {
        setQuestions((prev) => prev.filter((q) => q.sessionID !== sessionID))
        setQuestionErrors((prev) => dropSet(prev, deleted))
      }
      const gone = suggestions()
        .filter((item) => item.sessionID === sessionID)
        .map((item) => item.id)
      if (gone.length > 0) {
        setSuggestions((prev) => prev.filter((item) => item.sessionID !== sessionID))
        setSuggestionErrors((prev) => dropSet(prev, gone))
        setRespondingSuggestions((prev) => dropSet(prev, gone))
      }
      const staleResponding = permissions()
        .filter((p) => p.sessionID === sessionID)
        .map((p) => p.id)
      setPermissions((prev) => removeSessionPermissions(prev, sessionID))
      if (staleResponding.length > 0) {
        setRespondingPermissions((prev) => dropSet(prev, staleResponding))
      }
      // prettier-ignore
      setLoaded((prev) => { if (!prev.has(sessionID)) return prev; const next = new Set(prev); next.delete(sessionID); return next })
      // prettier-ignore
      setStatusMap(produce((map) => { delete map[sessionID] }))
      clearClose(sessionID)
      // prettier-ignore
      setBusySinceMap(produce((map) => { delete map[sessionID] }))
      if (currentSessionID() === sessionID) {
        setCurrentSessionID(undefined)
        setLoading(false)
      }
      // prettier-ignore
      if (draftSessionID() === sessionID) { setDraftSessionID(undefined) }
    })
    enforceHistoryBudget({ session: sessionID })
    deleteDraftsForSession(sessionID)
    pruneCloudOrphans(sessionID)
  }

  // Splices the message from the store and deletes its parts.
  function handleMessageRemoved(sessionID: string, messageID: string) {
    stash.remove(messageID)
    compactions.remove(messageID)
    batch(() => {
      setStore("messages", sessionID, (messages = []) => messages.filter(item => item.id !== messageID))
      setStore("parts", produce(parts => { delete parts[messageID] }))
      dropMessageTools(sessionID, messageID)
      clearHiddenErrors([messageID])
    })
    enforceHistoryBudget({ session: sessionID, removed: messageID })
  }

  function handleCloudSessionDataLoaded(cloudSessionId: string, title: string, messages: Message[]) {
    if (cloudPreviewId() !== cloudSessionId) return
    reads.clearFocus()
    const key = `cloud:${cloudSessionId}`
    pendingCloudPrune.set(key, new Set(messages.map((m) => m.id)))
    batch(() => {
      setLoaded((prev) => {
        if (prev.has(key)) return prev
        const next = new Set(prev)
        next.add(key)
        return next
      })
      setStore("sessions", key, {
        id: key,
        title,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      })
      patchPage(key, { initialLoaded: true, hasMore: false, lastMutation: "replace" })
      setStore("messages", key, messages)
      enforceHistoryBudget({ session: key })
      for (const msg of messages) {
        if (msg.parts && msg.parts.length > 0) {
          setStore("parts", msg.id, msg.parts)
        }
      }
      rebuildToolParts(key, messages)
      setCurrentSessionID(key)
      setLoading(false)
    })
  }

  function handleCloudSessionImported(cloudSessionId: string, session: SessionInfo) {
    freshSessions.add(session.id)
    const cloudKey = `cloud:${cloudSessionId}`
    const cloudMessages = store.messages[cloudKey] ?? []
    const active = cloudPreviewId() === cloudSessionId && currentSessionID() === cloudKey
    batch(() => {
      setLoaded((prev) => {
        const next = new Set(prev)
        next.add(session.id)
        next.delete(cloudKey)
        return next
      })
      setStore("sessions", session.id, session)

      const pendingAgent = pendingAgentSelection()
      if (pendingAgent && !store.agentSelections[session.id]) {
        setStore("agentSelections", session.id, pendingAgent)
      }

      // Carry over cloud messages so there's no loading flash
      setStore("messages", session.id, cloudMessages)
      rebuildToolParts(session.id, cloudMessages)

      if (active) {
        setCloudPreviewId(null)
        setCurrentSessionID(session.id)
        setDraftSessionID(session.id)
        setUserClearedSession(false)
      }

      setStore(
        "sessions",
        produce((sessions) => {
          delete sessions[cloudKey]
        }),
      )
      setStore(
        "messages",
        produce((messages) => {
          delete messages[cloudKey]
        }),
      )
      setStore(
        "toolParts",
        produce((parts) => {
          delete parts[cloudKey]
        }),
      )
    })
    enforceHistoryBudget({ session: cloudKey })
    enforceHistoryBudget({ session: session.id })
    const cloudPruneIDs = pendingCloudPrune.get(cloudKey)
    if (cloudPruneIDs) {
      pendingCloudPrune.set(session.id, cloudPruneIDs)
      pendingCloudPrune.delete(cloudKey)
    }
    // Load real messages in the background (picks up server-assigned IDs
    // and the new user message once the send completes via SSE)
    patchPage(session.id, { loadingInitial: true, before: undefined, hasMore: false })
    vscode.postMessage({ type: "loadMessages", sessionID: session.id, mode: "replace", limit: MESSAGE_PAGE_LIMIT })
  }

  // Actions
  function selectAgent(name: string, sessionID?: string) {
    const id = sessionID ?? currentSessionID()
    if (id) {
      setStore("agentSelections", id, name)
      // Clear per-session model override so the new mode's configured/default
      // model takes effect instead of the previous mode's override.
      setStore(
        "sessionOverrides",
        produce((overrides) => {
          delete overrides[id]
        }),
      )
      if (shouldClearModeModelSelection(name)) {
        clearModeModelSelection(name)
      }
    } else {
      setPendingAgentSelection(name)
      if (shouldClearModeModelSelection(name)) {
        clearModeModelSelection(name)
        return
      }
      // When switching mode, initialize model for the new mode if the user
      // hasn't explicitly set one for it
      if (!userSetAgents()[name] && !store.modelSelections[name]) {
        setStore("modelSelections", name, resolveModel(name))
      }
    }
  }

  /** Create an optimistic user message + parts in the store so the UI updates instantly. */
  function addOptimistic(
    sid: string,
    messageID: string,
    text: string,
    files?: FileAttachment[],
    review?: ReviewMessageData,
    selections?: TextSelection[],
  ) {
    const now = Date.now()
    const temp: Message = {
      id: messageID,
      sessionID: sid,
      role: "user",
      createdAt: new Date(now).toISOString(),
      time: { created: now },
    }
    const pending = pendingOptimistic.get(sid) ?? new Set()
    pending.add(messageID)
    pendingOptimistic.set(sid, pending)

    const parts: Part[] = []
    if (text) {
      parts.push({
        type: "text" as const,
        id: `optimistic:${Identifier.ascending("part")}`,
        messageID,
        text,
        metadata: messageContextMetadata(review, selections),
      })
    }
    for (const file of files ?? []) {
      parts.push({
        type: "file" as const,
        id: `optimistic:${Identifier.ascending("part")}`,
        messageID,
        mime: file.mime,
        url: file.url,
        filename: file.filename,
        source: file.source,
      })
    }

    setStore("messages", sid, (msgs = []) => [...msgs, temp])
    setStore("parts", messageID, parts)
    enforceHistoryBudget({ session: sid, message: temp })
    patchPage(sid, { initialLoaded: true, lastMutation: "append" })
    queueMicrotask(() => window.dispatchEvent(new CustomEvent("resumeAutoScroll")))
  }

  function admitSubmission(scope: string | undefined, payload: unknown): boolean {
    const pending = [...pendingSubmissions].map(([id, scope]) => ({ scope, bytes: submissionBytes.get(id) ?? 0 }))
    if (historySubmissionFits({ ...historySource, messages: store.messages, scope, payload, pending })) return true
    showToast({ variant: "error", title: "当前输入或排队内容较大", description: "草稿已保留。请缩小输入，或等待已提交的消息完成后再发送。" })
    return false
  }

  function sendMessage(
    text: string,
    providerID: string,
    modelID: string,
    files?: FileAttachment[],
    draftID?: string,
    context?: string,
    review?: ReviewMessageData,
    origin?: string | null,
    sessionSurfaceDraftRevision?: number,
    selections?: TextSelection[],
    operationId?: string,
    submissionId?: string,
  ): string | undefined {
    if (!server.isConnected()) {
      console.warn("[ChipMate New] Cannot send message: not connected")
      return
    }
    if (!providerID || !modelID) {
      console.warn("[ChipMate New] Cannot send message: no model selected")
      return
    }
    const messageID = submissionId ?? Identifier.ascending("message")

    const sid = origin === undefined ? currentSessionID() : (origin ?? undefined)
    if (!admitSubmission(sid ?? draftID, { text, files, context, review, selections })) return
    const preview = sid?.startsWith("cloud:")
      ? sid.slice("cloud:".length)
      : origin === undefined
        ? cloudPreviewId()
        : null
    if (preview) {
      const scope = draftID ?? sid
      const agent = promptAgent(scope)
      vscode.postMessage({
        type: "importAndSend",
        cloudSessionId: preview,
        text,
        messageID,
        providerID,
        modelID,
        agent,
        variant: currentVariant(scope),
        files,
        review,
        selections,
        sessionSurfaceDraftRevision,
        operationId,
      })
      return messageID
    }

    const effectiveDraftID = !sid && !draftID ? crypto.randomUUID() : draftID
    const scope = effectiveDraftID ?? sid
    if (!sid && !draftID && effectiveDraftID) agentDrafts.seed(effectiveDraftID)
    if (scope) {
      ordinarySubmissions.add(messageID)
      if (ordinarySubmissions.size > 4096) ordinarySubmissions.delete(ordinarySubmissions.values().next().value!)
      clearClose(scope)
      addOptimistic(scope, messageID, text, files, review, selections)
      startSubmission(scope, messageID, { text, files, context, review, selections })
      if (!sid && (!draftID || draftSessionID() === scope)) {
        setUserClearedSession(false)
        setDraftSessionID(scope)
      }
    }
    const agent = promptAgent(scope)
    vscode.postMessage({
      type: "sendMessage",
      text,
      messageID,
      sessionID: sid,
      draftID: effectiveDraftID,
      providerID,
      modelID,
      agent,
      variant: currentVariant(scope),
      files,
      review,
      selections,
      sessionSurfaceDraftRevision,
      operationId,
      agentManagerContext: context,
    })
    return messageID
  }

  function sendCommand(
    command: string,
    args: string,
    providerID: string,
    modelID: string,
    files?: FileAttachment[],
    draftID?: string,
    context?: string,
    origin?: string | null,
    sessionSurfaceDraftRevision?: number,
    operationId?: string,
  ): string | undefined {
    if (!server.isConnected()) {
      console.warn("[ChipMate New] Cannot send command: not connected")
      return
    }
    if (!providerID || !modelID) {
      console.warn("[ChipMate New] Cannot send command: no model selected")
      return
    }
    const messageID = Identifier.ascending("message")
    // Cloud previews need import-then-command; post importAndSend with command metadata
    const sid = origin === undefined ? currentSessionID() : (origin ?? undefined)
    if (!admitSubmission(sid ?? draftID, { command, args, files, context })) return
    const preview = sid?.startsWith("cloud:")
      ? sid.slice("cloud:".length)
      : origin === undefined
        ? cloudPreviewId()
        : null
    if (preview) {
      const scope = draftID ?? sid
      const agent = promptAgent(scope)
      vscode.postMessage({
        type: "importAndSend",
        cloudSessionId: preview,
        text: `/${command} ${args}`.trim(),
        messageID,
        providerID,
        modelID,
        agent,
        variant: currentVariant(scope),
        files,
        command,
        commandArgs: args,
        sessionSurfaceDraftRevision,
        operationId,
      })
      return messageID
    }

    const effectiveDraftID = !sid && !draftID ? crypto.randomUUID() : draftID
    const scope = effectiveDraftID ?? sid
    if (!sid && !draftID && effectiveDraftID) agentDrafts.seed(effectiveDraftID)
    if (scope) {
      clearClose(scope)
      addOptimistic(scope, messageID, `/${command} ${args}`.trim(), files)
      startSubmission(scope, messageID, { command, args, files, context })
      if (!sid && (!draftID || draftSessionID() === scope)) {
        setUserClearedSession(false)
        setDraftSessionID(scope)
      }
    }
    const agent = promptAgent(scope)
    vscode.postMessage({
      type: "sendCommand",
      command,
      arguments: args,
      messageID,
      sessionID: sid,
      draftID: effectiveDraftID,
      providerID,
      modelID,
      agent,
      variant: currentVariant(scope),
      files,
      sessionSurfaceDraftRevision,
      operationId,
      agentManagerContext: context,
    })
    return messageID
  }

  function abort(draft?: string, staged?: string, turn?: string) {
    const sessionID = currentSessionID()
    const scope = sessionID ?? draft ?? draftSessionID()
    if (!scope) return
    const messageID = [...pendingSubmissions].find(([id, sid]) => sid === scope && ordinarySubmissions.has(id))?.[0]
    const state = queue(sessionID)
    const current = status()
    const pending = !state?.queued.length && (current === "idle" || current === "retry") ? messageID ?? staged : undefined
    const target = turn ?? state?.active ?? pending
    if (!sessionID && !target) return
    vscode.postMessage({
      type: "stopSubmission",
      messageID: target, operationId: crypto.randomUUID(), sessionID, draftID: sessionID ? undefined : scope,
    })
  }

  function abortAll(sessionID: string) {
    if (!aborts.request(sessionID, status())) return
    const family = sessionFamily(sessionID)
    for (const prompt of [...permissions(), ...questions()]) {
      if (family.has(prompt.sessionID)) prompts.remember(prompt.id)
    }
    setPermissions((pending) => pending.filter((permission) => !family.has(permission.sessionID)))
    setQuestions((pending) => pending.filter((question) => !family.has(question.sessionID)))
    vscode.postMessage({
      type: "abort",
      sessionID, operationId: crypto.randomUUID(), messageID: queue(sessionID)?.active,
    })
  }

  function compact() {
    if (!server.isConnected()) {
      console.warn("[ChipMate New] Cannot compact: not connected")
      return
    }

    const sessionID = currentSessionID()
    if (!sessionID) {
      console.warn("[ChipMate New] Cannot compact: no current session")
      return
    }

    const sel = selected()
    vscode.postMessage({
      type: "compact",
      sessionID,
      providerID: sel?.providerID,
      modelID: sel?.modelID,
    })
  }

  const { respondToPermission, replyToQuestion, dismissQuestion, closeQuestion, rejectQuestion, acceptSuggestion, dismissSuggestion } = createSessionPromptActions({
    permissions, questions, suggestions, currentSessionID, setRespondingPermissions,
    setQuestionErrors, setSuggestionErrors, setRespondingSuggestions, cah, postMessage: vscode.postMessage,
  })

  function createSession() {
    if (!server.isConnected()) {
      console.warn("[ChipMate New] Cannot create session: not connected")
      return
    }

    // Reset agent selection to default for the new session (model overrides persist)
    agentDrafts.prune(draftSessionID())
    setPendingAgentSelection(defaultAgent())
    vscode.postMessage({ type: "createSession" })
  }

  function clearCurrentSession() {
    reads.clearFocus()
    agentDrafts.prune(draftSessionID())
    setUserClearedSession(true)
    setCurrentSessionID(undefined)
    setDraftSessionID(undefined)
    setCloudPreviewId(null)
    setLoading(false)
    setPendingAgentSelection(defaultAgent())
    vscode.postMessage({ type: "clearSession" })
  }

  function loadOlderMessages() {
    const id = currentSessionID()
    if (!id || !server.isConnected()) return
    const page = pages[id] ?? emptyPageState
    if (!page.hasMore || page.loadingOlder || page.loadingInitial || !page.before) return
    patchPage(id, { loadingOlder: true })
    vscode.postMessage({
      type: "loadMessages",
      sessionID: id,
      mode: "prepend",
      before: page.before,
      limit: MESSAGE_PAGE_LIMIT,
    })
  }

  function selectSession(id: string) {
    // Cloud preview sessions use a separate keyed path (selectCloudSession).
    if (id.startsWith("cloud:")) {
      console.warn("[ChipMate New] Cannot select cloud preview session via selectSession")
      return
    }
    closedSessions.delete(id)
    if (reads.pending(id)) return
    const ready = loaded().has(id)
    // Reflect the selection locally and synchronously so the chat always tracks
    // the sidebar/tab selection. These are local signals and need no backend, so
    // they update even while disconnected. Bailing out here when not connected
    // froze the chat on the previous session while the side diff (resolved from
    // the worktree selection) still moved (the reported "only the diff changes").
    agentDrafts.prune(draftSessionID())
    setCloudPreviewId(null)
    setCurrentSessionID(id)
    setDraftSessionID(id)
    setUserClearedSession(false)
    setLoading(!ready)
    if (!ready) patchPage(id, { loadingInitial: true, loadingOlder: false, before: undefined, hasMore: false })
    reads.focus(id, ready)
  }

  function selectCloudSession(cloudSessionId: string) {
    if (!server.isConnected()) {
      console.warn("[ChipMate New] Cannot select cloud session: not connected")
      return
    }
    const key = `cloud:${cloudSessionId}`
    agentDrafts.prune(draftSessionID())
    setCloudPreviewId(cloudSessionId)
    setCurrentSessionID(key)
    setDraftSessionID(key)
    setUserClearedSession(false)
    setLoading(true)
    vscode.postMessage({ type: "requestCloudSessionData", sessionId: cloudSessionId })
  }

  function deleteSession(id: string) {
    if (!server.isConnected()) {
      console.warn("[ChipMate New] Cannot delete session: not connected")
      return
    }
    // Optimistically remove from the list so the UI updates immediately
    setStore(
      "sessions",
      produce((sessions) => {
        delete sessions[id]
      }),
    )
    setLoaded((prev) => {
      if (!prev.has(id)) return prev
      const next = new Set(prev)
      next.delete(id)
      return next
    })
    if (id === currentSessionID() || id === draftSessionID()) setUserClearedSession(true)
    vscode.postMessage({ type: "deleteSession", sessionID: id })
  }

  function renameSession(id: string, title: string) {
    if (!server.isConnected()) {
      console.warn("[ChipMate New] Cannot rename session: not connected")
      return
    }
    vscode.postMessage({ type: "renameSession", sessionID: id, title })
  }

  function exportSessionTranscript(id: string) {
    if (!server.isConnected()) {
      console.warn("[ChipMate New] Cannot export session transcript: not connected")
      return
    }
    if (id.startsWith("cloud:")) {
      console.warn("[ChipMate New] Cannot export cloud session transcript")
      return
    }
    vscode.postMessage({ type: "exportSessionTranscript", sessionID: id })
  }

  // Computed values
  const currentSession = () => {
    const id = currentSessionID()
    return id ? store.sessions[id] : undefined
  }

  const pageState = (id = currentSessionID() ?? draftSessionID()) => {
    return id ? (pages[id] ?? emptyPageState) : emptyPageState
  }

  const loadingOlderMessages = () => pageState().loadingOlder
  const hasOlderMessages = (id?: string) => pageState(id).hasMore
  const messageMutation = () => pageState().lastMutation

  const messages = () => {
    const id = currentSessionID() ?? draftSessionID()
    return id ? store.messages[id] || [] : []
  }

  const getParts = (messageID: string) => {
    return store.parts[messageID] || stash.peek(messageID) || []
  }

  const getSessionToolParts = (sessionID: string) => store.toolParts[sessionID] ?? []

  const getSessionToolCount = (sessionID: string) => store.toolParts[sessionID]?.length ?? 0

  function hydrateParts(ids: string[]) {
    const pending = stash.take(ids, (id) => Boolean(store.parts[id]))
    if (Object.keys(pending).length === 0) return
    setStore(
      "parts",
      produce((p) => {
        for (const [id, parts] of Object.entries(pending)) {
          p[id] = parts
          enforceHistoryBudget({ part: id })
        }
      }),
    )
  }

  const allMessages = () => store.messages

  const allParts = () => store.parts

  const allStatusMap = () => statusMap as Record<string, SessionStatusInfo>

  const userMessages = createMemo(() => messages().filter((m) => m.role === "user"))

  function visible(id: string) {
    const session = store.sessions[id]
    return filterVisibleMessages(store.messages[id] ?? [], session?.revert ?? undefined, (msg) => getParts(msg.id), session?.sideChatBoundary)
  }

  const revert = createMemo(() => {
    const id = currentSessionID()
    // revert can be null (cleared by unrevert) or undefined (never set) — treat both as "no revert"
    return id ? (store.sessions[id]?.revert ?? undefined) : undefined
  })

  const visibleMessages = createMemo(() => {
    const id = currentSessionID() ?? draftSessionID()
    return id ? visible(id) : []
  })

  const revertedCount = createMemo(() => {
    const boundary = revert()?.messageID
    if (!boundary) return 0
    return userMessages().filter((m) => m.id >= boundary).length
  })

  const summary = createMemo(() => {
    const id = currentSessionID()
    return id ? (store.sessions[id]?.summary ?? undefined) : undefined
  })

  const revertSession = createHistoryRevert({
    vscode, current: currentSessionID, parts: (id) => store.parts[id] ?? stash.peek(id) ?? [],
    submit: (sessionID, messageID, partID) => {
      clearClose(sessionID)
      vscode.postMessage({ type: "revertSession", sessionID, messageID, partID })
    },
    error: (description) => showToast({ variant: "error", title: "无法恢复原始输入", description }),
  })

  function unrevertSession() {
    const id = currentSessionID()
    if (!id) return
    // Clear the prompt input on full redo (matching TUI/desktop behavior)
    window.postMessage({ type: "setChatBoxMessage", text: "" }, "*")
    vscode.postMessage({ type: "unrevertSession", sessionID: id })
  }

  function deleteQueuedMessage(sessionID: string, messageID: string) {
    if (!server.isConnected()) return
    pendingOptimistic.get(sessionID)?.delete(messageID)
    finishSubmission(messageID)
    vscode.postMessage({ type: "deleteMessage", sessionID, messageID })
  }

  function syncSession(sessionID: string) {
    closedSessions.delete(sessionID)
    vscode.postMessage({ type: "syncSession", sessionID, parentSessionID: currentSessionID() })
  }

  const todos = () => {
    const id = currentSessionID()
    return id ? store.todos[id] || [] : []
  }

  const sessions = createMemo(() =>
    Object.values(store.sessions)
      .filter((s) => !s.id.startsWith("cloud:"))
      .sort((a, b) => new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime()),
  )

  /**
   * Per-session **own cost** — reads `store.messages` for per-session
   * propagated totals and task metadata as a fallback for parent links so each
   * session's entry excludes the cost already propagated up from its
   * descendants by the CLI backend.
   */
  const familyCosts = createMemo<Map<string, number>>(() => {
    const id = currentSessionID()
    if (!id) return new Map()
    const family = visibleFamily(id)
    const msgs: Record<string, Message[]> = {}
    for (const sid of family) msgs[sid] = visible(sid)
    const parents = buildFamilyParentsFromTools(family, (sid) => visibleToolParts(sid, msgs[sid] ?? []))
    return buildFamilyCosts(family, msgs, store.sessions, parents)
  })

  /** Child session labels — only reads store.parts (not message costs). */
  const familyLabels = createMemo<Map<string, string>>(() => {
    const id = currentSessionID()
    if (!id) return new Map()
    const family = visibleFamily(id)
    const msgs: Record<string, Message[]> = {}
    for (const sid of family) msgs[sid] = visible(sid)
    return buildFamilyLabelsFromTools(family, (sid) => visibleToolParts(sid, msgs[sid] ?? []))
  })

  /** Combined cost breakdown with labels. */
  const costBreakdown = createMemo<Array<{ label: string; cost: number }>>(() => {
    const id = currentSessionID()
    const costs = familyCosts()
    if (!id || costs.size === 0) return []
    return buildCostBreakdown(id, costs, familyLabels(), language.t("context.stats.thisSession"))
  })

  // Status text derived from last assistant message parts
  const statusText = createMemo<string | undefined>(() => {
    if (status() === "idle") return undefined
    const fallback = language.t("session.status.deepDiving")
    const id = currentSessionID()
    const msgs = messages()
    for (let i = msgs.length - 1; i >= 0; i--) {
      if (msgs[i].role !== "assistant" || msgs[i].summary === true) continue
      const parts = getParts(msgs[i].id)
      if (parts.length === 0) break
      const raw = computeStatus(parts[parts.length - 1], language.t) ?? fallback
      // When delegating to a subagent and that subagent is blocked on a prompt,
      // replace the generic "Delegating work" label with a more informative one
      // so the user understands why nothing appears to be happening.
      if (raw === language.t("ui.sessionTurn.status.delegating")) {
        const scoped = scopedPermissions(id)
        if (scoped.length > 0) return language.t("ui.sessionTurn.status.delegatingWaitingPermission")
        const scopedQ = scopedQuestions(id)
        if (scopedQ.length > 0) return language.t("ui.sessionTurn.status.delegatingWaitingQuestion")
      }
      return raw
    }
    return fallback
  })

  const modelUsage = createMemo<SessionModelUsage | undefined>(() => {
    const id = currentSessionID()
    return id ? store.modelUsage[id]?.data : undefined
  })

  const contextUsage = createMemo<ContextUsage | undefined>(() => {
    if (compactionActive(messages(), getParts, statusInfo(), (id, value) => compactionDisplay(id, value, Date.now())))
      return undefined
    const msgs = visibleMessages()
    const boundary = compactionBoundary(msgs, getParts)
    for (let i = msgs.length - 1; i > boundary; i--) {
      const m = msgs[i]
      if (m.role !== "assistant" || m.summary === true || !m.tokens) continue
      const usage = calcContextUsage(m.tokens, undefined)
      if (usage.tokens === 0) continue
      const sel = selected()
      const model = sel ? provider.findModel(sel) : undefined
      const limit = model?.limit?.context ?? model?.contextLength
      return calcContextUsage(m.tokens, limit)
    }
    return undefined
  })

  const value: SessionContextValue = {
    currentSessionID,
    currentSession,
    setCurrentSessionID,
    sessions,
    sessionInventory,
    status,
    statusInfo,
    compactionDisplay,
    queue,
    closeReason,
    completedSource: prediction.source,
    statusText,
    busySince,
    submitting,
    isSubmitting,
    loading,
    loadingOlderMessages,
    hasOlderMessages,
    messageMutation,
    messages,
    visibleMessages,
    userMessages,
    getParts,
    getSessionToolParts,
    getSessionToolCount,
    isErrorHidden: (messageID: string) => hiddenErrors().has(messageID),
    hydrateParts,
    todos,
    permissions,
    respondingPermissions,
    questions,
    questionErrors,
    suggestions,
    suggestionErrors,
    respondingSuggestions,
    scopedPermissions,
    scopedQuestions,
    scopedSuggestions,
    selected,
    configModel,
    selectModel,
    hasModelOverride,
    clearModelOverride,
    costBreakdown,
    contextUsage,
    modelUsage,
    refreshModelUsage,
    agents,
    allAgents,
    skills,
    refreshSkills,
    skillRemoveState,
    removeSkill,
    removeAgent,
    removeMcp,
    mcpStatus,
    mcpLoading,
    connectMcp,
    disconnectMcp,
    authenticateMcp,
    refreshMcpStatus,
    selectedAgent: agentForScope,
    selectAgent,
    getSessionAgent: (sessionID: string) => store.agentSelections[sessionID] ?? defaultAgent(),
    getSessionModel: (sessionID: string) => selected(sessionID),
    hasSessionModelOverride: (sessionID: string) => store.sessionOverrides[sessionID] !== undefined,
    setSessionModel: (sessionID: string, providerID: string, modelID: string) => {
      const model = { providerID, modelID }
      setStore("sessionOverrides", sessionID, model)
    },
    setSessionAgent: (sessionID: string, name: string) => setStore("agentSelections", sessionID, name),
    setSessionVariant: (sessionID: string, providerID: string, modelID: string, value: string, agent?: string) => {
      const name = agent ?? store.agentSelections[sessionID] ?? defaultAgent()
      const key = variantKey({ providerID, modelID }, name, sessionID)
      setStore("variantSelections", key, value)
    },
    allMessages,
    allParts,
    allStatusMap,
    favoriteModels: () => store.favoriteModels,
    toggleFavorite,
    variantList,
    currentVariant,
    selectVariant,
    revert,
    revertedCount,
    summary,
    worktreeStats,
    revertSession,
    unrevertSession,
    deleteQueuedMessage,
    sendMessage,
    sendCommand,
    abort,
    compact,
    respondToPermission,
    replyToQuestion,
    rejectQuestion,
    closeQuestion,
    acceptSuggestion,
    dismissSuggestion,
    createSession,
    clearCurrentSession,
    loadSessions: reads.loadSessions,
    ...reads.ui,
    loadOlderMessages,
    selectSession,
    historyWindowed: () => pageState().windowed ?? false,
    loadRecentMessages: () => {
      const sessionID = currentSessionID()
      if (sessionID) vscode.postMessage({ type: "loadMessages", sessionID, mode: "replace", limit: MESSAGE_PAGE_LIMIT })
    },
    releaseSessionCache,
    deleteSession,
    renameSession,
    exportSessionTranscript,
    syncSession,
    cloudPreviewId,
    selectCloudSession,
    draftSessionID,
    setDraftSessionID,
    userClearedSession,
  }
  return <SessionContext.Provider value={value}>{props.children}</SessionContext.Provider>
}

export function useSession(): SessionContextValue {
  const context = useContext(SessionContext)
  if (!context) throw new Error("useSession must be used within a SessionProvider")
  return context
}
