import { acceptReviewDelivery } from "./diff/comment-delivery"
import { ColleagueMessaging } from "./chipmate-provider/colleague-messaging"
import { setColleagueToolbarUnread } from "./chipmate-provider/colleague-toolbar"
import { promptObservations, submissionTiming, unmeasured, type SubmissionTiming } from "./services/diagnostics/submission"
import { receiptFrom } from "./services/session-surface/submissions"
import { conversationDiagnostic } from "./services/diagnostics/conversation"
import { ConversationStreams } from "./services/diagnostics/stream"
import type { ConversationTrace } from "./shared/conversation-trace"
import { handleIndexStorage } from "./chipmate-provider/index-storage"
import type { IndexStorageRequest } from "./shared/index-storage"
import { PromptPredictions } from "./chipmate-provider/prompt-prediction"
import { windowHistoryBudget } from "./chipmate-provider/history-budget"
import { enterpriseLogin, type LoginState } from "./services/enterprise-login"
import { bindEnterpriseAccountTitle } from "./chipmate-provider/enterprise-account-title"
import { SIDE_PENDING_PREFIX, sideChatMetadata } from "./shared/side-chat"
import type { ChipmateUpdateStateMessage } from "./shared/update-check"
import { focusChatSurface, clearChatSurface } from "./services/code-actions/focused-surface"
import { diagnosticsService } from "./services/diagnostics/service"
import { diagnostic } from "./services/diagnostics/record"
import { saveAppearance, bindAppearance } from "./appearance"
import { handleTurnChanges, rejectTurnChanges, resolveTurnChangesDirectory } from "./chipmate-provider/turn-changes"
import { introductionStore } from "./chipmate-provider/command-introduction"
import * as path from "path"
import { realpath } from "fs/promises"
import * as vscode from "vscode"
import type {
  ChipMateClient,
  Session,
  SessionStatus,
  Event,
  TextPartInput,
  FilePartInput,
  Config,
} from "@chipmate/sdk/v2/client"
import { MaxCostNudge, type MaxCostChoice } from "@opencode-ai/core/chipmate/cost/max-cost-nudge"
import { type ChipMateConnectionService, ServerStartupError } from "./services/cli-backend"
import { previewSound } from "./services/attention"
import { bindRemoteSound } from "./services/attention/remote"
import type { EditorContext, IndexingStatus } from "./services/cli-backend/types"
import { FileIgnoreController } from "./services/autocomplete/shims/FileIgnoreController"
import { ChatTextAreaAutocomplete } from "./services/autocomplete/chat-autocomplete/ChatTextAreaAutocomplete"
import { notebookUri } from "./services/autocomplete/continuedev/core/autocomplete/notebook"
import { buildWebviewHtml, getWebviewFontSize } from "./utils"
import { saveImage } from "./chipmate-provider/save-image"
import { handleEditorAction } from "./chipmate-provider/editor-actions"
import { exportTranscript } from "./chipmate-provider/export-transcript"
import {
  TelemetryProxy,
  type TelemetryPropertiesProvider,
  pushTelemetryState,
  watchTelemetryState,
} from "./services/telemetry"
import {
  sessionToWebview,
  indexProvidersById,
  excludeReservedAgents,
  filterVisibleAgents,
  mapSSEEventToWebviewMessage,
  getErrorMessage,
  getConfigErrorDetails,
  isEventFromForeignProject,
  MessageConfirmation,
  runWithMessageConfirmation,
  loadSessions as loadSessionsUtil,
  resolveContextDirectory,
  resolveNewSessionDirectory,
  resolveWorkspaceDirectory,
  sameDirectory,
  SessionStreamScheduler,
  buildSettingPath,
  type SessionRefreshContext,
} from "./chipmate-provider-utils"
import { GitOps } from "./agent-manager/GitOps"
import { GitStatsPoller, type LocalStats } from "./agent-manager/GitStatsPoller"
import { diffSummary as localDiffSummary } from "./agent-manager/local-diff"
import { getWorkspaceRoot } from "./review-utils"
import { createMarketplaceRemover, removeMcp } from "./chipmate-provider/remove-config-item"
import { AgentRequirementsController } from "./chipmate-provider/agent-requirements-controller"
import type { RemoteStatusService } from "./services/RemoteStatusService"
import { resolveProjectDirectory } from "./project-directory"
import { seedSessionStatuses } from "./session-status"
import { normalizeEnhancePromptErrorMessage } from "./enhance-prompt-error"
import { retry } from "./services/cli-backend/retry"
import { normalize, type SSEPayload, type SyncPayload, type WirePayload } from "./services/cli-backend/sdk-sse-adapter"
import { slimInfo, slimPart, slimParts } from "./chipmate-provider/slim-metadata"
import { handleSidebarWorktreeMessage } from "./chipmate-provider/sidebar-worktree"
import { parseMessageFiles, type MessageFile } from "./chipmate-provider/message-files"
import { renameSession } from "./chipmate-provider/rename-session"
import { handleFileSearch } from "./chipmate-provider/file-search"
import { handleSessionSearch } from "./chipmate-provider/session-search"
import { handleFilePicker } from "./chipmate-provider/file-picker"
import { EditorReferenceSource } from "./chipmate-provider/editor-reference"
import { watchFontSizeConfig } from "./chipmate-provider/font-size"
import { getTerminalContents } from "./services/terminal/context"
import { disposeGitChangesTarget } from "./chipmate-provider/git-changes-target"
import { interceptMessage } from "./chipmate-provider/git-changes-request"
import { matchFollowup, recordFollowup, type Followup } from "./chipmate-provider/followup-session"
import { clearCommandsCache, loadCommands } from "./chipmate-provider/commands"
import { fetchMessagePage, MESSAGE_PAGE_LIMIT } from "./chipmate-provider/message-page"
import {
  dismissNotification,
  fetchAndSendNotifications as fetchNotifications,
  resetReadNotifications,
  type NotificationsContext,
  type NotificationsMessage,
} from "./chipmate-provider/notifications"
import { childID } from "./chipmate-provider/task-session"
import { VisibleTaskStreams } from "./chipmate-provider/visible-task-streams"
import { handleNetworkEvent, clearNetworkWaits } from "./chipmate-provider/network"
import { SessionAbort } from "./chipmate-provider/abort"
import {
  buildAutocompleteSettingsMessage,
  resetAutocompleteAfterProviderRemoval as resetAutocompleteSelectionAfterProviderRemoval,
  updateAutocompleteSelection,
  validAutocompleteSetting,
  watchAutocompleteConfig,
} from "./services/autocomplete/settings"
import { refreshQwenAutocompleteProviders } from "./services/qwen-autocomplete"
import { routeEarlyMessage } from "./chipmate-provider/early-message"
import * as ModelState from "./chipmate-provider/model-state"
import { handleForkSession } from "./chipmate-provider/fork-session"
import { openConfig } from "./chipmate-provider/open-config"
import { recordIndexingStatus as writeIndexingStatus } from "./services/indexing-output"
import {
  getWorkStylePayload,
  handleWorkStyleMessage,
  isWorkStyleSetting,
  watchWorkStyleConfig,
} from "./chipmate-provider/work-style"
import * as McpOAuth from "./chipmate-provider/mcp-oauth"
import { retryable, backoff, commandConflictCode, MAX_RETRIES } from "./util/retry"
import { hasGit } from "./chipmate-provider/git-status"
import * as MemoryDebug from "./services/memory-debug"
import { promptChipmateServerReload, resolveChipmateServer, testChipmateServer } from "./services/chipmate-server"
import { getUpdateCheckService, updateAutoDownload } from "./services/update-check"
import { formatDocumentDiagnosticReport } from "./chipmate-provider/document-diagnostics"
import { CHIPMATE_SERVER_KEY, normalizeChipmateServerBaseUrl } from "./shared/chipmate-server"
import { PATENT_RADAR_SERVER_KEY, normalizePatentServerBaseUrl, validPatentRadarSetting } from "./shared/patent-center"
import { patentCenterSettings, runPatentCenterAction, testPatentServer } from "./services/patent-center"
import { PatentRadarClient, patentRadarErrorMessage } from "./patent-radar/client"
import {
  LocalSkillRemoval,
  type SkillRemovePhase,
  type SkillRemoveRequest,
} from "./services/marketplace/local-skill-removal"
import {
  handleLogin,
  handleLogout,
  handleSetOrganization,
  handleRefreshProfile,
  type AuthContext,
} from "./chipmate-provider/handlers/auth"
import {
  handleRequestCloudSessions,
  handleRequestCloudSessionData,
  handleImportAndSend,
  type CloudSessionContext,
} from "./chipmate-provider/handlers/cloud-session"
import {
  handlePermissionResponse,
  fetchAndSendPendingPermissions,
  type PermissionContext,
} from "./chipmate-provider/handlers/permission-handler"
import {
  handleQuestionReply,
  handleQuestionReject,
  fetchAndSendPendingQuestions,
} from "./chipmate-provider/handlers/question"
import { fetchAndSendPendingSuggestions } from "./chipmate-provider/handlers/suggestion"
import { nativeTitle } from "./chipmate-provider/native-tab-title"
import { isInternalOfflineBuild, internalModelReference } from "./shared/internal-offline"
import { handleInternalOfflineAuth } from "./chipmate-provider/internal-offline-auth"
import { parseReview, type ReviewMessageData } from "./shared/review-comments"
import { messageContextMetadata, selectedMessage, validSelections, type TextSelection } from "./shared/text-selections"
import { completesWithoutStatus } from "./chipmate-provider/command-completion"
import { modelSelection } from "./shared/provider-model"
import { ChipMateProviderMemory } from "./chipmate-provider/memory"
import {
  isSessionSurfaceWebviewMessage,
  type SessionSurfaceExtensionMessage,
  type SessionSurfaceKey,
} from "./shared/session-surface"

import {
  buildActionContext,
  computeDefaultSelection,
  fetchProviderData,
  validateRecents,
  validateFavorites,
  connectProvider as connectProviderAction,
  authorizeProviderOAuth as authorizeOAuthAction,
  completeProviderOAuth as completeOAuthAction,
  disconnectProvider as disconnectProviderAction,
  saveCustomProvider as saveCustomProviderAction,
  resolveStoredKey,
} from "./provider-actions"
import type { StoredProviderKey } from "./provider-actions"
import { AnacondaDesktopBridge } from "./anaconda-desktop/bridge"
import { fetchOpenAIModels, FetchModelsError } from "./shared/fetch-models"
import { providerModelsDiagnostic } from "./services/diagnostics/provider-models"
import type { Agent } from "@chipmate/sdk/v2/client"
import { configFeatures } from "./features"
import { createAutoApproveBridge } from "./chipmate-provider/auto-approve"
import type { ChipMateProviderOptions } from "./chipmate-provider/options"
import { fetchChipMateEmbeddingModelCatalog } from "@chipmate/chipmate-gateway"
import { fetchImageModels } from "./image-generation/models"
import { stopSessionProcesses } from "./chipmate-provider/background-process"
import { recordUpdateWebviewReady } from "./services/update-check/activation"
import { sandboxDefault, sandboxSessionMetadata } from "./shared/sandbox-session"
import {
  buildIndexingSettingsMessage,
  validIndexingSetting,
  watchIndexingConfig,
} from "./chipmate-provider/indexing-settings"
import { buildChatSettingsMessage, validChatSetting, watchChatConfig } from "./chipmate-provider/chat-settings"
import { buildThroughputSettingMessage, watchThroughputConfig } from "./chipmate-provider/throughput-settings"

let maxCost = 0

const UPDATE_AUTO_DOWNLOAD_KEY = "updateCheck.autoDownload"

type MessageLoadMode = "replace" | "prepend" | "focus" | "reconcile"
type ContextMessage = { contextDirectory?: unknown }
type TypedWebviewMessage = {
  type: string
  value?: unknown
}

function outside(rel: string): boolean {
  return path.isAbsolute(rel) || rel === ".." || rel.startsWith(`..${path.sep}`)
}
type SandboxSupportClient = {
  support: (
    parameters: { directory?: string },
    options: { throwOnError: true },
  ) => Promise<{ data: { available: boolean; reason?: string } }>
}

function sandboxClient(client: ChipMateClient | null) {
  const sandbox = client?.sandbox
  return sandbox as (typeof sandbox & SandboxSupportClient) | undefined
}

// Helper to map agent data to the subset of fields sent to the webview
const mapAgent = (a: Agent) => ({
  name: a.name,
  displayName: a.displayName,
  description: a.description,
  mode: a.mode,
  native: a.native,
  hidden: a.hidden,
  color: a.color,
  deprecated: a.deprecated,
  permission: a.permission,
  model: a.model,
})

// message.part.* events are always session-scoped; drop them when the session is unknown.
const SESSION_SCOPED_PART_EVENTS = new Set(["message.part.updated", "message.part.delta", "message.part.removed"])
const isSessionScopedPartEvent = (type: string) => SESSION_SCOPED_PART_EVENTS.has(type)

type RawSyncPayload = Extract<WirePayload, { type: "sync" }>
type LegacySyncEvent =
  | {
      id: string
      type: "message.updated"
      properties: Extract<SyncPayload, { name: "message.updated.1" }>["data"]
    }
  | {
      id: string
      type: "message.removed"
      properties: Extract<SyncPayload, { name: "message.removed.1" }>["data"]
    }
  | {
      id: string
      type: "message.part.updated"
      properties: Extract<SyncPayload, { name: "message.part.updated.1" }>["data"]
    }
  | {
      id: string
      type: "message.part.removed"
      properties: Extract<SyncPayload, { name: "message.part.removed.1" }>["data"]
    }
  | {
      id: string
      type: "session.created"
      properties: Extract<SyncPayload, { name: "session.created.1" }>["data"]
    }
  | {
      source: "sync"
      id: string
      seq: number
      type: "session.updated"
      properties: Extract<SyncPayload, { name: "session.updated.1" }>["data"]
    }
  | {
      id: string
      type: "session.deleted"
      properties: Extract<SyncPayload, { name: "session.deleted.1" }>["data"]
    }

type ProviderEvent = Event | LegacySyncEvent

function isLegacySyncEvent(event: ProviderEvent): event is LegacySyncEvent {
  if (event.type === "session.updated") return "source" in event && event.source === "sync"
  return (
    event.type === "message.updated" ||
    event.type === "message.removed" ||
    event.type === "message.part.updated" ||
    event.type === "message.part.removed" ||
    event.type === "session.created" ||
    event.type === "session.deleted"
  )
}

export function unwrapSyncEvent(event: SSEPayload | RawSyncPayload): ProviderEvent | undefined {
  if (event.type !== "sync") return event
  const payload = "syncEvent" in event ? normalize(event) : event

  switch (payload.name) {
    case "message.updated.1":
      return { id: payload.id, type: "message.updated", properties: payload.data }
    case "message.removed.1":
      return { id: payload.id, type: "message.removed", properties: payload.data }
    case "message.part.updated.1":
      return { id: payload.id, type: "message.part.updated", properties: payload.data }
    case "message.part.removed.1":
      return { id: payload.id, type: "message.part.removed", properties: payload.data }
    case "session.created.1":
      return { id: payload.id, type: "session.created", properties: payload.data }
    case "session.updated.1":
      return { source: "sync", id: payload.id, seq: payload.seq, type: "session.updated", properties: payload.data }
    case "session.deleted.1":
      return { id: payload.id, type: "session.deleted", properties: payload.data }
    default:
      return undefined
  }
}

type ContextRequestMessage =
  | { type: "requestFileSearch"; query: string; requestId: string; sessionID?: string }
  | import("./shared/session-mention").RequestSessionSearchMessage
  | { type: "requestFilePicker"; requestId: string; kind?: "file" | "folder" }
  | { type: "requestEditorReference"; requestId: string; kind: "file" | "selection" }
  | { type: "requestTerminalContext"; requestId: string; sessionID?: string; prepareTerminal?: (signal: AbortSignal) => Promise<() => boolean> }

const removedAgentNames = new Set(["deepseek-harness"])

const CONFIG_SAVE_TIMEOUT_MS = 30_000
type ConfigSaveStage = "drain-prompts" | "write-global" | "write-project" | "confirm"
type ConfigSaveReason = "timeout" | "request-failed" | "protocol-mismatch"
type ConfigOverlayResult = { effective: Config; global: Config; project: Config }
class ConfigProtocolMismatchError extends Error {
  constructor() {
    super("扩展与后台版本不一致，请重载窗口或安装匹配版本。")
    this.name = "ConfigProtocolMismatchError"
  }
}

function isConfigObject(value: unknown): value is Config {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

function configOverlayResult(value: unknown): ConfigOverlayResult | undefined {
  if (!isConfigObject(value)) return undefined
  const result = value as Partial<ConfigOverlayResult>
  if (!isConfigObject(result.effective) || !isConfigObject(result.global) || !isConfigObject(result.project)) {
    return undefined
  }
  return { effective: result.effective, global: result.global, project: result.project }
}

function hasConfigChanges(config: Partial<Config>, unset: string[][]): boolean {
  return Object.keys(config).length > 0 || unset.length > 0
}

function isIndexingOnlyScope(config: Partial<Config>, unset: string[][]): boolean {
  if (!hasConfigChanges(config, unset)) return true
  return Object.keys(config).every((key) => key === "indexing") && unset.every((parts) => parts[0] === "indexing")
}

function isIndexingOnlySave(
  global: Partial<Config>,
  project: Partial<Config>,
  globalUnset: string[][],
  projectUnset: string[][],
): boolean {
  const changed = hasConfigChanges(global, globalUnset) || hasConfigChanges(project, projectUnset)
  return changed && isIndexingOnlyScope(global, globalUnset) && isIndexingOnlyScope(project, projectUnset)
}

export class ChipMateProvider implements vscode.WebviewViewProvider, TelemetryPropertiesProvider {
  private readonly editorReferences = new EditorReferenceSource()
  public static readonly viewType = "chipmate.v2.SidebarProvider"
  private readonly instanceId = crypto.randomUUID()

  private webview: vscode.Webview | null = null
  private currentSession: Session | null = null
  /** Remembers the last selected session so /new can stay in the same worktree after clearSession. */
  private contextSessionID: string | undefined
  private connectionState: "connecting" | "connected" | "disconnected" | "error" = "connecting"
  private activityTimer?: ReturnType<typeof setTimeout>
  private connectionGeneration = 0
  private accountGeneration = 0
  private sessionListRevision = 0
  private pendingWebviewReady?: vscode.Webview
  private mainSurfaceBootstrapped = false
  private webviewPageId?: string
  private loginAttempt = 0
  private isWebviewReady = false
  private readonly extensionVersion: string
  private cachedProvidersMessage: unknown = null
  /**
   * Provider API keys retained extension-side for authenticated model
   * fetches (#10139). Keys are stripped before provider data reaches the
   * webview, so fetch requests for an existing provider carry a providerID
   * and the key is resolved here. Refreshed on every provider fetch.
   */
  private storedProviderKeys: Record<string, StoredProviderKey> = {}
  /** Coalesce provider refreshes — at most one follow-up rerun when a request lands mid-flight. */
  private providersRefresh: Promise<void> | null = null
  private configReadGeneration = 0
  private configRead?: { client: ChipMateClient; directory: string; connection: number; generation: number; result: Promise<void> }
  private providerRead?: { client: ChipMateClient; directory: string }
  private providersQueued = false
  private providersGeneration = 0
  private sandboxRevision = 0
  private cachedAgentsMessage: unknown = null
  /** Cached skillsLoaded payload so requestSkills can be served before client is ready */
  private cachedSkillsMessage: unknown = null
  /** Cached commandsLoaded payload so requestCommands can be served before client is ready */
  private cachedCommandsMessage: unknown = null
  /** Cached configLoaded payload so requestConfig can be served before client is ready */
  private cachedConfigMessage: unknown = null
  private cachedGlobalConfig: Config | null = null
  /** Cached indexingStatusLoaded payload so requestIndexingStatus can be served before client is ready */
  private cachedIndexingStatusMessage: unknown = null
  private readonly indexing = {
    dir: undefined as string | undefined,
    revision: 0,
    target: 0,
    request: 0,
    accepted: 0,
    // Explicit Agent Manager routing must win over inferred memory/SSE directories.
    authoritative: new Set<string>(),
    local: new Set<string>(),
    dead: false,
  }
  /** Cached chipmateEmbeddingModelsLoaded payload so requestChipMateEmbeddingModels is resilient offline. */
  private cachedChipMateEmbeddingModelsMessage: unknown = null
  /** Cached imageModelsLoaded payload so requestImageModels is resilient offline. */
  private cachedImageModelsMessage: unknown = null
  /** Cached mcpStatusLoaded payload so requestMcpStatus can be served before client is ready */
  private cachedMcpStatusMessage: unknown = null
  /** Ref-count of in-flight handleUpdateConfig calls; prevents fetchAndSendConfig from sending stale data */
  private pending = 0
  private configSaveTimeoutMs = CONFIG_SAVE_TIMEOUT_MS
  private configWarningsShown = false
  /** Cached notificationsLoaded payload */
  private cachedNotificationsMessage: NotificationsMessage | null = null
  private pendingChipMateModel: { modelID?: string; agent?: string } | null = null
  private pendingReviewComments: { comments: unknown[]; autoSend: boolean }[] = []
  private readyResolvers: (() => void)[] = []
  private promptRecoveryQueued = false
  private promptRecovery: Promise<void> | null = null
  private trackedSessionIds: Set<string> = new Set()
  private readonly openSessionIds = new Set<string>()
  private modelUsageSessionIds: Set<string> = new Set()
  private historyBodies = new Map<string, AbortController>()
  private historySearchAbort?: AbortController
  private directoryRead?: { id: string; abort: AbortController }
  private historyLoads = new Map<string, Set<AbortController>>()
  private historyGenerations = new Map<string, number>()
  private syncedChildSessions: Set<string> = new Set()
  private readonly checkpoints = new Map<string, Promise<void>>()
  private readonly openingSideChats = new Set<string>()
  private readonly sideChatOperations = new Map<string, string>()
  private readonly sessionCreations = new Map<string, Promise<{ sid: string; dir: string } | undefined>>()
  private readonly draftSessions = new Map<string, { sid: string; dir: string; expires: number }>()
  private readonly sandboxTransitions = new Map<string, Promise<void>>()
  private readonly revisions = new Map<string, { id: string; seq: number }>()
  private readonly refreshes = new Map<string, number>()
  private readonly anacondaDesktop = new AnacondaDesktopBridge()
  private sessionStatusMap = new Map<string, SessionStatus["type"]>() // Latest status used for destructive config warnings.
  private readonly sessionStatusRevisions = new Map<string, number>()
  private sessionStatusRevision = 0
  private readonly sessionExportWaiters = new Set<() => void>()
  private sessionExportDisposed = false
  private sessionDirectories = new Map<string, string>() // Per-session directory overrides, such as Agent Manager worktrees.
  private readonly sessionMetadataUpdates = new Map<string, Promise<void>>()
  private readonly aborts = new SessionAbort()
  private projectID: string | undefined // Current workspace project ID used to filter sessions.
  private loadMessagesAbort: AbortController | null = null // Current load request cancellation.
  private lastReconciledAt = new Map<string, number>() // Per-session focus-mode reconcile timestamp.
  private pendingSessionRefresh = false // Refresh requested before the client is ready.
  private readonly conversationStreams = new ConversationStreams()
  private readonly streams = new SessionStreamScheduler((msg) => this.postMessage(msg))
  private readonly visibleTaskStreams = new VisibleTaskStreams((id, visible) => this.streams.setVisible(id, visible))
  private readonly confirmations = new MessageConfirmation()
  private readonly promptObservations = promptObservations()
  private readonly costs = new MaxCostNudge()
  private readonly activeAlerts = new Map<string, number>() // sid -> limit currently shown in UI
  private readonly memory = new ChipMateProviderMemory({
    client: () => this.client ?? undefined,
    session: () => this.currentSession ?? undefined,
    // Honor disabled project scope (null in a multi-root panel): no workspace fallback,
    // so memory operations never silently target an arbitrary folder.
    dir: (sessionID) => this.getProjectDirectory(sessionID),
    post: (message) => this.postMessage(message),
  })
  private unsubscribeEvent: (() => void) | null = null
  private unsubscribeState: (() => void) | null = null
  private unsubscribeNotificationDismiss: (() => void) | null = null
  private unsubscribeLanguageChange: (() => void) | null = null
  private unsubscribeMigrationComplete: (() => void) | null = null
  private unsubscribeProfileChange: (() => void) | null = null
  private unsubscribeFavoritesChange: (() => void) | null = null
  private unsubscribeModelSelectorExpanded: (() => void) | null = null
  private unsubscribeClearPendingPrompts: (() => void) | null = null
  private unsubscribeDirectoryProvider: (() => void) | null = null
  private unsubscribeSandboxPreference: (() => void) | null = null
  private initConnectionPromise: Promise<void> | null = null
  private readonly terminalCaptures = new Map<string, AbortController>()
  private webviewMessageDisposable: vscode.Disposable | null = null
  private autocompleteConfigDisposable: vscode.Disposable | null = null
  private indexingConfigDisposable: vscode.Disposable | null = null
  private chatConfigDisposable: vscode.Disposable | null = null
  private throughputConfigDisposable: vscode.Disposable | null = null
  private telemetryStateDisposable: vscode.Disposable | null = null
  private viewStateDisposable: vscode.Disposable | null = null
  private visibilityDisposable: vscode.Disposable | null = null
  private autoApproveBridge: ReturnType<typeof createAutoApproveBridge> | null = null
  private readonly marketplaceRemove: ReturnType<typeof createMarketplaceRemover>
  private readonly skillRemoval: LocalSkillRemoval | undefined

  private ignoreController: FileIgnoreController | null = null
  private ignoreControllerDir: string | null = null
  private readonly promptPredictions = new PromptPredictions({
    allowed: (sessionID) => this.canPredictPrompt(sessionID),
    client: () => this.client,
    directory: (sessionID) => this.getWorkspaceDirectory(sessionID),
    post: (message) => this.postMessage(message),
  })
  private chatAutocomplete: ChatTextAreaAutocomplete | null = null
  private projectDirectory: string | null | undefined
  private slimEditMetadata = true

  private pendingFollowup: Followup | null = null
  private followupListeners: Array<(session: Session, directory: string) => void> = []
  private statsPoller: GitStatsPoller | null = null
  private statsGitOps: GitOps | null = null
  private cachedStats: unknown = null
  private cachedGitRepo = false

  private onBeforeMessage: ((msg: Record<string, unknown>) => Promise<Record<string, unknown> | null>) | null = null

  private continueInWorktreeHandler:
    | ((sessionId: string, progress: (status: string, detail?: string, error?: string) => void) => Promise<void>)
    | null = null

  private createWorktreeHandler: ((baseBranch?: string, branchName?: string) => Promise<void>) | null = null

  private diffVirtualProvider: import("./DiffVirtualProvider").DiffVirtualProvider | undefined
  private remoteService: RemoteStatusService | null = null
  private unsubscribeRemote: (() => void) | null = null
  private readonly requirements: AgentRequirementsController
  private readonly sessionSurfaceRegistration?: vscode.Disposable
  private readonly sessionForkSubscription?: vscode.Disposable
  private historyBudget?: vscode.Disposable
  private historyBytes = 64 * 1024 * 1024
  private historyVisible = true

  private registerHistoryBudget(): void {
    if (this.opts.initialPanel?.view === "settings") return
    this.historyBudget ??= windowHistoryBudget.register((bytes) => {
      this.historyBytes = bytes
      this.postHistoryBudget()
    })
  }

  private colleagueMessaging?: ColleagueMessaging

  private postHistoryBudget(visible = this.historyVisible): void {
    this.historyVisible = visible
    if (this.isWebviewReady && this.opts.initialPanel?.view !== "settings") this.postMessage({ type: "historyBudget", bytes: this.historyBytes, visible })
  }

  constructor(
    private readonly extensionUri: vscode.Uri,
    private readonly connectionService: ChipMateConnectionService,
    private readonly extensionContext?: vscode.ExtensionContext,
    private readonly opts: ChipMateProviderOptions = {},
  ) {
    this.extensionVersion =
      extensionContext?.extension.packageJSON.version ??
      vscode.extensions.getExtension("chipmate.chipmate")?.packageJSON?.version ??
      "unknown"
    const surface = this.opts.surface
    if (surface) {
      this.sessionSurfaceRegistration = surface.coordinator.registerSurface({
        id: surface.id,
        kind: surface.kind,
        pinnedKey: surface.pinnedKey,
        post: (message) => this.postMessage(message),
      })
    }
    if (this.opts.sessionForks) {
      const ownerID = this.opts.forkOwnerID ?? surface?.id ?? "sidebar"
      this.sessionForkSubscription = this.opts.sessionForks.subscribe((event) => {
        if (event.type !== "complete" || event.operation.ownerID !== ownerID) return
        if (!this.opts.sessionForks?.claim(event.session.id, ownerID)) return
        this.registerForkedSession(event.session)
        this.postMessage({
          type: "sessionForked",
          sessionID: event.session.id,
          forkedFromID: event.operation.sourceSessionID,
        })
      })
    }
    this.marketplaceRemove = createMarketplaceRemover(
      extensionContext ? path.join(extensionContext.globalStorageUri.fsPath, "config") : undefined,
    )
    this.projectDirectory = opts.projectDirectory
    this.slimEditMetadata = opts.slimEditMetadata ?? true
    this.skillRemoval = extensionContext ? new LocalSkillRemoval(connectionService, extensionContext) : undefined
    this.unsubscribeSandboxPreference = this.connectionService.sandboxPreference?.onChange(() => {
      if (this.connectionState === "connected") void this.fetchAndSendSandboxDefault()
    })
    this.requirements = new AgentRequirementsController({
      post: (msg) => this.postMessage(msg),
      client: () => this.client,
      connected: () => this.connectionState === "connected",
      generation: () => this.connectionGeneration,
      root: () => this.getRootDirectory(),
      folders: () => vscode.workspace.workspaceFolders?.map((folder) => folder.uri.fsPath),
      project: () => this.projectDirectory,
      sessions: () => this.sessionDirectories,
      worktrees: this.opts.worktreeDirectories,
      extension: (id) => vscode.extensions.getExtension(id),
      subscribe:
        typeof vscode.extensions.onDidChange === "function"
          ? (listener) => vscode.extensions.onDidChange(listener)
          : undefined,
      error: getErrorMessage,
    })

    TelemetryProxy.getInstance().setProvider(this)
  }

  setRemoteService(service: RemoteStatusService): void {
    this.remoteService = service
    this.unsubscribeRemote = service.onChange(() => this.sendRemoteStatus())
  }

  setAutoApproveController(ctrl: Parameters<typeof createAutoApproveBridge>[0]): void {
    this.autoApproveBridge?.dispose()
    this.autoApproveBridge = createAutoApproveBridge(ctrl, (msg) => this.postMessage(msg), this.onBeforeMessage)
    this.onBeforeMessage = (msg) => this.autoApproveBridge!.handle(msg)
  }

  private matchesSessionSelection(sessionID: string): boolean {
    if ((this.contextSessionID ?? this.currentSession?.id) !== sessionID) return false
    // 侧栏先绑定新标签，再请求历史。这期间旧会话的元数据仍可能留在宿主。
    const surface = this.opts.surface
    const key = surface?.coordinator.keyForSurface(surface.id)
    return !key || (key.kind === "session" && key.id === sessionID)
  }

  private setCurrentSession(session: Session | null): void {
    const dir = this.getIndexingDirectory()
    const ids = new Set([this.currentSession?.id, session?.id])
    for (const id of ids) {
      if (id) this.refreshes.set(id, (this.refreshes.get(id) ?? 0) + 1)
    }
    this.currentSession = session
    this.opts.tabTitle?.(nativeTitle(session))
    const surface = this.opts.surface
    if (surface && session) {
      surface.coordinator.bindSurface(
        surface.id,
        { kind: "session", id: session.id },
        {
          title: session.title,
          directory: this.getWorkspaceDirectory(session.id),
        },
      )
    }
    this.updateIndexingTarget(dir)
  }

  private checkpoint(sid: string, run: () => Promise<void>): void {
    const prior = this.checkpoints.get(sid) ?? Promise.resolve()
    const pending = prior.catch(() => undefined).then(run)
    const cleanup = () => {
      if (this.checkpoints.get(sid) === pending) this.checkpoints.delete(sid)
    }
    this.checkpoints.set(sid, pending)
    void pending.then(cleanup, (error) => {
      console.error("[ChipMate New] checkpoint mutation failed:", error)
      cleanup()
    })
  }

  private stopCurrentSessionProcesses(next?: string): void {
    const sid = this.contextSessionID ?? this.currentSession?.id
    if (!sid || sid === next) return
    const session = this.currentSession?.id === sid ? this.currentSession : undefined
    void stopSessionProcesses(this.client, sid, this.getSessionDirectory(sid, session))
  }

  private sendRemoteStatus(): void {
    const s = this.remoteService?.getState()
    if (s) this.postMessage({ type: "remoteStatus", enabled: s.enabled, connected: s.connected })
  }
  private focusSession(id?: string): void {
    this.streams.focus(id)
    this.registerPresence()
  }

  /**
   * Report presence for this provider: the focused session is visible, and
   * open local tab sessions (plus the focused one) stay attached even while
   * the view is hidden.
   */
  private registerPresence(): void {
    if (this.opts.disableViewedRegistration) return
    const focused = this.streams.focused
    this.connectionService.registerVisible(this.instanceId, focused ? [focused] : [])
    const attached = new Set(this.openSessionIds)
    if (focused) attached.add(focused)
    this.connectionService.registerAttached(this.instanceId, [...attached])
  }

  public setStreamVisibility(active: boolean): void {
    this.visibleTaskStreams.setActive(active)
  }

  public setProjectDirectory(directory: string | null): void {
    if (this.projectDirectory === directory) return
    const dir = this.getIndexingDirectory()
    this.projectDirectory = directory
    this.postMessage({ type: "workspaceDirectoryChanged", directory: directory ?? "" })
    this.requirements.clear()
    this.updateIndexingTarget(dir)
  }

  public setDiffVirtualProvider(provider: import("./DiffVirtualProvider").DiffVirtualProvider): void {
    this.diffVirtualProvider = provider
  }

  getTelemetryProperties(): Record<string, unknown> {
    return {
      appName: "chipmate",
      appVersion: this.extensionVersion,
      platform: "vscode",
      editorName: vscode.env.appName,
      vscodeVersion: vscode.version,
      machineId: vscode.env.machineId,
      vscodeIsTelemetryEnabled: vscode.env.isTelemetryEnabled,
    }
  }

  /**
   * Convenience getter that returns the shared SDK ChipMateClient or null if not yet connected.
   * Preserves the existing null-check pattern used throughout handler methods.
   */
  private get client(): ChipMateClient | null {
    try {
      return this.connectionService.getClient()
    } catch {
      return null
    }
  }

  private postConnectionState(error: unknown = this.connectionService.getConnectionError()): void {
    this.postMessage({
      type: "connectionState",
      state: this.connectionState,
      ...(this.connectionState === "error" && {
        error: getErrorMessage(error) || "Connection to CLI backend lost. Retry to reconnect.",
        ...(error instanceof ServerStartupError && {
          userMessage: error.userMessage,
          userDetails: error.userDetails,
        }),
      }),
    })
  }

  private openMarketplacePanel(directory: unknown): void {
    if (typeof directory === "string" && directory) {
      vscode.commands.executeCommand("chipmate.v2.marketplaceButtonClicked", directory)
      return
    }
    vscode.commands.executeCommand("chipmate.v2.marketplaceButtonClicked", this.projectDirectory)
  }

  // Strip metadata unused by the webview to keep session switches fast.
  // Logic in chipmate-provider/slim-metadata.ts.
  private slimInfo<T>(info: T): T {
    if (!this.slimEditMetadata) return info
    return slimInfo(info)
  }

  private slimPart<T>(part: T): T {
    if (!this.slimEditMetadata) return part
    return slimPart(part)
  }

  private slimParts<T>(parts: T[]) {
    if (!this.slimEditMetadata) return parts
    return slimParts(parts)
  }

  private get forkCtx() {
    return {
      connection: this.connectionService,
      post: (msg: Record<string, unknown> & { type: string }) =>
        this.postMessage(msg as Parameters<typeof this.postMessage>[0]),
      register: (session: Session) => this.registerForkedSession(session),
      forked: (session: Session, sourceID: string) =>
        this.postMessage({ type: "sessionForked", sessionID: session.id, forkedFromID: sourceID }),
      status: (sessionID: string) => this.sessionStatusMap.get(sessionID),
      directory: (sessionID: string) => this.getWorkspaceDirectory(sessionID),
      coordinator: this.opts.sessionForks,
      ownerID: this.opts.forkOwnerID ?? this.opts.surface?.id ?? "sidebar",
    }
  }

  private get removeConfigItemCtx() {
    return {
      connection: this.connectionService,
      project: () => this.getProjectDirectory(this.currentSession?.id),
      directory: () => this.getWorkspaceDirectory(),
      remove: this.marketplaceRemove,
      refresh: async () => {
        this.cachedAgentsMessage = null
        this.cachedConfigMessage = null
        await Promise.all([this.fetchAndSendAgents(), this.fetchAndSendConfig()])
        this.requirements.clear()
      },
      storage: this.extensionContext?.globalStorageUri,
    }
  }

  private async syncWebviewState(reason: string): Promise<void> {
    const serverInfo = this.connectionService.getServerInfo()
    console.log("[ChipMate New] ChipMateProvider: 🔄 syncWebviewState()", {
      reason,
      isWebviewReady: this.isWebviewReady,
      connectionState: this.connectionState,
      hasClient: !!this.client,
      hasServerInfo: !!serverInfo,
    })

    if (!this.isWebviewReady) {
      console.log("[ChipMate New] ChipMateProvider: ⏭️ syncWebviewState skipped (webview not ready)")
      return
    }

    // Always push connection state first so the UI can render appropriately.
    this.postConnectionState()
    pushTelemetryState((m) => this.postMessage(m))

    // Re-send ready so the webview can recover after refresh.
    if (serverInfo) {
      const langConfig = vscode.workspace.getConfiguration("chipmate.v2")
      this.postMessage({
        type: "ready",
        serverInfo,
        extensionVersion: this.extensionVersion,
        vscodeLanguage: vscode.env.language,
        languageOverride: langConfig.get<string>("language"),
        workspaceDirectory: this.getProjectDirectory(this.currentSession?.id),
      })
    }

    // Always attempt to fetch+push profile when connected.
    // Profile returns 401 when user isn't logged into ChipMate Gateway — that's expected.
    // Use fire-and-forget (no throwOnError) to match old getProfile() which returned null on error.
    if (this.connectionState === "connected" && this.client) {
      if (this.opts.initialPanel?.view === "settings") {
        // 设置仅需在途状态提示。后台账号页和聊天历史不阻塞设置面板。
        void this.seedSessionStatusMap(true)
        return
      }
      const internal = isInternalOfflineBuild()
      if (internal) {
        this.postMessage({ type: "profileData", data: null })
      }
      if (!internal) {
        console.log("[ChipMate New] ChipMateProvider: 👤 syncWebviewState fetching profile...")
        const profileResult = await retry(() => this.client!.chipmate.profile())
        const profileData = profileResult.data ?? null
        console.log("[ChipMate New] ChipMateProvider: 👤 syncWebviewState profile:", profileData ? "received" : "null")
        this.postMessage({
          type: "profileData",
          data: profileData,
        })
      }

      if (this.currentSession) {
        this.refreshSessionDetails(this.currentSession.id, this.getWorkspaceDirectory(this.currentSession.id))
      }

      // Re-send cached worktree stats and git status after webview reload.
      if (this.cachedStats) this.postMessage(this.cachedStats)
      this.postMessage({ type: "gitStatus", repo: this.cachedGitRepo })

      // Seed session status map so the Settings panel knows about already-running sessions.
      // Must run after webview is ready (postMessage is a no-op before that).
      // Revision guards make absence reconciliation safe even after a reload:
      // a newer SSE event can never be overwritten by this HTTP snapshot.
      void this.seedSessionStatusMap(true)

      this.sendRemoteStatus()
    }
  }

  public resolveWebviewView(
    webviewView: vscode.WebviewView,
    _context: vscode.WebviewViewResolveContext,
    _token: vscode.CancellationToken,
  ) {
    this.isWebviewReady = false
    this.webview = webviewView.webview
    setColleagueToolbarUnread()
    webviewView.onDidDispose(() => {
      if (this.webview === webviewView.webview) setColleagueToolbarUnread()
    })
    this.registerHistoryBudget()
    this.enterpriseTitle?.dispose()
    this.enterpriseTitle = bindEnterpriseAccountTitle(webviewView, enterpriseLogin(), (message) =>
      this.postMessage(message),
    )

    webviewView.webview.options = {
      enableScripts: true,
      localResourceRoots: [this.extensionUri],
    }

    bindAppearance(webviewView)
    bindRemoteSound(webviewView, this.extensionUri)
    webviewView.webview.html = this._getHtmlForWebview(webviewView.webview, true)
    this.setupWebviewMessageHandler(webviewView.webview)

    this.setSidebarVisible(webviewView.visible)
    this.visibilityDisposable?.dispose()
    this.visibilityDisposable = webviewView.onDidChangeVisibility(() => {
      this.setSidebarVisible(webviewView.visible)
      if (this.statsPoller) {
        this.statsPoller.setEnabled(webviewView.visible)
        this.statsPoller.setVisible(webviewView.visible)
      }
      this.focusSession(webviewView.visible ? this.contextSessionID : undefined)
    })
    this.initializeConnection()
  }

  private setSidebarVisible(visible: boolean): void {
    this.postHistoryBudget(visible)
    this.setStreamVisibility(visible)
    vscode.commands.executeCommand("setContext", "chipmate.v2.sidebarVisible", visible)
  }

  /** Resolve a WebviewPanel for displaying ChipMate in an editor tab. */
  public resolveWebviewPanel(panel: vscode.WebviewPanel): void {
    // WebviewPanel can be restored/reloaded; ensure we don't treat it as ready prematurely.
    this.isWebviewReady = false
    this.webview = panel.webview
    this.registerHistoryBudget()
    this.historyVisible = panel.visible

    panel.webview.options = {
      enableScripts: true,
      localResourceRoots: [this.extensionUri],
    }

    bindAppearance(panel, this.opts.surface ? (action) => {
      void this.waitForReady().then(() => this.postMessage({ type: "action", action: action === "new" ? "plusButtonClicked" : "historyButtonClicked" }))
    } : undefined)
    bindRemoteSound(panel, this.extensionUri)
    this.setupWebviewMessageHandler(panel.webview)

    panel.webview.html = this._getHtmlForWebview(panel.webview)
    this.viewStateDisposable?.dispose()
    this.viewStateDisposable = this.visibleTaskStreams.bindPanel(panel, () => {
      this.postHistoryBudget(panel.visible)
      if (this.opts.disableViewedRegistration) return
      const id = this.contextSessionID
      this.streams.focus(panel.visible ? id : undefined)
      this.connectionService.registerVisible(this.instanceId, panel.visible && id ? [id] : [])
    })
    this.initializeConnection()
  }

  private registerForkedSession(session: Session): void {
    // 原会话草稿由 Webview 确认保存后再切换，提前绑定分支会使原会话 token 失效。
    this.trackedSessionIds.add(session.id)
    this.postMessage({ type: "sessionCreated", session: this.sessionToWebview(session) })
  }

  /** Register a session created externally and notify the webview. */
  public registerSession(session: Session, activate = false, draftID?: string): void {
    this.stopCurrentSessionProcesses(session.id)
    this.setCurrentSession(session)
    this.contextSessionID = session.id
    this.trackedSessionIds.add(session.id)
    this.postMessage({
      type: "sessionCreated",
      session: this.sessionToWebview(session),
      ...(activate ? { activate: true } : {}),
      ...(draftID ? { draftID } : {}),
    })
  }

  /** Add a session ID to the tracked set without changing currentSession. */
  public trackSession(sessionId: string): void {
    this.trackedSessionIds.add(sessionId)
  }

  public loadMessages(sessionID: string): Promise<void> {
    // Sub-agent viewers share the normal paginated transcript and preserve
    // live deltas that arrive while the initial page is loading.
    return this.handleLoadMessages(sessionID, { preserveStream: true })
  }

  /**
   * Register a directory override for a session (e.g., worktree path).
   * When set, all operations for this session use this directory instead of the workspace root.
   */
  public setSessionDirectory(sessionId: string, directory: string): void {
    const dir = this.getIndexingDirectory()
    const previous = this.getWorkspaceDirectory(sessionId)
    this.aborts.preserve(sessionId, this.sessionStatusMap.get(sessionId), previous)
    this.indexing.authoritative.add(sessionId)
    this.indexing.local.delete(sessionId)
    this.sessionDirectories.set(sessionId, directory)
    if (previous !== directory) this.requirements.clear()
    this.updateIndexingTarget(dir)
    if (this.connectionState === "connected") void this.fetchAndSendSandboxStatus(sessionId)
  }

  public markSessionLocal(sessionId: string): void {
    const dir = this.getIndexingDirectory()
    this.aborts.preserve(sessionId, this.sessionStatusMap.get(sessionId), this.getWorkspaceDirectory(sessionId))
    this.sessionDirectories.delete(sessionId)
    this.indexing.authoritative.add(sessionId)
    this.indexing.local.add(sessionId)
    this.requirements.clear()
    this.updateIndexingTarget(dir)
    if (this.connectionState === "connected") void this.fetchAndSendSandboxStatus(sessionId)
  }

  public forgetSessionDirectory(sessionId: string): void {
    const dir = this.getIndexingDirectory()
    this.sessionDirectories.delete(sessionId)
    this.indexing.authoritative.delete(sessionId)
    this.indexing.local.delete(sessionId)
    this.requirements.clear()
    this.updateIndexingTarget(dir)
  }

  /** Exposes the session→directory map so callers outside the webview can resolve worktree paths. */
  public getSessionDirectories(): ReadonlyMap<string, string> {
    return this.sessionDirectories
  }

  public async getSessionInfo(sessionId: string): Promise<Session | undefined> {
    await this.initializeConnection()
    const client = this.client
    if (!client) return
    const directory = this.getWorkspaceDirectory(sessionId)
    return retry(() => client.session.get({ sessionID: sessionId, directory }, { throwOnError: true }))
      .then((result) => result.data)
      .catch((error: unknown) => {
        console.warn("[ChipMate New] ChipMateProvider: Failed to resolve managed session:", error)
        return undefined
      })
  }

  private canPredictPrompt(sessionID: string): boolean {
    const surface = this.opts.surface
    if (surface?.kind === "sidebar") return true
    return surface?.kind === "main-editor"
      && this.currentSession?.id === sessionID
      && !!sideChatMetadata(this.currentSession.metadata)
      && this.matchesSessionSelection(sessionID)
  }

  public isSideChat(): boolean {
    return !!this.opts.pendingSideChat || !!sideChatMetadata(this.currentSession?.metadata)
  }

  /** Return the currently active session ID, if any. */
  public getCurrentSessionId(): string | undefined {
    return this.currentSession?.id ?? undefined
  }

  /**
   * Re-fetch and send the full session list to the webview.
   * Called by AgentManagerProvider after worktree recovery completes.
   */
  public refreshSessions(): void {
    void this.handleLoadSessions()
  }

  /** Register a listener invoked when a plan follow-up session is adopted. */
  public onFollowupAdopted(cb: (session: Session, directory: string) => void): void {
    this.followupListeners.push(cb)
  }

  /** Recover permission/question prompts after sessions and directories are tracked. */
  public recoverPendingPrompts(): void {
    this.promptRecoveryQueued = true
    if (!this.isWebviewReady) return
    if (!this.client) return
    if (this.promptRecovery) return

    this.promptRecovery = this.flushPendingPrompts().finally(() => {
      this.promptRecovery = null
      if (this.promptRecoveryQueued && this.isWebviewReady && this.client) this.recoverPendingPrompts()
    })
  }

  private trackOpenSessions(ids: string[]): void {
    const next = new Set(ids)
    for (const id of this.openSessionIds) {
      if (!next.has(id)) this.trackedSessionIds.delete(id)
    }
    this.openSessionIds.clear()
    for (const id of next) {
      this.openSessionIds.add(id)
      this.trackedSessionIds.add(id)
    }
    const now = Date.now()
    for (const [key, session] of this.draftSessions) {
      if (next.has(session.sid) || session.expires <= now) this.draftSessions.delete(key)
    }
    this.registerPresence()
    this.recoverPendingPrompts()
  }

  private async flushPendingPrompts(): Promise<void> {
    while (this.promptRecoveryQueued && this.isWebviewReady) {
      if (!this.client) return
      this.promptRecoveryQueued = false
      const client = this.client
      const current = this.currentAccount()
      const requestId = crypto.randomUUID()
      // 对账只处理发起查询时已跟踪的会话和已显示的请求。
      const scopes = new Set(this.trackedSessionIds)
      if (this.contextSessionID) scopes.add(this.contextSessionID)
      if (this.currentSession?.id) scopes.add(this.currentSession.id)
      this.postMessage({ type: "pendingPromptsReconcileStart", requestId, sessionIDs: [...scopes] })
      const post = (message: unknown) => { if (current() && client === this.client) this.postMessage(message) }
      const [permissions, questions] = await Promise.all([
        fetchAndSendPendingPermissions({ ...this.permissionCtx, postMessage: post }),
        fetchAndSendPendingQuestions({ ...this.questionCtx, postMessage: post }),
        fetchAndSendPendingSuggestions({ ...this.questionCtx, postMessage: post }),
      ])
      post({ type: "pendingPromptsReconciled", requestId,
        permissionIDs: permissions?.complete ? [...permissions.seen] : undefined,
        questionIDs: questions?.complete ? [...questions.seen] : undefined,
      })
    }
  }

  public openCloudSession(sessionId: string): void {
    this.postMessage({ type: "openCloudSession", sessionId })
  }

  public selectChipMateModel(modelID?: string, agent?: string): void {
    if (!modelID && !agent) return
    this.pendingChipMateModel = { ...(modelID && { modelID }), ...(agent && { agent }) }
    this.flushPendingChipMateModel()
  }

  public setContinueInWorktreeHandler(
    handler: (sessionId: string, progress: (status: string, detail?: string, error?: string) => void) => Promise<void>,
  ): void {
    this.continueInWorktreeHandler = handler
  }

  public setCreateWorktreeHandler(handler: (baseBranch?: string, branchName?: string) => Promise<void>): void {
    this.createWorktreeHandler = handler
  }

  public attachToWebview(
    webview: vscode.Webview,
    options?: { onBeforeMessage?: (msg: Record<string, unknown>) => Promise<Record<string, unknown> | null> },
  ): void {
    this.isWebviewReady = false
    this.webview = webview
    if (!this.autoApproveBridge) this.onBeforeMessage = options?.onBeforeMessage ?? null
    this.setupWebviewMessageHandler(webview)
    this.initializeConnection()
  }

  private enterpriseSubscription?: vscode.Disposable
  private submissionSubscription?: vscode.Disposable
  private enterpriseTitle?: ReturnType<typeof bindEnterpriseAccountTitle>

  public openColleagueChat(): void {
    this.postMessage({ type: "colleagueOpen" })
  }

  public openEnterpriseAccount(): void {
    this.enterpriseTitle?.open()
  }

  private setupWebviewMessageHandler(webview: vscode.Webview): void {
    this.submissionSubscription?.dispose()
    const surfaces = this.opts.surface?.coordinator ?? this.connectionService.sessionSurfaces
    this.submissionSubscription = surfaces?.onSubmissionResolved((message) => {
      if (this.contextSessionID !== message.key.id && this.currentSession?.id !== message.key.id &&
          !this.trackedSessionIds.has(message.key.id)) return
      if (!this.opts.surface) this.postMessage(message)
      if (message.result === "stopped") this.recoverPendingPrompts()
    })
    this.enterpriseSubscription?.dispose()
    this.pendingWebviewReady = undefined
    this.mainSurfaceBootstrapped = false
    this.webviewPageId = undefined
    let previous: LoginState | undefined = enterpriseLogin()?.snapshot()
    // 页面在恢复期间仍会请求只读数据。避免每个被拒请求再次广播同一登录状态。
    // 显式状态查询（含页面重载）始终回复，带编号的统计同步仍单独确认。
    let lastAuth: string | undefined
    const postAuth = (state: LoginState, requested = false) => {
      const signature = JSON.stringify(state)
      if (!requested && lastAuth === signature) return
      lastAuth = signature
      this.postMessage({ type: "enterpriseAuthState", state })
    }
    this.enterpriseSubscription = enterpriseLogin()?.onDidChange((state) => {
      if (this.opts.surface?.kind === "sidebar" &&
        (previous?.accountScope !== state.accountScope || (previous?.authenticated && !state.authenticated)))
        setColleagueToolbarUnread()
      if (previous?.accountScope && previous.accountScope !== state.accountScope) {
        this.clearPreviousAccount()
        this.mainSurfaceBootstrapped = false
        if (this.isWebviewReady) this.pendingWebviewReady = webview
        this.isWebviewReady = false
      }
      postAuth(state)
      const sameConnection = previous?.phase === "recovering" && previous.accountScope === state.accountScope &&
        this.connectionState === "connected"
      if (state.authenticated && !previous?.authenticated && !sameConnection)
        void this.initializeConnection().catch(() => undefined)
      previous = state
      if (state.phase === "ready") void this.finishWebviewReady()
    })
    for (const capture of this.terminalCaptures.values()) capture.abort()
    this.terminalCaptures.clear()
    this.webviewMessageDisposable?.dispose()
    this.autocompleteConfigDisposable?.dispose()
    this.autocompleteConfigDisposable = watchAutocompleteConfig((msg) => this.postMessage(msg), this.extensionContext)
    this.indexingConfigDisposable?.dispose()
    this.indexingConfigDisposable = watchIndexingConfig((msg) => this.postMessage(msg))
    this.chatConfigDisposable?.dispose()
    this.chatConfigDisposable = watchChatConfig((msg) => this.postMessage(msg))
    this.throughputConfigDisposable?.dispose()
    this.throughputConfigDisposable = watchThroughputConfig((msg) => this.postMessage(msg))
    this.telemetryStateDisposable?.dispose()
    this.telemetryStateDisposable = watchTelemetryState((msg) => this.postMessage(msg))
    this.colleagueMessaging?.dispose()
    this.colleagueMessaging = this.extensionContext && new ColleagueMessaging(this.extensionContext, this.connectionService,
      this.opts.surface?.kind === "sidebar" ? (unread, available) => {
        setColleagueToolbarUnread(available ? unread : undefined)
      } : undefined)
    // Protocol dispatch intentionally remains centralized so every webview message has one ordered routing path.
    // eslint-disable-next-line complexity
    this.webviewMessageDisposable = webview.onDidReceiveMessage(async (message) => {
      if (message.type === "colleagueCancel") {
        this.colleagueMessaging?.cancel(message.id, message.keepPartial === true)
        return
      }
      if (message.type === "colleagueRequest") {
        await this.colleagueMessaging?.handle(message, message.accountScope, (id) => this.getWorkspaceDirectory(id),
          () => this.webview === webview && this.historyVisible,
          (reply) => { void webview.postMessage(reply) })
        return
      }
      if (message.type === "cancelTerminalContext") {
        this.terminalCaptures.get(message.requestId)?.abort()
        return
      }
      const login = enterpriseLogin()
      const traceSend = ["sendMessage", "sendCommand", "importAndSend", "importAndSendCommand"].includes(message.type) &&
        typeof message.operationId === "string"
      const timing = traceSend ? submissionTiming(message.operationId, message.messageID, this.promptObservations) : undefined
      if (traceSend && typeof message.dispatchId === "string") {
        this.postMessage({ type: "diagnostics.sendReceived", dispatchId: message.dispatchId, operationId: message.operationId })
      }
      if (traceSend) conversationDiagnostic({
        stage: "send-received", requestId: message.dispatchId, operationId: message.operationId, sessionID: message.sessionID ?? message.draftID,
        messageID: message.messageID, surfaceId: this.conversationSurfaceId,
      })
      if (message.type?.startsWith("enterpriseAuth")) {
        if (message.type === "enterpriseAuthStatus") this.enterpriseTitle?.ready()
        if (message.type === "enterpriseAuthSync") {
          try {
            await login?.statistics.flush(true)
          } catch (error) {
            const state = login?.snapshot() ?? { authenticated: false, statistics: { pending: 0, lost: 0 } }
            this.postMessage({
              type: "enterpriseAuthState",
              requestId: message.requestId,
              state: { ...state, statistics: { ...state.statistics, error: getErrorMessage(error) } },
            })
            return
          }
          this.postMessage({
            type: "enterpriseAuthState",
            requestId: message.requestId,
            state: login?.snapshot() ?? { authenticated: false },
          })
          return
        }
        if (message.type === "enterpriseAuthLogin") await login?.login()
        if (message.type === "enterpriseAuthOpenBrowser") await login?.openBrowser()
        if (message.type === "enterpriseAuthCopyLink") await login?.copyLoginLink()
        if (message.type === "enterpriseAuthCancel") login?.cancelLogin()
        if (message.type === "enterpriseAuthLogout" &&
            (!message.accountScope || message.accountScope === login?.snapshot().accountScope))
          await login?.logout()
        if (message.type === "enterpriseAuthDiagnostics")
          await vscode.commands.executeCommand("chipmate.v2.diagnostics.export")
        if (message.type === "enterpriseAuthConfigure")
          await vscode.commands.executeCommand("chipmate.v2.ldap.configure")
        postAuth(login?.snapshot() ?? { authenticated: false }, true)
        return
      }
      if (message.type === "webviewReady") {
        if (typeof message.pageId === "string") {
          if (this.webviewPageId === message.pageId) return
          this.webviewPageId = message.pageId
        }
        this.pendingWebviewReady = webview
        this.mainSurfaceBootstrapped = false
        if (this.extensionContext) {
          void recordUpdateWebviewReady(this.extensionContext, {
            version: message.extensionVersion,
            motionBaseUri: message.motionBaseUri,
            reducedMotion: message.reducedMotion,
          }).catch((error) => console.warn("[ChipMate New] 更新激活 Webview 回执记录失败", error))
        }
        this.postConnectionState()
        await this.finishWebviewReady()
        return
      }
      const auth = login?.snapshot()
      const accountScope: unknown = message.accountScope
      if (typeof accountScope === "string" && accountScope !== auth?.accountScope) return
      const surface = this.opts.surface
      if (
        surface && auth?.phase === "recovering" && !auth.loggedOut && auth.accountScope && accountScope === auth.accountScope &&
        (message.type === "sessionSurface.draft.flush" ||
          (message.type === "sessionSurface.draft.check" && message.draftKind === "barrier") ||
          (message.type === "sessionSurface.draft.update" && message.submissionId === undefined)) &&
        surface.coordinator.isAccount(auth.accountScope)
      ) {
        await surface.coordinator.handleMessage(surface.id, message)
        return
      }
      if (auth && (!auth.authenticated || auth.phase === "recovering") && message.type !== "abort" && message.type !== "stopSubmission" && !message.type?.startsWith("diagnostics.")) {
        postAuth(auth)
        if (message.type === "sideChat.composerSend") {
          this.postMessage({ type: "sideChat.composerResult", error: "请在登录恢复后重试，草稿已保留。" })
        }
        if (message.type === "sideChat.open") {
          this.postMessage({ type: "sideChat.failed", sessionID: message.sessionID, message: "正在恢复登录，请在连接恢复后重试。" })
        }
        if ((message.type === "loadSessions" || message.type === "loadMessages") && message.requestId) {
          this.postMessage({ type: "sessionReadFailed", requestId: message.requestId,
            ...(message.type === "loadMessages" ? { sessionID: message.sessionID } : {}),
          })
        }
        if (traceSend) this.rejectSurfaceSubmission(message as Record<string, unknown>)
        return
      }
      if (surface && isSessionSurfaceWebviewMessage(message)) {
        if (auth?.accountScope && accountScope !== auth.accountScope) return
        await surface.coordinator.handleMessage(surface.id, message)
        return
      }
      if (surface && !surface.coordinator.authorize(surface.id, message as Record<string, unknown>)) {
        if (traceSend) conversationDiagnostic({
          stage: "send-failed", operationId: message.operationId, sessionID: message.sessionID ?? message.draftID,
          messageID: message.messageID, result: "当前界面无写入权限",
        })
        this.rejectSurfaceSubmission(message as Record<string, unknown>)
        return
      }
      if (message.type === "stopSubmission") {
        await this.handleStopSubmission(message)
        return
      }
      if (message.type === "requestTerminalContext") {
        await this.handleTerminalContext(message)
        return
      }
      if (
        await diagnosticsService()?.handle(message, {
          key: this,
          surfaceId: this.conversationSurfaceId,
          directory: this.getWorkspaceDirectory(this.currentSession?.id) ?? "",
          sessionID: this.currentSession?.id,
          post: (reply) => this.postMessage(reply),
        })
      )
        return
      const intercepted = await interceptMessage(message, {
        workspaceDir: (sid) => this.getWorkspaceDirectory(sid ?? this.currentSession?.id),
        post: (m) => this.postMessage(m),
        error: getErrorMessage,
        before: this.onBeforeMessage,
      })
      if (intercepted === null) return
      message = intercepted
      if (message.type === "reviewCommentsAccepted") {
        acceptReviewDelivery(this, String(message.requestId))
        return
      }
      if (message.type === "chatSurfaceFocused") {
        focusChatSurface(this)
        return
      }

      if (
        await routeEarlyMessage(message, {
          question: this.questionCtx,
          client: this.client,
          connection: this.connectionService,
          dir: this.getWorkspaceDirectory(this.currentSession?.id),
          post: (msg) => this.postMessage(msg),
          exportTranscript: (sessionID) => this.handleExportSessionTranscript(sessionID),
          context: this.extensionContext,
          openSessions: (ids) => this.trackOpenSessions(ids),
        })
      ) {
        return
      }
      if (message.type === "turnChangesRequest" || message.type === "turnChangesMutate") {
        if (!this.client) {
          this.postMessage({
            type: "turnChangesResult",
            sessionID: message.sessionID,
            messageID: message.messageID,
            requestID: message.requestID,
            result: { ok: false, message: "后端尚未连接" },
          })
          return
        }
        const client = this.client
        const generation = this.connectionGeneration
        await handleTurnChanges(message, {
          client,
          directory: () =>
            resolveTurnChangesDirectory(client, message.sessionID, this.getWorkspaceDirectory(message.sessionID)),
          current: () => this.contextSessionID ?? this.currentSession?.id,
          authorize: () =>
            this.client === client &&
            this.connectionGeneration === generation &&
            (!surface || surface.coordinator.authorize(surface.id, message)),
          post: (reply) => this.postMessage(reply),
        })
        return
      }
      if (this.handleEditorOpenMessage(message)) return
      if (
        await handleWorkStyleMessage({
          message,
          connection: this.connectionService,
          directory: this.getWorkspaceDirectory(this.currentSession?.id),
          post: (msg) => this.postMessage(msg),
        })
      )
        return
      if (
        await handleSidebarWorktreeMessage(message, {
          post: (msg) => this.postMessage(msg),
          openAgentManager: () => vscode.commands.executeCommand("chipmate.v2.agentManagerOpen"),
          openAdvancedWorktree: () => vscode.commands.executeCommand("chipmate.v2.agentManager.advancedWorktree"),
          openChanges: (sessionId?: string, turnId?: string) =>
            vscode.commands.executeCommand("chipmate.v2.showChanges", { sessionId, turnId, directory: this.getWorkspaceDirectory(sessionId), origin: this.getSurfaceId() }),
          currentSessionId: this.currentSession?.id,
          createWorktree: async (baseBranch, branchName) => {
            await this.createWorktreeHandler?.(baseBranch, branchName)
          },
          continueInWorktree: this.continueInWorktreeHandler ?? undefined,
        })
      ) {
        return
      }
      if (handleInternalOfflineAuth(message, (msg) => this.postMessage(msg))) return
      if (await this.handleModelSelectorExpandedMessage(message)) return
      this.visibleTaskStreams.handle(message)
      if (await this.handleMemoryMessage(message)) return
      await this.handleChipmateUpdateMessage(message)
      if (await this.handleIndexingMessage(message)) return
      switch (message.type) {
        case "sendMessage": {
          const msg = message as typeof message & ContextMessage
          await this.handleSendMessage(
            message.text,
            typeof message.messageID === "string" ? message.messageID : undefined,
            message.sessionID,
            typeof message.draftID === "string" ? message.draftID : undefined,
            message.providerID,
            message.modelID,
            message.agent,
            message.variant,
            parseMessageFiles(message.files),
            parseReview(message.review, message.text),
            typeof message.agentManagerContext === "string" ? message.agentManagerContext : undefined,
            typeof msg.contextDirectory === "string" ? msg.contextDirectory : undefined,
            typeof message.sessionSurfaceDraftRevision === "number" ? message.sessionSurfaceDraftRevision : undefined,
            validSelections(message.selections, message.text, parseReview(message.review, message.text)),
            timing,
          )
          break
        }
        case "sendCommand": {
          const msg = message as typeof message & ContextMessage
          await this.handleSendCommand(
            message.command,
            message.arguments,
            typeof message.messageID === "string" ? message.messageID : undefined,
            message.sessionID,
            typeof message.draftID === "string" ? message.draftID : undefined,
            message.providerID,
            message.modelID,
            message.agent,
            message.variant,
            parseMessageFiles(message.files),
            typeof message.agentManagerContext === "string" ? message.agentManagerContext : undefined,
            typeof msg.contextDirectory === "string" ? msg.contextDirectory : undefined,
            typeof message.sessionSurfaceDraftRevision === "number" ? message.sessionSurfaceDraftRevision : undefined,
            timing,
          )
          break
        }
        case "abort": {
          const sessionID = message.sessionID ?? this.currentSession?.id
          const { operationId, messageID } = message
          conversationDiagnostic({ stage: "cancel-received", operationId, sessionID, messageID, result: "Webview" })
          this.cancelRetry(sessionID ?? "")
          try {
            const stopped = await this.handleAbort(sessionID, { operationId, messageID })
            conversationDiagnostic({ stage: "cancel-result", operationId, sessionID, messageID,
              result: stopped ? "整个会话已停止" : "整个会话的停止尚未确认" })
          } catch (error) {
            conversationDiagnostic({ stage: "cancel-result", operationId, sessionID, messageID, result: "停止失败" })
            throw error
          }
          break
        }
        case "revertSession":
          this.checkpoint(message.sessionID, () =>
            this.handleRevertSession(message.sessionID, message.messageID, message.partID),
          )
          break
        case "unrevertSession":
          this.checkpoint(message.sessionID, () => this.handleUnrevertSession(message.sessionID))
          break
        case "deleteMessage":
          await this.handleDeleteMessage(message.sessionID, message.messageID)
          break
        case "permissionResponse":
          await handlePermissionResponse(
            this.permissionCtx,
            message.permissionId,
            message.sessionID,
            message.response,
            message.approvedAlways,
            message.deniedAlways,
            message.interactive,
          )
          break
        case "createSession":
          await this.handleCreateSession()
          break
        case "clearSession":
          this.stopCurrentSessionProcesses()
          this.contextSessionID = undefined
          this.setCurrentSession(null)
          this.focusSession()
          break
        case "cancelInputDirectory":
          if (this.directoryRead && this.directoryRead.id === message.requestId) this.directoryRead.abort.abort()
          break
        case "inputDirectory": {
          this.directoryRead?.abort.abort()
          const { sessionID, requestId, before, search } = message
          const abort = new AbortController()
          this.directoryRead = { id: requestId, abort }
          const loads = this.historyLoads.get(sessionID) ?? new Set<AbortController>()
          this.historyLoads.set(sessionID, loads)
          loads.add(abort)
          try {
            if (!this.client) throw new Error("后端尚未连接")
            const result = await this.client.session.inputPage({ sessionID, directory: this.getWorkspaceDirectory(sessionID), before, search }, { throwOnError: true, signal: abort.signal })
            if (!abort.signal.aborted) this.postMessage({ type: "inputDirectory", requestId, sessionID, ...result.data })
          } catch (error) {
            if (!abort.signal.aborted) this.postMessage({ type: "inputDirectory", requestId, sessionID, error: getErrorMessage(error) })
          } finally {
            if (this.directoryRead?.abort === abort) this.directoryRead = undefined
            loads.delete(abort)
            if (!loads.size && this.historyLoads.get(sessionID) === loads) this.historyLoads.delete(sessionID)
          }
          break
        }
        case "cancelHistorySearch":
          this.historySearchAbort?.abort()
          this.historySearchAbort = undefined
          break
        case "historySearchPage": {
          this.historySearchAbort?.abort()
          const request = message
          const generation = this.historyGenerations.get(request.sessionID) ?? 0
          const abort = new AbortController()
          this.historySearchAbort = abort
          const loads = this.historyLoads.get(request.sessionID) ?? new Set<AbortController>()
          loads.add(abort)
          this.historyLoads.set(request.sessionID, loads)
          try {
            if (!this.client) throw new Error("后端尚未连接")
            const page = await fetchMessagePage(this.client, { sessionID: request.sessionID, workspaceDir: this.getWorkspaceDirectory(request.sessionID), limit: MESSAGE_PAGE_LIMIT, before: request.before, signal: abort.signal, ownOnly: this.isSideChat() })
            if (!abort.signal.aborted && generation === (this.historyGenerations.get(request.sessionID) ?? 0))
              this.postMessage({ type: "historySearchPage", requestId: request.requestId, cursor: page.cursor, messages: page.items.map((m) => ({ ...this.slimInfo(m.info), parts: this.slimParts(m.parts), createdAt: new Date(m.info.time.created).toISOString() })) })
          } catch (error) {
            if (!abort.signal.aborted) this.postMessage({ type: "historySearchPage", requestId: request.requestId, error: getErrorMessage(error) })
          } finally {
            if (this.historySearchAbort === abort) this.historySearchAbort = undefined
            loads.delete(abort)
            if (!loads.size && this.historyLoads.get(request.sessionID) === loads) this.historyLoads.delete(request.sessionID)
          }
          break
        }
        case "cancelHistoryBody":
          this.historyBodies.get(message.requestId)?.abort()
          this.historyBodies.delete(message.requestId)
          break
        case "readHistoryBody": {
          const request = message
          if (this.historyBodies.size >= 8) {
            this.postMessage({ type: "historyBody", requestId: request.requestId, error: "正文读取请求较多，请等待当前读取结束后重试。" })
            break
          }
          const generation = this.historyGenerations.get(request.sessionID) ?? 0
          const abort = new AbortController()
          this.historyBodies.set(request.requestId, abort)
          const loads = this.historyLoads.get(request.sessionID) ?? new Set<AbortController>()
          loads.add(abort)
          this.historyLoads.set(request.sessionID, loads)
          try {
            if (!this.client) throw new Error("后端尚未连接")
            const result = await this.client.session.bodyChunk({
              sessionID: request.sessionID, messageID: request.messageID, partID: request.partID,
              directory: this.getWorkspaceDirectory(request.sessionID), offset: String(request.offset), limit: "32768",
              format: request.format,
            }, { throwOnError: true, signal: abort.signal })
            if (!abort.signal.aborted && generation === (this.historyGenerations.get(request.sessionID) ?? 0))
              this.postMessage({ type: "historyBody", requestId: request.requestId, ...result.data })
          } catch (error) {
            if (!abort.signal.aborted) this.postMessage({ type: "historyBody", requestId: request.requestId, error: getErrorMessage(error) })
          } finally {
            this.historyBodies.delete(request.requestId)
            loads.delete(abort)
            if (!loads.size && this.historyLoads.get(request.sessionID) === loads) this.historyLoads.delete(request.sessionID)
          }
          break
        }
        case "releaseSessionCache":
          this.releaseHistory(message.sessionID, message.generation)
          break
        case "loadMessages":
          // Don't await: allow parallel loads so rapid session switching
          // isn't blocked by slow responses for earlier sessions.
          void this.handleLoadMessages(message.sessionID, {
            around: message.around,
            mode: message.mode,
            before: message.before,
            limit: message.limit,
            requestId: message.requestId,
            recoveryId: message.recoveryId,
          })
          break
        case "syncSession":
          this.handleSyncSession(message.sessionID, message.parentSessionID).catch((e) =>
            console.error("[ChipMate New] handleSyncSession failed:", e),
          )
          break
        case "loadSessions":
          void this.handleLoadSessions(message.requestId, message.recoveryId)
          break
        case "requestSessionModelUsage":
          void this.fetchAndSendSessionModelUsage(message.sessionID, message.requestID)
          break
        case "login": {
          const attempt = ++this.loginAttempt
          await handleLogin(this.authCtx, attempt, () => this.loginAttempt)
          break
        }
        case "cancelLogin":
          this.loginAttempt++
          this.postMessage({ type: "deviceAuthCancelled" })
          break
        case "logout":
          await handleLogout(this.authCtx)
          break
        case "setOrganization":
          if (typeof message.organizationId === "string" || message.organizationId === null) {
            await handleSetOrganization(this.authCtx, message.organizationId)
          }
          break
        case "refreshProfile":
          await handleRefreshProfile(this.authCtx)
          break
        case "openSettingsPanel":
          vscode.commands.executeCommand("chipmate.v2.settingsButtonClicked", message.tab)
          break
        case "openChipMateClaw":
          vscode.commands.executeCommand("chipmate.v2.chipmateClawOpen")
          break
        case "openVSCodeSettings":
          vscode.commands.executeCommand("workbench.action.openSettings", message.query)
          break
        case "openConfigFile":
          await openConfig(
            message.scope,
            message.labels,
            this.getProjectDirectory(this.currentSession?.id),
            this.extensionContext?.globalStorageUri.fsPath,
          )
          break
        case "openMarketplacePanel":
          this.openMarketplacePanel(message.directory)
          break
        case "sideChat.composerReady": {
          const pending = this.opts.pendingSideChat
          if (pending) this.recordStreamDiagnostic({
            stage: "side-input-ready", operationId: pending.operationID, sessionID: pending.parent,
          }, pending.directory)
          break
        }
        case "sideChat.composerSend":
          await this.sendEarlySideChat(message.text, message.messageID)
          break
        case "sideChat.retry": {
          const retry = this.retrySidePreparation
          if (!retry) break
          this.retrySidePreparation = undefined
          this.pendingSideReady = this.prepareSideDeferred()
          await retry()
          break
        }
        case "sideChat.activity.read": {
          const side = this.currentSession
          const client = this.client
          if (!client || !side || message.sessionID !== side.id || !sideChatMetadata(side.metadata)) break
          const generation = this.connectionGeneration
          const account = this.currentAccount()
          const reply = { type: "sideChat.activity.result", sessionID: side.id, request: message.request }
          try {
            const result = await client.session.sideActivity({ sessionID: side.id, directory: this.getSessionDirectory(side.id, side) },
              { signal: AbortSignal.timeout(4500) })
            if (account() && this.currentSession?.id === side.id && generation === this.connectionGeneration) {
              this.postMessage({ ...reply, data: result.data, error: result.data ? undefined : "当前后端无法提供主会话进展" })
            }
          } catch {
            if (account() && this.currentSession?.id === side.id && generation === this.connectionGeneration)
              this.postMessage({ ...reply, error: "连接中断，当前状态待确认" })
          }
          break
        }
        case "sideChat.open":
          await this.openSideChat(message)
          break
        case "forkSession":
          handleForkSession(this.forkCtx, message.sessionId, message.afterMessageId ?? message.messageId).catch((e) =>
            console.error("[ChipMate New] handleForkSession failed:", e),
          )
          break
        case "retryConnection":
          console.log("[ChipMate New] ChipMateProvider: 🔄 Retrying connection...")
          this.initializeConnection().catch((e) =>
            console.error("[ChipMate New] ChipMateProvider: ❌ Retry connection failed:", e),
          )
          break
        case "reload":
          this.handleReload().catch((e) => console.error("[ChipMate New] ChipMateProvider: Reload failed:", e))
          break
        case "openForgeConnections":
          await vscode.commands.executeCommand("chipmate.v2.forgeConnections")
          break
        case "openMyPullRequests":
          await vscode.commands.executeCommand("chipmate.v2.myPullRequests")
          break
        case "preparePrAutopilot":
          await vscode.commands.executeCommand("chipmate.v2.preparePrAutopilot", {
            action: {
              op: message.action, url: message.url, directory: this.getProjectDirectory(this.currentSession?.id),
              create: message.action === "create" && { head: message.head, base: message.base, title: message.title },
            },
            source: message.sessionID && message.sessionID === this.currentSession?.id && message.message
              ? { session: message.sessionID, message: message.message }
              : undefined,
          })
          break
        case "scheduledTaskAction":
          await vscode.commands.executeCommand("chipmate.v2.scheduledTaskAction", { action: message.action, taskID: message.taskID, sessionID: message.sessionID, directory: this.projectDirectory })
          break
        case "openSubAgentViewer":
          vscode.commands.executeCommand("chipmate.v2.openSubAgentViewer", message.sessionID, message.title)
          break
        case "saveImage":
          return saveImage(this.getWorkspaceDirectory(this.currentSession?.id), message)
        case "requestProviders":
          this.fetchAndSendProviders(true).catch((e) => console.error("[ChipMate New] fetchAndSendProviders failed:", e))
          break
        case "connectProvider":
        case "authorizeProviderOAuth":
        case "completeProviderOAuth":
        case "disconnectProvider":
        case "saveCustomProvider":
          await this.handleProviderAction(message)
          break
        case "anacondaDesktopStatus":
        case "anacondaDesktopOpen":
        case "anacondaDesktopSync":
        case "cancelAnacondaDesktopRequest":
          await this.anacondaDesktop.handle(message, {
            client: this.client,
            directory: this.getWorkspaceDirectory(),
            post: (reply) => this.postMessage(reply),
            refresh: () => this.fetchAndSendProviders(),
            error: getErrorMessage,
          })
          break
        case "fetchCustomProviderModels":
          this.handleFetchCustomProviderModels(message).catch((e) =>
            console.error("[ChipMate New] fetchCustomProviderModels failed:", e),
          )
          break
        case "compact":
          await this.handleCompact(message.sessionID, message.providerID, message.modelID)
          break
        case "requestAgents":
          this.fetchAndSendAgents().catch((e) => console.error("[ChipMate New] fetchAndSendAgents failed:", e))
          break
        case "setDocumentAgentScope":
          await this.handleSetDocumentAgentScope(message.sessionID, message.scope)
          break
        case "requestSkills":
          this.fetchAndSendSkills().catch((e) => console.error("[ChipMate New] fetchAndSendSkills failed:", e))
          break
        case "requestAgentRequirements":
          this.requirements
            .fetch({
              agent: message.agent,
              directory: message.directory,
              sessionID: message.sessionID,
              force: message.force === true,
            })
            .catch((e) => console.error("[ChipMate New] fetchAndSendAgentRequirements failed:", e))
          break
        case "commandIntroduction": {
          if (!this.extensionContext) break
          const result = await introductionStore(this.extensionContext.globalState).handle(this, message)
          if (result) this.postMessage(result)
          break
        }
        case "requestCommands":
          this.fetchAndSendCommands().catch((e) => console.error("[ChipMate New] fetchAndSendCommands failed:", e))
          break
        case "removeLocalSkill":
          await this.handleRemoveLocalSkill(message)
          break
        case "removeAgent":
          this.handleRemoveAgent(message.name).catch((e) =>
            console.error("[ChipMate New] handleRemoveAgent failed:", e),
          )
          break
        case "removeMcp":
          this.handleRemoveMcp(message.name).catch((e) => console.error("[ChipMate New] handleRemoveMcp failed:", e))
          break
        case "requestMcpStatus":
          this.fetchAndSendMcpStatus().catch((e) => console.error("[ChipMate New] fetchAndSendMcpStatus failed:", e))
          break
        case "connectMcp": {
          const c1 = this.client
          if (c1) {
            void McpOAuth.connectMcpServer(c1, message.name, this.getWorkspaceDirectory(), () =>
              this.refreshMcpStatus(),
            ).catch((e) => console.error("[ChipMate New] connectMcpServer failed:", e))
          }
          break
        }
        case "disconnectMcp": {
          const c2 = this.client
          if (c2) {
            void McpOAuth.disconnectMcpServer(c2, message.name, this.getWorkspaceDirectory(), () =>
              this.refreshMcpStatus(),
            ).catch((e) => console.error("[ChipMate New] disconnectMcpServer failed:", e))
          }
          break
        }
        case "authenticateMcp": {
          const c = this.client
          if (c) {
            void McpOAuth.authenticateMcpServer(c, message.name, this.getWorkspaceDirectory(), () =>
              this.refreshMcpStatus(),
            ).catch((e) => console.error("[ChipMate New] authenticateMcpServer failed:", e))
          }
          break
        }

        case "questionReply":
          this.noteFollowup(message.answers, message.sessionID)
          if (!(await handleQuestionReply(this.questionCtx, message.requestID, message.answers, message.sessionID))) {
            this.pendingFollowup = null
          }
          break
        case "questionReject":
          this.pendingFollowup = null
          await handleQuestionReject(this.questionCtx, message.requestID, message.sessionID)
          break
        case "sessionCostAlertResponse":
          await this.handleCostAlertResponse(message.sessionID, message.limit, message.response)
          break
        case "requestSandboxStatus":
          await this.fetchAndSendSandboxStatus(message.sessionID)
          break
        case "requestSandboxDefault":
          await this.fetchAndSendSandboxDefault(message.contextDirectory, message.requestID)
          break
        case "setSandboxDefault":
          await this.handleSetSandboxDefault(message.enabled, message.requestID, message.contextDirectory)
          break
        case "toggleSandbox":
          await this.handleToggleSandbox(message)
          break
        case "requestConfig":
          this.fetchAndSendConfig().catch((e) => console.error("[ChipMate New] fetchAndSendConfig failed:", e))
          break
        case "requestGlobalConfig":
          this.fetchAndSendGlobalConfig().catch((e) =>
            console.error("[ChipMate New] fetchAndSendGlobalConfig failed:", e),
          )
          break
        case "updateConfig":
          await this.handleUpdateConfig(
            message.config,
            message.projectConfig,
            message.requestId,
            message.globalUnset,
            message.projectUnset,
          )
          break
        case "memoryDebug":
          void MemoryDebug.append({
            event: message.event,
            operationId: message.requestId ? MemoryDebug.operation("settings-save", message.requestId) : undefined,
            data: message.data,
          })
          break
        case "setLanguage":
          await vscode.workspace
            .getConfiguration("chipmate.v2")
            .update("language", message.locale, vscode.ConfigurationTarget.Global)
          this.connectionService.notifyLanguageChanged(message.locale as string)
          break
        case "requestPromptPrediction":
        case "cancelPromptPrediction":
        case "promptPredictionShown":
          void this.promptPredictions.handle(message)
          break
        case "requestChatCompletion": {
          if (!this.chatAutocomplete) {
            this.chatAutocomplete = new ChatTextAreaAutocomplete(this.connectionService)
          }
          void this.chatAutocomplete.handle(
            { type: "requestChatCompletion", text: message.text, requestId: message.requestId },
            {
              postMessage: (msg: { type: "chatCompletionResult"; text: string; requestId: string }) =>
                this.postMessage(msg),
            },
          )
          break
        }
        case "requestFileSearch":
        case "requestSessionSearch":
        case "requestFilePicker":
        case "requestEditorReference":
          await this.handleContextRequest(message)
          break
        case "chatCompletionAccepted":
          this.chatAutocomplete?.telemetry.captureAcceptSuggestion(message.suggestionLength)
          break
        case "toggleRemote":
        case "setRemoteEnabled":
        case "requestRemoteStatus":
          this.remoteService
            ?.handleMessage(message.type, message.enabled)
            .then((s) => {
              if (s) this.sendRemoteStatus()
            })
            .catch((err) => console.error("[ChipMate New] remote message failed:", err))
          break
        case "deleteSession":
          await this.handleDeleteSession(message.sessionID)
          break
        case "renameSession":
          await this.handleRenameSession(message.sessionID, message.title)
          break
        case "requestAppearance":
        case "appearanceAction":
          break
        case "updateAppearance":
          try {
            await saveAppearance(message.appearance)
            for (const key of ["skin", "motion"] as const) {
              this.postMessage({
                type: "settingUpdated",
                key: `appearance.${key}`,
                value: message.appearance[key],
                requestId: message.requestId,
              })
            }
          } catch (error) {
            this.postMessage({
              type: "settingUpdateFailed",
              key: "appearance.skin",
              requestId: message.requestId,
              message: error instanceof Error ? error.message : String(error),
            })
          }
          break
        case "updateSetting":
          await this.handleUpdateSetting(message.key, message.value, message.requestId)
          break
        case "updateAutocompleteSelection":
          await this.handleAutocompleteSelection(message)
          break
        case "requestChipmateServerSettings":
          await this.sendChipmateServerSettings()
          break
        case "testChipmateServer": {
          const result = await testChipmateServer(message.baseUrl)
          this.postMessage({ type: "chipmateServerTestResult", requestId: message.requestId, result })
          break
        }
        case "requestPatentCenterSettings":
          this.postMessage({ type: "patentCenterSettingsLoaded", settings: patentCenterSettings() })
          break
        case "testPatentServer": {
          const result = await testPatentServer(message.baseUrl)
          this.postMessage({ type: "patentServerTestResult", requestId: message.requestId, result })
          break
        }
        case "runPatentCenterAction": {
          const result = await runPatentCenterAction(message.action, message.analysisModel, message.restartRunId)
          this.postMessage({
            type: "patentRadarActionCompleted",
            requestId: message.requestId,
            action: message.action,
            ...result,
          })
          break
        }
        case "requestPatentRadarActivity": {
          const requestId = message.requestId
          const directory = getWorkspaceRoot()
          if (!directory) {
            this.postMessage({
              type: "patentRadarActivityLoaded",
              requestId,
              run: null,
              error: "请先打开一个本地工作区",
            })
            break
          }
          try {
            const run = (await new PatentRadarClient(this.connectionService).list(directory))[0] ?? null
            this.postMessage({ type: "patentRadarActivityLoaded", requestId, run })
          } catch (error) {
            this.postMessage({
              type: "patentRadarActivityLoaded",
              requestId,
              run: null,
              error: patentRadarErrorMessage(error),
            })
          }
          break
        }
        case "cancelPatentRadarRun": {
          const directory = getWorkspaceRoot()
          if (!directory) {
            this.postMessage({
              type: "patentRadarCancelCompleted",
              requestId: message.requestId,
              run: null,
              error: "请先打开一个本地工作区",
            })
            break
          }
          try {
            const run = await new PatentRadarClient(this.connectionService).cancel(directory, message.runId)
            this.postMessage({ type: "patentRadarCancelCompleted", requestId: message.requestId, run })
          } catch (error) {
            this.postMessage({
              type: "patentRadarCancelCompleted",
              requestId: message.requestId,
              run: null,
              error: patentRadarErrorMessage(error),
            })
          }
          break
        }
        case "requestBrowserSettings":
          this.sendBrowserSettings()
          break
        case "requestClaudeCompatSetting":
          this.sendClaudeCompatSetting()
          break
        case "requestNotificationSettings":
          this.sendNotificationSettings()
          break
        case "testNotification":
          previewSound(message.sound)
          break
        case "requestTimelineSetting":
          this.sendTimelineSetting()
          break
        case "requestThroughputSetting":
          this.postMessage(buildThroughputSettingMessage())
          break
        case "requestNotifications":
          this.fetchAndSendNotifications().catch((e) =>
            console.error("[ChipMate New] fetchAndSendNotifications failed:", e),
          )
          break
        case "requestCloudSessions":
          if (isInternalOfflineBuild()) {
            this.postMessage({ type: "cloudSessionsLoaded", sessions: [], nextCursor: null })
            break
          }
          await handleRequestCloudSessions(this.cloudSessionCtx, message)
          break
        case "requestGitRemoteUrl":
          void this.getGitRemoteUrl().then((url) => {
            this.postMessage({ type: "gitRemoteUrlLoaded", gitUrl: url ?? null })
          })
          break
        case "requestCloudSessionData":
          if (isInternalOfflineBuild()) {
            this.postMessage({
              type: "cloudSessionImportFailed",
              cloudSessionId: message.sessionId,
              error: "Cloud sessions are disabled in this build",
            })
            break
          }
          void handleRequestCloudSessionData(this.cloudSessionCtx, message.sessionId)
          break
        case "importAndSend": {
          if (isInternalOfflineBuild()) {
            this.postMessage({
              type: "cloudSessionImportFailed",
              cloudSessionId: message.cloudSessionId,
              error: "Cloud sessions are disabled in this build",
            })
            this.postMessage({
              type: "sendMessageFailed",
              code: "cloud-disabled",
              error: "Cloud sessions are disabled in this build",
              text: message.text,
              sessionID: `cloud:${message.cloudSessionId}`,
              messageID: typeof message.messageID === "string" ? message.messageID : undefined,
              files: parseMessageFiles(message.files),
              review: parseReview(message.review, message.text),
              selections: validSelections(message.selections, message.text, parseReview(message.review, message.text)),
            })
            break
          }
          const files = parseMessageFiles(message.files)
          void handleImportAndSend(
            this.cloudSessionCtx,
            message.cloudSessionId,
            message.text,
            typeof message.messageID === "string" ? message.messageID : undefined,
            message.providerID,
            message.modelID,
            message.agent,
            message.variant,
            files,
            parseReview(message.review, message.text),
            typeof message.command === "string" ? message.command : undefined,
            typeof message.commandArgs === "string" ? message.commandArgs : undefined,
            typeof message.sessionSurfaceDraftRevision === "number" ? message.sessionSurfaceDraftRevision : undefined,
            validSelections(message.selections, message.text, parseReview(message.review, message.text)),
            timing,
          )
          break
        }
        case "dismissNotification":
          await this.handleDismissNotification(message.notificationId)
          break
        case "resetAllSettings":
          await this.handleResetAllSettings()
          break
        case "resetReadNotifications":
          await resetReadNotifications(this.notificationsContext())
          break
        case "telemetry":
          TelemetryProxy.capture(message.event, message.properties)
          break
        case "persistVariant": {
          const stored = this.extensionContext?.globalState.get<Record<string, string>>("variantSelections") ?? {}
          stored[message.key] = message.value
          await this.extensionContext?.globalState.update("variantSelections", stored)
          break
        }
        case "requestVariants": {
          const variants = this.extensionContext?.globalState.get<Record<string, string>>("variantSelections") ?? {}
          this.postMessage({ type: "variantsLoaded", variants })
          break
        }
        case "persistRecents":
          await this.extensionContext?.globalState.update("recentModels", validateRecents(message.recents))
          break
        case "requestRecents": {
          const recents = validateRecents(this.extensionContext?.globalState.get("recentModels"))
          this.postMessage({ type: "recentsLoaded", recents })
          break
        }
        case "toggleFavorite": {
          await this.toggleFavorite(message)
          break
        }
        case "requestFavorites": {
          const favorites = validateFavorites(this.extensionContext?.globalState.get("favoriteModels"))
          this.postMessage({ type: "favoritesLoaded", favorites })
          break
        }
        case "enhancePrompt": {
          const sdkClient = this.client
          if (!sdkClient) {
            this.postMessage({
              type: "enhancePromptError",
              error: "Not connected to CLI backend",
              requestId: message.requestId,
            })
            break
          }
          void sdkClient.enhancePrompt
            .enhance({ text: message.text }, { throwOnError: true })
            .then(({ data }) => {
              this.postMessage({ type: "enhancePromptResult", text: data.text, requestId: message.requestId })
            })
            .catch((err: unknown) => {
              const raw = getErrorMessage(err) || "Failed to enhance prompt"
              const msg = normalizeEnhancePromptErrorMessage(raw)
              console.error("[ChipMate New] ChipMateProvider: Failed to enhance prompt:", err)
              vscode.window.showErrorMessage(`Enhance prompt failed: ${msg}`)
              this.postMessage({
                type: "enhancePromptError",
                error: msg,
                requestId: message.requestId,
              })
            })
          break
        }
      }
    })
    this.webviewMessageDisposable = watchFontSizeConfig((msg) => this.postMessage(msg), this.webviewMessageDisposable)
    this.webviewMessageDisposable = watchWorkStyleConfig((msg) => this.postMessage(msg), this.webviewMessageDisposable)
  }

  private async finishWebviewReady(): Promise<boolean> {
    const webview = this.pendingWebviewReady
    const login = enterpriseLogin()?.snapshot()
    if (!webview || webview !== this.webview) return false
    // 已验证账号的独立面板先恢复本地草稿，聊天历史仍等待 CLI。
    if (!this.mainSurfaceBootstrapped && login?.authenticated && login.phase === "ready" && this.opts.surface?.kind === "main-editor" &&
        this.getPinnedSurfaceKey()) {
      this.mainSurfaceBootstrapped = true
      this.postSessionSurfaceBootstrap()
    }
    if (login && (!login.authenticated || login.phase === "recovering" || this.connectionState !== "connected"))
      return false

    this.pendingWebviewReady = undefined
    this.isWebviewReady = true
    const generation = this.connectionGeneration
    this.postHistoryBudget()
    if (!this.mainSurfaceBootstrapped) this.postSessionSurfaceBootstrap()
    if (this.opts.pendingSideChat && !this.currentSession) {
      this.postMessage({ type: "sideChat.preparing", parent: this.opts.pendingSideChat.parent })
    }
    this.visibleTaskStreams.clear()
    this.flushPendingChipMateModel()
    try {
      await this.syncWebviewState("webviewReady")
    } catch (error) {
      console.warn("[ChipMate New] Webview 状态同步失败", error)
    }
    if (webview === this.webview && this.isWebviewReady && generation === this.connectionGeneration) {
      this.flushPendingReviewComments()
      this.recoverPendingPrompts()
      this.readyResolvers.splice(0).forEach((resolve) => resolve())
    } else if (webview === this.webview && this.isWebviewReady) {
      this.pendingWebviewReady ??= webview
      if (this.connectionState === "connected") void this.finishWebviewReady()
    }
    return true
  }

  private currentAccount() {
    const generation = this.accountGeneration
    return () => this.accountGeneration === generation
  }

  private clearPreviousAccount() {
    this.accountGeneration++
    this.connectionGeneration++
    this.sideChatOperations.clear()
    this.openingSideChats.clear()
    for (const controllers of this.retryAbortControllers.values())
      for (const controller of controllers) controller.abort()
    this.sessionCreations.clear()
    this.creatingDrafts.clear()
    this.pendingReviewComments = []
    this.pendingChipMateModel = null
    for (const capture of this.terminalCaptures.values()) capture.abort()
    this.terminalCaptures.clear()
    this.contextSessionID = undefined
    this.currentSession = null
    this.loadMessagesAbort?.abort()
    for (const reads of this.historyLoads.values()) for (const read of reads) read.abort()
    this.historyLoads.clear()
    for (const id of this.trackedSessionIds) this.streams.drop(id)
    this.trackedSessionIds.clear()
    this.openSessionIds.clear()
    this.syncedChildSessions.clear()
    this.sessionDirectories.clear()
    this.draftSessions.clear()
    this.sessionStatusMap.clear()
  }

  private rejectSurfaceSubmission(message: Record<string, unknown>): void {
    if (rejectTurnChanges(message, (reply) => this.postMessage(reply))) return
    if (message.type !== "sendMessage" && message.type !== "sendCommand" && message.type !== "importAndSend") return
    const text =
      message.type === "sendCommand"
        ? `/${typeof message.command === "string" ? message.command : ""} ${typeof message.arguments === "string" ? message.arguments : ""}`.trim()
        : typeof message.text === "string"
          ? message.text
          : ""
    const sessionID =
      typeof message.sessionID === "string"
        ? message.sessionID
        : message.type === "importAndSend" && typeof message.cloudSessionId === "string"
          ? `cloud:${message.cloudSessionId}`
          : undefined
    this.postMessage({
      type: "sendMessageFailed",
      code: "surface-ownership-changed",
      error: "会话写入权限已切换，请重试",
      text,
      sessionID,
      draftID: typeof message.draftID === "string" ? message.draftID : undefined,
      messageID: typeof message.messageID === "string" ? message.messageID : undefined,
      files: parseMessageFiles(message.files),
      review: parseReview(message.review, text),
      selections: validSelections(message.selections, text, parseReview(message.review, text)),
    })
  }

  private handleEditorOpenMessage(message: Parameters<typeof handleEditorAction>[0]): boolean {
    return handleEditorAction(message, {
      dir: () => this.getWorkspaceDirectory(this.currentSession?.id),
      diff: this.diffVirtualProvider,
      storage: this.extensionContext?.globalStorageUri,
      post: (msg) => this.postMessage(msg),
    })
  }

  private async handleModelSelectorExpandedMessage(message: TypedWebviewMessage): Promise<boolean> {
    if (message.type === "persistModelSelectorExpanded") {
      if (typeof message.value !== "boolean") return true
      await this.extensionContext?.globalState.update("modelSelectorExpanded", message.value)
      this.connectionService.notifyModelSelectorExpandedChanged(message.value)
      return true
    }
    if (message.type === "requestModelSelectorExpanded") {
      const value = this.extensionContext?.globalState.get("modelSelectorExpanded", true) ?? true
      this.postMessage({ type: "modelSelectorExpandedLoaded", value })
      return true
    }
    return false
  }

  private updateState?: ChipmateUpdateStateMessage

  private async handleChipmateUpdateMessage(message: {
    type?: unknown
    requestId?: unknown
    candidateId?: unknown
  }): Promise<void> {
    if (message.type === "requestChipmateUpdateState") {
      if (this.updateState) this.postMessage(this.updateState)
      return
    }
    if (message.type === "cancelChipmateUpdateDownload") {
      if (message.requestId === this.updateState?.requestId) getUpdateCheckService()?.cancelDownload()
      return
    }
    if (message.type === "showChipmateUpdateLog") {
      getUpdateCheckService()?.showLog()
      return
    }
    if (message.type !== "checkChipmateUpdate" && message.type !== "installAndReloadChipmateUpdate") return
    if (typeof message.requestId !== "string") return
    if (this.updateState?.phase && this.updateState.phase !== "idle") {
      this.postMessage(this.updateState)
      return
    }
    this.updateState = {
      type: "chipmateUpdateState",
      requestId: message.requestId,
      phase: message.type === "checkChipmateUpdate" ? "checking" : "installing",
      candidate: this.updateState?.candidate,
    }
    this.postMessage(this.updateState)
    const complete = (result: NonNullable<ChipmateUpdateStateMessage["result"]>) => {
      this.updateState = {
        type: "chipmateUpdateState",
        requestId: String(message.requestId),
        phase: "idle",
        result,
        candidate: result.status === "available" ? result : this.updateState?.candidate,
      }
      this.postMessage(this.updateState)
    }
    const service = getUpdateCheckService()
    const unavailable = {
      status: "error" as const,
      code: "availability",
      message: "ChipMate update service is not ready.",
      retryable: true,
    }
    if (message.type === "checkChipmateUpdate") {
      const result = service ? await service.probeManual() : unavailable
      complete(result)
      return
    }
    const result =
      service && typeof message.candidateId === "string"
        ? await service.installManual(message.candidateId)
        : unavailable
    complete(result)
  }

  private async toggleFavorite(message: {
    action: "add" | "remove"
    providerID: string
    modelID: string
  }): Promise<void> {
    message = internalModelReference(message)
    const current = validateFavorites(this.extensionContext?.globalState.get("favoriteModels"))
    const key = `${message.providerID}/${message.modelID}`
    const exists = current.some((f) => `${f.providerID}/${f.modelID}` === key)
    const favorites =
      message.action === "add" && !exists
        ? [...current, { providerID: message.providerID, modelID: message.modelID }]
        : message.action === "remove" && exists
          ? current.filter((f) => `${f.providerID}/${f.modelID}` !== key)
          : current
    await this.extensionContext?.globalState.update("favoriteModels", favorites)
    this.connectionService.notifyFavoritesChanged(favorites)
  }

  /**
   * Initialize connection to the CLI backend server.
   * Subscribes to the shared ChipMateConnectionService.
   */
  private initializeConnection(): Promise<void> {
    if (this.sessionExportDisposed) return Promise.resolve()
    if (enterpriseLogin() && !enterpriseLogin()!.snapshot().authenticated) return Promise.resolve()
    if (this.initConnectionPromise) {
      return this.initConnectionPromise
    }
    this.watchConnection()
    this.initConnectionPromise = this.doInitializeConnection().finally(() => {
      this.initConnectionPromise = null
    })
    return this.initConnectionPromise
  }

  private watchConnection() {
    this.unsubscribeState ??= this.connectionService.onStateChange(async (state, error) => {
      if (this.connectionState !== state) {
        this.connectionGeneration++
        if (state !== "connected") this.conversationStreams.clear(this.recordStreamDiagnostic, "连接中断")
      }
      this.connectionState = state
      this.notifySessionExportWaiters()
      this.postConnectionState(error)
      if (state !== "connected" || this.initConnectionPromise) return
      if (!this.unsubscribeEvent) {
        await this.initializeConnection()
        return
      }
      await this.syncConnectedState()
    })
  }

  private async syncConnectedState() {
    this.flushPendingChipMateModel()
    if (this.opts.initialPanel?.view === "settings") {
      if (!await this.finishWebviewReady()) await this.syncWebviewState("sse-connected")
      const auth = enterpriseLogin()?.snapshot()
      if (auth && (!auth.authenticated || auth.phase === "recovering")) return
      // 断线时的配置通知不会重放，重新读取当前工程的配置和供应商列表。
      await Promise.all([this.fetchAndSendConfig(), this.fetchAndSendProviders()])
      return
    }
    void this.fetchAndSendIndexingStatus()
    void this.checkConfigWarnings("state")
    try {
      const sdkClient = this.client
      const internal = isInternalOfflineBuild()
      // 先恢复面板与草稿，再读取可选的网关资料。
      if (!await this.finishWebviewReady()) await this.syncWebviewState("sse-connected")
      await this.flushPendingSessionRefresh("sse-connected")
      this.recoverPendingPrompts()
      if (internal) this.postMessage({ type: "profileData", data: null })
      if (sdkClient && !internal) {
        const scope = this.currentAccount()
        const profile = await sdkClient.chipmate.profile()
        if (scope()) this.postMessage({ type: "profileData", data: profile.data ?? null })
      }
    } catch (error) {
      console.error("[ChipMate New] ChipMateProvider: ❌ Failed during connected state handling:", error)
    }
  }

  private async doInitializeConnection(): Promise<void> {
    console.log("[ChipMate New] ChipMateProvider: 🔧 Starting initializeConnection...")

    this.connectionState = "connecting"
    this.notifySessionExportWaiters()
    this.connectionGeneration++
    this.postMessage({ type: "connectionState", state: "connecting" })

    // Clean up any existing subscriptions (e.g., sidebar re-shown)
    this.unsubscribeEvent?.()
    this.unsubscribeEvent = null
    this.unsubscribeNotificationDismiss?.()
    this.unsubscribeLanguageChange?.()
    this.unsubscribeProfileChange?.()
    this.unsubscribeMigrationComplete?.()
    this.unsubscribeFavoritesChange?.()
    this.unsubscribeModelSelectorExpanded?.()
    this.unsubscribeClearPendingPrompts?.()
    this.unsubscribeDirectoryProvider?.()

    try {
      const workspaceDir = this.getWorkspaceDirectory()

      // Connect the shared service (no-op if already connected)
      await this.connectionService.connect(workspaceDir)
      if (this.sessionExportDisposed) return
      this.flushPendingChipMateModel()

      // Subscribe to SSE events for this webview (filtered by tracked sessions)
      this.unsubscribeEvent = this.connectionService.onEventFiltered(
        (payload, directory) => {
          const event = unwrapSyncEvent(payload)
          if (!event) return false
          if (this.opts.initialPanel?.view === "settings") {
            return [
              "session.status", "session.deleted", "global.config.updated", "global.disposed",
              "server.instance.disposed", "indexing.status",
            ].includes(event.type)
          }

          // 在普通会话分发前观察父会话；下方的过滤继续保护侧聊自己的记录。
          this.notifySideActivity(event)

          // Remote status events are global and should always pass through
          if (event.type === "chipmate-sessions.remote-status-changed") return true
          if (event.type === "memory.status" || event.type === "memory.updated" || event.type === "memory.error")
            return true
          const sessionId = this.resolveEventSessionId(event)

          // message.part.* events are always session-scoped; drop if session unknown.
          if (!sessionId) return !isSessionScopedPartEvent(event.type)

          if (event.type === "session.created" && this.matchesPendingFollowup(event.properties.info)) {
            return true
          }

          // session.status must always pass through — even for sessions not tracked by this
          // ChipMateProvider instance. The Settings panel is a separate provider with no tracked
          // sessions, but it needs session.status to populate sessionStatusMap and allStatusMap
          // for the busy-session warning on Save.
          if (event.type === "session.status" || event.type === "session.queue.changed") return true

          // session.deleted must always pass through so the webview can run its cleanup
          // (messages, parts, stash, todos, permissions, drafts, etc.) — including for
          // sessions that were never explicitly tracked here (e.g. child sessions
          // cascade-deleted with the parent, or external CLI deletions). We deliberately
          // do NOT re-track the deleted id: handleLoadMessages intentionally drops late
          // responses for sessions that have been pruned, and re-tracking would let an
          // in-flight messagesLoaded response resurrect transcript state for a session
          // the webview just cleaned up.
          if (event.type === "session.deleted") return true

          return this.trackedSessionIds.has(sessionId)
        },
        (payload, directory) => {
          const event = unwrapSyncEvent(payload)
          if (event) this.handleEvent(event, directory)
        },
      )

      // Subscribe to notification dismiss broadcast from other ChipMateProvider instances
      this.unsubscribeNotificationDismiss = this.connectionService.onNotificationDismissed(() => {
        this.fetchAndSendNotifications()
      })

      // Subscribe to language change broadcast from other ChipMateProvider instances
      this.unsubscribeLanguageChange = this.connectionService.onLanguageChanged((locale) => {
        this.postMessage({ type: "languageChanged", locale })
      })

      // Subscribe to profile change broadcast from other ChipMateProvider instances
      this.unsubscribeMigrationComplete = this.connectionService.onMigrationComplete(() => {
        void this.refreshSessions()
      })
      this.unsubscribeProfileChange = this.connectionService.onProfileChanged((data) => {
        if (isInternalOfflineBuild()) {
          this.postMessage({ type: "profileData", data: null })
          return
        }
        this.postMessage({ type: "profileData", data })
      })

      // Subscribe to favorites change broadcast from other ChipMateProvider instances
      this.unsubscribeFavoritesChange = this.connectionService.onFavoritesChanged((favorites) => {
        this.postMessage({ type: "favoritesLoaded", favorites })
      })

      // Subscribe to model-selector expand/collapse broadcast from other ChipMateProvider instances
      this.unsubscribeModelSelectorExpanded = this.connectionService.onModelSelectorExpandedChanged((value) => {
        this.postMessage({ type: "modelSelectorExpandedLoaded", value })
      })

      // Subscribe to clear-pending-prompts broadcast (fired after config save drains prompts)
      this.unsubscribeClearPendingPrompts = this.connectionService.onClearPendingPrompts(() => {
        this.postMessage({ type: "clearPendingPrompts" })
      })

      // Register this provider's directories so drainPendingPrompts() covers all instances
      this.unsubscribeDirectoryProvider = this.connectionService.registerDirectoryProvider(() => {
        return [this.getWorkspaceDirectory(), ...this.sessionDirectories.values()]
      })

      // Get current state and push to webview
      const serverInfo = this.connectionService.getServerInfo()
      this.connectionState = this.connectionService.getConnectionState()
      this.notifySessionExportWaiters()

      if (serverInfo) {
        const langConfig = vscode.workspace.getConfiguration("chipmate.v2")
        this.postMessage({
          type: "ready",
          serverInfo,
          extensionVersion: this.extensionVersion,
          vscodeLanguage: vscode.env.language,
          languageOverride: langConfig.get<string>("language"),
          fontSize: getWebviewFontSize(),
          workspaceDirectory: this.getProjectDirectory(this.currentSession?.id),
        })
      }
      this.postConnectionState()

      // connect() can resolve after SSE reaches "connected" but before this
      // provider subscribes to onStateChange(). In that case the initial
      // connected callback is missed, so run the warning check here too.
      if (this.connectionState === "connected") {
        void this.checkConfigWarnings("init")
      }

      if (!await this.finishWebviewReady()) await this.syncWebviewState("initializeConnection")
      if (this.opts.initialPanel?.view === "settings") {
        await Promise.all([
          this.fetchAndSendConfig(),
          this.fetchAndSendProviders(true),
          this.fetchAndSendAgents(),
        ])
        this.sendNotificationSettings()
        this.sendTimelineSetting()
        this.postMessage(buildThroughputSettingMessage())
        this.postMessage({ type: "extensionDataReady" })
        return
      }
      await this.flushPendingSessionRefresh("initializeConnection")
      this.recoverPendingPrompts()

      // Fetch providers, agents, skills, config, notifications, and session statuses in parallel
      await Promise.all([
        this.fetchAndSendProviders(true),
        this.fetchAndSendAgents(),
        this.fetchAndSendSkills(),
        this.fetchAndSendCommands(),
        this.fetchAndSendConfig(),
        this.fetchAndSendIndexingStatus(),
        this.fetchAndSendNotifications(),
        this.memory.fetch(),
        this.seedSessionStatusMap(),
      ])
      this.cachedGitRepo = await hasGit(this.client!, this.getWorkspaceDirectory())
      this.postMessage({ type: "gitStatus", repo: this.cachedGitRepo })
      this.sendNotificationSettings()
      this.sendTimelineSetting()
      this.postMessage(buildThroughputSettingMessage())
      this.postMessage({ type: "extensionDataReady" })

      if (this.cachedGitRepo) this.startStatsPolling()

      console.log("[ChipMate New] ChipMateProvider: ✅ initializeConnection completed successfully")
    } catch (error) {
      console.error("[ChipMate New] ChipMateProvider: ❌ Failed to initialize connection:", error)
      this.connectionState = "error"
      this.postConnectionState(error ?? new Error("Failed to connect to CLI backend"))
    }
  }

  private sessionToWebview(session: Session) {
    return sessionToWebview(session)
  }

  private async openSideChat(message: {
    sessionID: string
    sideID?: string
    question?: string
    selection?: string
    commandText?: string
  }): Promise<void> {
    const client = this.client
    const current = this.contextSessionID ?? this.currentSession?.id
    const surface = this.opts.surface
    const owner = surface?.coordinator.stateForSurface(surface.id)
    const source = message.sessionID
    const directory = this.getSessionDirectory(source, this.currentSession?.id === source ? this.currentSession : undefined)
    const account = this.currentAccount()
    if (this.openingSideChats.has(source)) return
    this.openingSideChats.add(source)
    try {
      if (!client || !directory || !source || current !== source || !surface || owner?.ownerSurfaceId !== surface.id) {
        throw new Error("当前主会话无法打开侧聊，请重新进入该会话。")
      }
      const generation = this.connectionGeneration
      const check = (attemptClient: ChipMateClient, attemptGeneration: number) => {
        if (!account() || this.sessionExportDisposed || this.client !== attemptClient ||
            this.connectionGeneration !== attemptGeneration) {
          throw new Error("连接已切换，请在连接恢复后重试。")
        }
        if (!this.matchesSessionSelection(source) || surface.coordinator.stateForSurface(surface.id)?.ownerSurfaceId !== surface.id) {
          throw new Error("当前会话已切换，请回到原会话重试。")
        }
      }
      const operationID = this.sideChatOperations.get(source) ?? crypto.randomUUID()
      if (!message.sideID) {
        this.sideChatOperations.set(source, operationID)
        this.recordStreamDiagnostic({ stage: "side-open", operationId: operationID, sessionID: source }, directory)
      }
      const prepare = async () => {
        const connected = this.client
        const attemptGeneration = this.connectionGeneration
        if (!connected) throw new Error("请在连接恢复后重试。")
        const side = await retry(async () => {
          check(connected, attemptGeneration)
          const result = message.sideID
            ? await connected.session.get({ sessionID: message.sideID, directory })
            : await connected.session.sideChat({ sessionID: source, directory, operationID })
          // 网络中断时 SDK 返回 error，且没有 HTTP 响应。让重试器收到原始网络错误。
          if (!result.response) throw new Error(`与后端的连接中断，请在连接恢复后重试。（${getErrorMessage(result.error) || "fetch failed"}）`)
          if (result.response.status === 404) throw new Error("找不到会话或侧聊接口，请重新选择主会话并核对后端版本。")
          if (result.error) throw new Error(getErrorMessage(result.error))
          return result.data
        })
        check(connected, attemptGeneration)
        if (!side || side.time.archived || sideChatMetadata(side.metadata)?.parent !== source) {
          throw new Error("无法打开关联的侧边对话。")
        }
        // 后端已经确认创建。即使用户在面板绑定前关页，下一次新建也需要独立会话。
        if (!message.sideID && this.sideChatOperations.get(source) === operationID) this.sideChatOperations.delete(source)
        this.postMessage({ type: "sessionUpdated", session: this.sessionToWebview(side) })
        return side
      }
      const selection = message.selection?.slice(0, 4_000)
      const side = message.sideID ? await prepare() : await vscode.commands.executeCommand<Session | undefined>(
        "chipmate.v2.openPendingSideChat", {
          parent: source, operationID, directory, prepare, quote: selection,
          onBound: () => {
            this.recordStreamDiagnostic({ stage: "side-bound", operationId: operationID, sessionID: source }, directory)
          },
        },
      )
      if (!side) throw new Error("侧边对话尚未就绪")
      if (message.sideID && !(await vscode.commands.executeCommand<boolean>(
        "chipmate.v2.openSideChatPanel", side.id, side.directory, selection,
      ))) throw new Error("无法打开侧边对话面板，可从主会话的对话导航重试。")
      if (!account() || this.sessionExportDisposed) return
      if (message.question) {
        if (this.client !== client || this.connectionGeneration !== generation) {
          throw new Error("连接已切换，首条问题保留在主会话草稿中。")
        }
        const model = side.model && { providerID: side.model.providerID, modelID: side.model.id }
        await client.session.promptAsync({
          sessionID: side.id,
          directory: side.directory,
          ...(model && { model }),
          agent: side.agent,
          variant: side.model?.variant,
          parts: [{ type: "text", text: message.question }],
        }, { throwOnError: true })
      }
      this.postMessage({ type: "sideChat.opened", sessionID: source, commandText: message.commandText })
    } catch (error) {
      if (account() && !this.sessionExportDisposed) {
        const detail = getErrorMessage(error)
        this.postMessage({ type: "sideChat.failed", sessionID: source, message: detail })
      }
    } finally {
      if (account()) this.openingSideChats.delete(source)
    }
  }

  private async handleCreateSession(): Promise<void> {
    if (!this.client) {
      this.postMessage({
        type: "error",
        message: "Not connected to CLI backend",
      })
      return
    }

    try {
      const workspaceDir = this.getContextDirectory()
      const metadata = await sandboxSessionMetadata(this.connectionService.sandboxPreference, this.client, workspaceDir)
      const { data: session } = await this.client.session.create(
        { directory: workspaceDir, platform: this.opts.platform, metadata },
        { throwOnError: true },
      )
      this.stopCurrentSessionProcesses(session.id)
      this.setCurrentSession(session)
      this.contextSessionID = session.id
      this.focusSession(session.id)
      this.trackDirectory(session.id, workspaceDir)
      this.trackedSessionIds.add(session.id)

      // Notify webview of the new session
      this.postMessage({
        type: "sessionCreated",
        session: this.sessionToWebview(this.currentSession!),
      })
    } catch (error) {
      console.error("[ChipMate New] ChipMateProvider: Failed to create session:", error)
      this.postMessage({
        type: "error",
        message: getErrorMessage(error) || "Failed to create session",
      })
    }
  }

  /** Non-blocking: refresh session metadata + status for the webview after switching. */
  private refreshSessionDetails(sessionID: string, dir: string, signal?: AbortSignal): void {
    if (!this.client) return
    const revision = this.revisions.get(sessionID)
    const refresh = (this.refreshes.get(sessionID) ?? 0) + 1
    this.refreshes.set(sessionID, refresh)
    this.client.session
      .get({ sessionID, directory: dir })
      .then((r) => {
        if (
          !r.data ||
          signal?.aborted ||
          this.contextSessionID !== sessionID ||
          !this.matchesSessionSelection(sessionID)
        ) return
        if (this.refreshes.get(sessionID) !== refresh) {
          if (this.revisions.get(sessionID) !== revision) this.refreshSessionDetails(sessionID, dir, signal)
          return
        }
        if (this.revisions.get(sessionID) !== revision) {
          this.refreshSessionDetails(sessionID, dir, signal)
          return
        }
        this.setCurrentSession(r.data)
        this.contextSessionID = r.data.id
        this.postMessage({ type: "sessionUpdated", session: this.sessionToWebview(r.data) })
      })
      .catch((e: unknown) => console.warn("[ChipMate New] ChipMateProvider: getSession failed (non-critical):", e))
    this.postMessage({ type: "workspaceDirectoryChanged", directory: this.getWorkspaceDirectory(sessionID) })
    // 侧聊从临时面板绑定到正式会话仍在同一目录，已有要求检查继续有效。
    if (this.opts.pendingSideChat?.directory !== dir) this.requirements.clear()
    const statusRevision = this.sessionStatusRevision
    const connectionGeneration = this.connectionGeneration
    const client = this.client
    this.client.session
      .status({ directory: dir })
      .then((r) => {
        if (
          !r.data ||
          signal?.aborted ||
          this.client !== client ||
          this.connectionGeneration !== connectionGeneration ||
          this.contextSessionID !== sessionID
        )
          return
        for (const [sid, info] of Object.entries(r.data) as [string, SessionStatus][]) {
          if (!this.trackedSessionIds.has(sid)) continue
          if ((this.sessionStatusRevisions.get(sid) ?? 0) > statusRevision) continue
          this.sessionStatusMap.set(sid, info.type)
          this.postMessage({
            type: "sessionStatus",
            sessionID: sid,
            status: info.type,
            ...(info.type === "retry" ? { attempt: info.attempt, message: info.message, next: info.next } : {}),
          })
        }
        const tracked = new Set([...this.trackedSessionIds, sessionID])
        for (const sid of tracked) {
          if (r.data[sid] || (this.sessionStatusRevisions.get(sid) ?? 0) > statusRevision) continue
          this.sessionStatusMap.set(sid, "idle")
          this.postMessage({ type: "sessionStatus", sessionID: sid, status: "idle" })
        }
      })
      .catch((e: unknown) => console.error("[ChipMate New] ChipMateProvider: Failed to fetch session statuses:", e))
  }

  private fetchAndSendSessionModelUsage(sessionID: string, requestID: string): Promise<void> {
    const directory = this.getWorkspaceDirectory(sessionID)
    return this.connectionService
      .getClientAsync(directory)
      .then((client) => client.chipmate.sessionModelUsage({ sessionID, directory }, { throwOnError: true }))
      .then((response) => {
        this.modelUsageSessionIds = new Set(response.data.sessionIDs)
        this.postMessage({ type: "sessionModelUsageLoaded", sessionID, requestID, data: response.data })
      })
      .catch((error: unknown) => {
        console.warn("[ChipMate New] ChipMateProvider: Failed to load session model usage:", error)
        this.postMessage({ type: "sessionModelUsageLoaded", sessionID, requestID })
      })
  }

  private releaseHistory(sessionID: string, generation: number): void {
    this.historyGenerations.set(sessionID, generation)
    for (const request of this.historyLoads.get(sessionID) ?? []) request.abort()
    this.historyLoads.delete(sessionID)
    this.syncedChildSessions.delete(sessionID)
    this.lastReconciledAt.delete(sessionID)
    this.streams.drop(sessionID)
  }

  private async handleLoadMessages(
    sessionID: string,
    options: { mode?: MessageLoadMode; before?: string; around?: string; limit?: number; preserveStream?: boolean; requestId?: string; recoveryId?: string } = {},
  ): Promise<void> {
    const generation = this.historyGenerations.get(sessionID) ?? 0
    const connection = this.connectionGeneration
    const scope = enterpriseLogin()?.snapshot().accountScope
    const current = () => connection === this.connectionGeneration && scope === enterpriseLogin()?.snapshot().accountScope
    const failure = () => {
      if (options.requestId && current()) this.postMessage({ type: "sessionReadFailed", requestId: options.requestId, sessionID })
    }
    const mode = options.mode ?? "replace"
    if (mode === "replace" || mode === "focus") {
      this.stopCurrentSessionProcesses(sessionID)
      this.trackedSessionIds.add(sessionID)
      this.focusSession(sessionID)
      this.contextSessionID = sessionID
    }
    if (!this.client) {
      failure()
      this.postMessage({ type: "error", message: "Not connected to CLI backend", sessionID })
      return
    }
    const dir = this.getWorkspaceDirectory(sessionID)
    if (mode === "focus") {
      this.refreshSessionDetails(sessionID, dir)
      // Reconcile tail so SSE drops self-heal. Throttled to skip rapid tab-switching bursts.
      if (Date.now() - (this.lastReconciledAt.get(sessionID) ?? 0) < 1000) return
      await this.handleLoadMessages(sessionID, { ...options, mode: "reconcile", limit: options.limit ?? MESSAGE_PAGE_LIMIT })
      return
    }
    // 每种读取都可在关闭聊天时取消；替换页同时取消上一次前台读取。
    const abort = new AbortController()
    const requests = this.historyLoads.get(sessionID) ?? new Set<AbortController>()
    requests.add(abort)
    this.historyLoads.set(sessionID, requests)
    if (mode === "replace") {
      this.loadMessagesAbort?.abort()
      this.loadMessagesAbort = abort
      this.refreshSessionDetails(sessionID, dir, abort.signal)
    }
    const since = mode === "prepend" ? undefined : Date.now()
    const reconciled = performance.now()
    if (options.recoveryId) diagnostic("LDAP 恢复后读取消息", { requestId: options.recoveryId, phase: "messages-start" }, "INFO", "auth.ldap")
    if (mode === "reconcile") conversationDiagnostic({ stage: "reconcile-start", sessionID }, dir)
    try {
      const page = await fetchMessagePage(this.client, {
        sessionID,
        workspaceDir: dir,
        limit: options.limit ?? MESSAGE_PAGE_LIMIT,
        before: options.before,
        around: options.around,
        signal: abort?.signal,
        ownOnly: this.isSideChat(),
      })
      if (abort.signal.aborted || !current() || generation !== (this.historyGenerations.get(sessionID) ?? 0)) return
      // Drop results for a session deleted mid-fetch. Prepend/reconcile have
      // no abort controller, so this guard prevents ghost entries.
      if (!this.trackedSessionIds.has(sessionID)) return
      const messages = page.items.map((m) => ({
        ...this.slimInfo(m.info),
        parts: !options.preserveStream && m.info.role === "assistant" && !m.info.time.completed && !m.info.error && !m.info.summary
          ? this.slimParts(m.parts).map(part => this.connectionService.liveText.restore(part))
          : this.slimParts(m.parts),
        createdAt: new Date(m.info.time.created).toISOString(),
      }))
      for (const message of messages) {
        this.connectionService.recordMessageSessionId(message.id, message.sessionID)
      }
      if (mode === "replace" || mode === "reconcile") this.resetMessageCosts(sessionID, messages)
      // Authoritative snapshots normally supersede buffered deltas. A newly
      // opened sub-agent viewer has no earlier renderer state, so its buffered
      // updates arrived during this fetch and must follow the snapshot.
      if ((mode === "replace" || mode === "reconcile") && !options.preserveStream) this.streams.flush(sessionID)
      if (mode === "reconcile") {
        this.lastReconciledAt.set(sessionID, Date.now())
        conversationDiagnostic({ stage: "reconcile-end", sessionID, elapsed: performance.now() - reconciled,
          count: messages.length, result: "宿主已获取历史" }, dir)
      }
      this.postMessage({
        type: "messagesLoaded",
        sessionID,
        messages,
        mode,
        windowed: mode === "replace" && !!(options.before || options.around),
        cursor: page.cursor,
        hasMore: Boolean(page.cursor),
        since,
        generation,
        requestId: options.requestId,
      })
      if (options.recoveryId) diagnostic("LDAP 恢复后已读取消息", { requestId: options.recoveryId, phase: "messages-done", elapsed: Math.round(performance.now() - reconciled) }, "INFO", "auth.ldap")
      if (options.preserveStream) this.streams.flush(sessionID)
      // Recover any prompts missed while the webview was loading or during an SSE reconnection.
      this.recoverPendingPrompts()
    } catch (error) {
      if (abort.signal.aborted || !current() || generation !== (this.historyGenerations.get(sessionID) ?? 0)) return
      failure()
      console.error("[ChipMate New] ChipMateProvider: Failed to load messages:", error)
      this.postMessage({ type: "error", message: getErrorMessage(error) || "Failed to load messages", sessionID })
    } finally {
      requests.delete(abort)
      if (!requests.size && this.historyLoads.get(sessionID) === requests) this.historyLoads.delete(sessionID)
      if (this.loadMessagesAbort === abort) this.loadMessagesAbort = null
    }
  }

  /**
   * Handle syncing a child session (e.g. spawned by the task tool).
   * Tracks the session for SSE events and fetches its messages.
   */
  private async handleSyncSession(sessionID: string, parentSessionID?: string): Promise<void> {
    if (!this.client) return
    if (this.syncedChildSessions.has(sessionID)) return

    const generation = this.historyGenerations.get(sessionID) ?? 0
    this.syncedChildSessions.add(sessionID)
    this.trackedSessionIds.add(sessionID)

    // Inherit the parent's worktree directory so permission responses use
    // the correct backend Instance. Without this, child sessions in Agent
    // Manager worktrees fall back to workspace root and fail to find the
    // pending permission request.
    if (!this.indexing.authoritative.has(sessionID) && parentSessionID) {
      const dir = this.sessionDirectories.get(parentSessionID)
      if (dir) {
        const current = this.getIndexingDirectory()
        this.indexing.local.delete(sessionID)
        this.sessionDirectories.set(sessionID, dir)
        this.updateIndexingTarget(current)
      }
    }

    try {
      const workspaceDir = this.getWorkspaceDirectory(sessionID)
      const [info, history] = await Promise.all([
        retry(() => this.client!.session.get({ sessionID, directory: workspaceDir }, { throwOnError: true })),
        fetchMessagePage(this.client, { sessionID, workspaceDir, limit: MESSAGE_PAGE_LIMIT, ownOnly: this.isSideChat() }),
      ])
      if (!this.trackedSessionIds.has(sessionID) || generation !== (this.historyGenerations.get(sessionID) ?? 0)) return
      this.postMessage({ type: "sessionUpdated", session: this.sessionToWebview(info.data) })

      const messages = history.items.map((m) => ({
        ...this.slimInfo(m.info),
        parts: this.slimParts(m.parts),
        createdAt: new Date(m.info.time.created).toISOString(),
      }))

      for (const message of messages) {
        this.connectionService.recordMessageSessionId(message.id, message.sessionID)
      }
      this.resetMessageCosts(sessionID, messages)

      // Snapshot supersedes any queued deltas (see handleLoadMessages for the
      // snapshot-freshness assumption that governs drop() here).
      this.streams.drop(sessionID)
      this.postMessage({
        type: "messagesLoaded",
        sessionID,
        messages,
        mode: "replace",
        generation,
        cursor: history.cursor,
        hasMore: Boolean(history.cursor),
      })

      // Recover any prompts emitted by the child before we started tracking it.
      this.recoverPendingPrompts()
    } catch (err) {
      if (generation !== (this.historyGenerations.get(sessionID) ?? 0)) return
      this.syncedChildSessions.delete(sessionID)
      console.error("[ChipMate New] ChipMateProvider: Failed to sync child session:", err)
    }
  }

  /**
   * Build the context object used by the extracted session-refresh helpers.
   */
  private get sessionRefreshContext(): SessionRefreshContext {
    const client = this.client
    return {
      pendingSessionRefresh: this.pendingSessionRefresh,
      connectionState: this.connectionState,
      listSessions: client
        ? (dir: string) =>
            client.session.list({ directory: dir, roots: true }, { throwOnError: true }).then(({ data }) => data)
        : null,
      sessionDirectories: this.sessionDirectories,
      worktreeDirectories: this.opts.worktreeDirectories,
      workspaceDirectory: this.getWorkspaceDirectory(),
      postMessage: (msg: unknown) => this.postMessage(msg),
    }
  }

  /**
   * Retry a deferred sessions refresh once the client is ready.
   */
  private async flushPendingSessionRefresh(reason: string): Promise<void> {
    if (!this.pendingSessionRefresh) return
    console.log("[ChipMate New] ChipMateProvider: 🔄 Flushing deferred sessions refresh", { reason })
    if (!this.sessionRefreshContext.listSessions) return
    this.pendingSessionRefresh = false
    await this.handleLoadSessions()
  }

  /**
   * Handle loading all sessions.
   */
  private async handleLoadSessions(requestId?: string, recoveryId?: string): Promise<void> {
    const ctx = this.sessionRefreshContext
    const revision = ++this.sessionListRevision
    const webview = this.webview
    const generation = this.connectionGeneration
    const scope = enterpriseLogin()?.snapshot().accountScope
    const current = () => webview === this.webview && generation === this.connectionGeneration && scope === enterpriseLogin()?.snapshot().accountScope
    const started = performance.now()
    if (recoveryId) diagnostic("LDAP 恢复后读取会话列表", { requestId: recoveryId, phase: "sessions-start" }, "INFO", "auth.ldap")
    const read = { ...ctx, postMessage: (message: unknown) => {
      if (!current()) return
      const response = message as { type?: string }
      this.postMessage(response.type === "sessionsLoaded" ? { ...response, requestId, revision } : message)
      if (recoveryId && response.type === "sessionsLoaded")
        diagnostic("LDAP 恢复后已读取会话列表", { requestId: recoveryId, phase: "sessions-done", elapsed: Math.round(performance.now() - started) }, "INFO", "auth.ldap")
    } }
    try {
      const resolved = await loadSessionsUtil(read)
      if (!current()) return
      if (resolved) this.projectID = resolved
      if (requestId && read.pendingSessionRefresh) this.postMessage({ type: "sessionReadFailed", requestId })
    } catch (error) {
      if (!current()) return
      console.error("[ChipMate New] ChipMateProvider: Failed to load sessions:", error)
      if (requestId) this.postMessage({ type: "sessionReadFailed", requestId })
      else this.postMessage({
        type: "error",
        message: getErrorMessage(error) || "Failed to load sessions",
      })
    }
    if (current() && revision === this.sessionListRevision) this.pendingSessionRefresh = read.pendingSessionRefresh
  }

  private async handleContextRequest(message: ContextRequestMessage): Promise<void> {
    if (message.type === "requestFileSearch") {
      await handleFileSearch({
        client: this.client,
        message,
        current: this.currentSession?.id,
        context: this.contextSessionID,
        dir: (id) => this.getWorkspaceDirectory(id),
        open: (dir) => this.getOpenTabPaths(dir),
        post: (msg) => this.postMessage(msg),
      })
      return
    }
    if (message.type === "requestSessionSearch") {
      await handleSessionSearch({
        client: this.client,
        message,
        current: this.currentSession?.id,
        context: this.contextSessionID,
        dir: (id) => this.getWorkspaceDirectory(id),
        post: (msg) => this.postMessage(msg),
      })
      return
    }
    if (message.type === "requestFilePicker") {
      if (message.kind !== undefined && message.kind !== "file" && message.kind !== "folder") return
      await handleFilePicker({ requestId: message.requestId, kind: message.kind, post: (msg) => this.postMessage(msg) })
      return
    }
    if (message.type === "requestEditorReference") {
      if (message.kind !== "file" && message.kind !== "selection") return
      this.postMessage({
        type: "editorReferenceResult",
        requestId: message.requestId,
        ...this.editorReferences.read(message.kind),
      })
      return
    }

  }

  private async handleTerminalContext(message: Extract<ContextRequestMessage, { type: "requestTerminalContext" }>): Promise<void> {
    const requestId = message.requestId
    const target = vscode.window.activeTerminal
    if (this.terminalCaptures.has(requestId)) return
    const capture = new AbortController()
    this.terminalCaptures.set(requestId, capture)
    try {
      const routed = this.onBeforeMessage ? await this.onBeforeMessage(message) : message
      if (!routed || capture.signal.aborted) return
      const prepare = typeof routed.prepareTerminal === "function" ? routed.prepareTerminal as
        (signal: AbortSignal) => Promise<() => boolean> : undefined
      if (!prepare && target !== vscode.window.activeTerminal) throw new Error("目标终端已切换")
      const output = await getTerminalContents(-1, undefined, capture.signal, prepare)
      if (capture.signal.aborted) return
      this.postMessage({
        type: "terminalContextResult",
        requestId,
        content: output.content,
        truncated: output.truncated,
      })
    } catch (error) {
      if (capture.signal.aborted) return
      console.error("[ChipMate New] Failed to capture terminal context:", error)
      this.postMessage({
        type: "terminalContextError",
        requestId,
        error: getErrorMessage(error) || "Failed to capture terminal output",
      })
    } finally {
      if (this.terminalCaptures.get(requestId) === capture) this.terminalCaptures.delete(requestId)
    }
  }

  /**
   * Drops every per-session cache entry we hold for the given id. Shared between
   * the user-initiated delete path (handleDeleteSession, after the backend
   * confirms) and the SSE session.deleted path (cascaded child deletes and
   * external CLI/TUI deletes that arrive via the event stream), so both paths
   * leave trackedSessionIds, sessionDirectories, and the related Maps in the
   * same state — including currentSession / contextSessionID / focused-session
   * registration. Without clearing those three, resolveSession() would still
   * see the deleted id via this.currentSession and the next send would target
   * a session the backend has already deleted.
   */
  private pruneDeletedSession(sessionID: string): void {
    this.trackedSessionIds.delete(sessionID)
    this.openSessionIds.delete(sessionID)
    for (const [key, session] of this.draftSessions) {
      if (session.sid === sessionID) this.draftSessions.delete(key)
    }
    this.streams.drop(sessionID)
    this.conversationStreams.clear(this.recordStreamDiagnostic, "会话已删除", sessionID)
    this.visibleTaskStreams.delete(sessionID)
    this.syncedChildSessions.delete(sessionID)
    this.aborts.delete(sessionID)
    this.lastReconciledAt.delete(sessionID)
    this.checkpoints.delete(sessionID)
    this.revisions.delete(sessionID)
    this.refreshes.delete(sessionID)
    this.sessionStatusMap.delete(sessionID)
    this.costs.onSessionDeleted(sessionID)
    const deletedAlertLimit = this.activeAlerts.get(sessionID)
    if (deletedAlertLimit !== undefined) {
      this.activeAlerts.delete(sessionID)
      this.postMessage({ type: "sessionCostAlertResolved", sessionID: sessionID, limit: deletedAlertLimit })
    }
    this.connectionService.pruneSession(sessionID)
    if (this.currentSession?.id === sessionID && this.matchesSessionSelection(sessionID)) {
      this.contextSessionID = undefined
      this.setCurrentSession(null)
    }
    this.sessionDirectories.delete(sessionID)
    this.indexing.authoritative.delete(sessionID)
    this.indexing.local.delete(sessionID)
    if (this.streams.focused === sessionID) this.focusSession(undefined)
    this.opts.surface?.coordinator.delete({ kind: "session", id: sessionID })
  }

  /**
   * Handle deleting a session.
   */
  private async handleDeleteSession(sessionID: string): Promise<void> {
    if (!this.client) {
      this.postMessage({ type: "error", message: "Not connected to CLI backend" })
      return
    }

    try {
      const workspaceDir = this.getSessionDirectory(
        sessionID,
        this.currentSession?.id === sessionID ? this.currentSession : undefined,
      )
      await stopSessionProcesses(this.client, sessionID, workspaceDir)
      await this.client.session.delete({ sessionID, directory: workspaceDir }, { throwOnError: true })
      this.pruneDeletedSession(sessionID)
      this.postMessage({ type: "sessionDeleted", sessionID })
    } catch (error) {
      console.error("[ChipMate New] ChipMateProvider: Failed to delete session:", error)
      this.postMessage({
        type: "error",
        message: getErrorMessage(error) || "Failed to delete session",
      })
    }
  }

  private async handleDeleteMessage(sessionID: string, messageID: string): Promise<void> {
    if (!this.client) {
      this.postMessage({ type: "error", message: "Not connected to CLI backend", sessionID })
      return
    }

    try {
      await this.client.session.deleteMessage(
        { sessionID, messageID, directory: this.getWorkspaceDirectory(sessionID) },
        { throwOnError: true },
      )
    } catch (error) {
      console.error("[ChipMate New] ChipMateProvider: Failed to delete message:", error)
      this.postMessage({
        type: "error",
        message: getErrorMessage(error) || "Failed to delete message",
        sessionID,
      })
    }
  }

  /**
   * Handle renaming a session.
   */
  private async handleRenameSession(sessionID: string, title: string): Promise<void> {
    try {
      const updated = await renameSession({
        client: this.client,
        sessionID,
        title,
        directory: this.getWorkspaceDirectory(sessionID),
      })
      if (this.currentSession?.id === sessionID && this.matchesSessionSelection(sessionID)) this.setCurrentSession(updated)
      this.postMessage({ type: "sessionUpdated", session: this.sessionToWebview(updated) })
    } catch (error) {
      console.error("[ChipMate New] ChipMateProvider: Failed to rename session:", error)
      this.postMessage({ type: "error", message: getErrorMessage(error) || "Failed to rename session" })
    }
  }

  /**
   * Export a full session transcript as Markdown.
   */
  private async handleExportSessionTranscript(sessionID: string): Promise<void> {
    if (!this.client) {
      this.postMessage({ type: "error", message: "Not connected to CLI backend" })
      return
    }

    try {
      const saved = await exportTranscript(this.client, {
        sessionID,
        dir: this.getWorkspaceDirectory(sessionID),
        waitForIdle: (sessionIDs, token) => this.waitForSessionExportIdle(sessionIDs, token),
      })
      if (!saved) return
    } catch (error) {
      console.error("[ChipMate New] ChipMateProvider: Failed to export session transcript:", error)
      this.postMessage({
        type: "error",
        message: getErrorMessage(error) || "Failed to export session transcript",
      })
    }
  }

  /** Fetch providers and send to webview. Coalesced: at most one in-flight + one queued. */
  private async fetchAndSendProviders(joinRead = false): Promise<void> {
    if (joinRead && this.providersRefresh && this.providerRead &&
        this.providerRead.client === this.client && this.providerRead.directory === this.getWorkspaceDirectory()) {
      return this.providersRefresh
    }
    const next = ++this.providersGeneration
    if (this.providersRefresh) {
      this.providersQueued = true
      await this.providersRefresh
      return
    }
    const task = (async () => {
      let generation = next
      while (true) {
        this.providersQueued = false
        const client = this.client
        if (!client) {
          if (this.cachedProvidersMessage && generation === this.providersGeneration)
            this.postMessage(this.cachedProvidersMessage)
          return
        }
        try {
          const directory = this.getWorkspaceDirectory()
          this.providerRead = { client, directory }
          const { response, authMethods, authStates, storedKeys } = await fetchProviderData(client, directory)
          if (generation !== this.providersGeneration || client !== this.client) {
            if (!this.providersQueued) return
            generation = this.providersGeneration
            continue
          }
          this.storedProviderKeys = storedKeys
          const settings = vscode.workspace.getConfiguration("chipmate.v2.model")
          const message = {
            type: "providersLoaded",
            providers: indexProvidersById(response.all),
            connected: response.connected,
            defaults: response.default,
            defaultSelection: computeDefaultSelection(
              this.cachedConfigMessage as { config?: { model?: string } } | null,
              settings.get<string>("providerID", ""),
              settings.get<string>("modelID", ""),
            ),
            authMethods,
            authStates,
          }
          this.cachedProvidersMessage = message
          refreshQwenAutocompleteProviders()
          this.postMessage(message)
        } catch (error) {
          if (generation !== this.providersGeneration) {
            if (!this.providersQueued) return
            generation = this.providersGeneration
            continue
          }
          console.error("[ChipMate New] ChipMateProvider: Failed to fetch providers:", error)
        }
        if (!this.providersQueued) return
        generation = this.providersGeneration
      }
    })()
    const done = task.finally(() => {
      if (this.providersRefresh === done) {
        this.providersRefresh = null
        this.providerRead = undefined
      }
    })
    this.providersRefresh = done
    await done
  }

  private async handleProviderAction(msg: Record<string, unknown>): Promise<void> {
    const rid = typeof msg.requestId === "string" ? msg.requestId : ""
    const pid = typeof msg.providerID === "string" ? msg.providerID : ""
    if (!rid || !pid) return
    if (!this.client) {
      const action =
        msg.type === "disconnectProvider"
          ? "disconnect"
          : msg.type === "authorizeProviderOAuth"
            ? "authorize"
            : "connect"
      this.postMessage({
        type: "providerActionError",
        requestId: rid,
        providerID: pid,
        action,
        message: "Not connected to CLI backend",
      })
      return
    }
    const operation = msg.type === "saveCustomProvider" ? MemoryDebug.operation("custom-provider", rid) : undefined
    const ctx = buildActionContext(
      this.client,
      (m) => this.postMessage(m),
      getErrorMessage,
      this.getWorkspaceDirectory(),
      () => this.fetchAndSendProviders(),
      operation,
    )
    const set = (m: unknown) => {
      this.configReadGeneration++
      this.cachedConfigMessage = m
      if (m && typeof m === "object" && "globalConfig" in m)
        this.cachedGlobalConfig = (m as { globalConfig?: Config }).globalConfig ?? null
    }
    const method = typeof msg.method === "number" ? msg.method : 0
    const key = typeof msg.apiKey === "string" ? msg.apiKey : undefined
    const keyChanged = msg.apiKeyChanged === true
    const model = typeof msg.activateModelID === "string" ? msg.activateModelID : undefined
    const code = typeof msg.code === "string" ? msg.code : undefined
    const config = msg.config && typeof msg.config === "object" ? (msg.config as Record<string, unknown>) : undefined
    const metadata =
      msg.metadata && typeof msg.metadata === "object" ? (msg.metadata as Record<string, unknown>) : undefined
    if (msg.type === "connectProvider" && key) return connectProviderAction(ctx, rid, pid, key, metadata)
    if (msg.type === "authorizeProviderOAuth") return authorizeOAuthAction(ctx, rid, pid, method)
    if (msg.type === "completeProviderOAuth") return completeOAuthAction(ctx, rid, pid, method, code)
    if (msg.type === "disconnectProvider") {
      const disconnected = await disconnectProviderAction(ctx, rid, pid, this.cachedConfigMessage, set)
      if (disconnected) await this.resetAutocompleteAfterProviderRemoval(pid)
      return
    }
    if (msg.type === "saveCustomProvider" && config) {
      const label = msg.label === "only" || msg.label === "unchanged" ? msg.label : undefined
      return saveCustomProviderAction(ctx, rid, pid, config, key, keyChanged, this.cachedConfigMessage, set, model, label, msg.baseline)
    }
  }

  private async handleFetchCustomProviderModels(msg: Record<string, unknown>): Promise<void> {
    const rid = typeof msg.requestId === "string" ? msg.requestId : ""
    const url = typeof msg.baseURL === "string" ? msg.baseURL : ""
    if (!rid || !url) return
    const key =
      typeof msg.apiKey === "string" ? msg.apiKey : resolveStoredKey(this.storedProviderKeys, msg.providerID, url)
    const headers = msg.headers && typeof msg.headers === "object" ? (msg.headers as Record<string, string>) : undefined
    try {
      const models = await fetchOpenAIModels({
        baseURL: url,
        apiKey: key,
        headers,
        ...providerModelsDiagnostic(rid, msg.providerID, url, this.getWorkspaceDirectory()),
      })
      this.postMessage({ type: "customProviderModelsFetched", requestId: rid, models })
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : "Failed to fetch models"
      const auth = err instanceof FetchModelsError && err.auth
      this.postMessage({ type: "customProviderModelsFetched", requestId: rid, error: message, auth })
    }
  }

  /**
   * Fetch agents (modes) from the backend and send to webview.
   */
  private async fetchAndSendAgents(): Promise<void> {
    if (!this.client) {
      if (this.cachedAgentsMessage) {
        this.postMessage(this.cachedAgentsMessage)
      }
      return
    }

    try {
      const workspaceDir = this.getWorkspaceDirectory()
      const { data: agents } = await retry(() =>
        this.client!.app.agents({ directory: workspaceDir }, { throwOnError: true }),
      )

      const ordinaryAgents = excludeReservedAgents(agents, removedAgentNames)
      const { visible, defaultAgent } = filterVisibleAgents(ordinaryAgents)

      const message = {
        type: "agentsLoaded",
        agents: visible.map(mapAgent),
        allAgents: ordinaryAgents.map(mapAgent),
        defaultAgent,
      }
      this.cachedAgentsMessage = message
      this.postMessage(message)
    } catch (error) {
      console.error("[ChipMate New] ChipMateProvider: Failed to fetch agents:", error)
    }
  }

  private async handleSetDocumentAgentScope(sessionID: string, scope: "documents"): Promise<void> {
    if (!this.client) return
    if (scope !== "documents") return
    try {
      await this.updateSessionMetadata(sessionID, (metadata) => {
        delete metadata["chipmate.documentAgent.scope"]
        return metadata
      })
    } catch (error) {
      console.error("[ChipMate New] ChipMateProvider: Failed to restore document-only scope:", error)
      this.postMessage({ type: "error", message: getErrorMessage(error) || "Failed to restore document-only scope" })
    }
  }

  private async updateSessionMetadata(
    sessionID: string,
    update: (metadata: Record<string, unknown>) => Record<string, unknown>,
  ): Promise<void> {
    if (!this.client) throw new Error("Not connected to CLI backend")
    const client = this.client
    const directory = this.getWorkspaceDirectory(sessionID)
    const previous = this.sessionMetadataUpdates.get(sessionID) ?? Promise.resolve()
    const operation = previous
      .catch(() => undefined)
      .then(async () => {
        const current = await client.session.get({ sessionID, directory }, { throwOnError: true })
        const metadata = update({ ...current.data.metadata })
        const updated = await client.session.update({ sessionID, directory, metadata }, { throwOnError: true })
        if (this.currentSession?.id === sessionID && this.matchesSessionSelection(sessionID)) {
          this.setCurrentSession(updated.data)
        }
        this.postMessage({ type: "sessionUpdated", session: this.sessionToWebview(updated.data) })
      })
    const settled = operation.then(
      () => undefined,
      () => undefined,
    )
    this.sessionMetadataUpdates.set(sessionID, settled)
    void settled.finally(() => {
      if (this.sessionMetadataUpdates.get(sessionID) === settled) this.sessionMetadataUpdates.delete(sessionID)
    })
    return operation
  }

  private async fetchAndSendSkills(): Promise<void> {
    if (!this.client) {
      if (this.cachedSkillsMessage) {
        this.postMessage(this.cachedSkillsMessage)
      }
      return
    }

    try {
      const workspaceDir = this.getWorkspaceDirectory()
      const { data: skills } = await retry(() =>
        this.client!.app.skills({ directory: workspaceDir }, { throwOnError: true }),
      )

      const targets = this.skillRemoval?.issue(skills, workspaceDir) ?? []
      const removable = new Map(targets.map((target) => [path.resolve(target.location), target]))
      const message = {
        type: "skillsLoaded",
        skills: skills.map((skill) => {
          const target = removable.get(path.resolve(skill.location))
          if (!target) return skill
          return { ...skill, removeToken: target.targetToken, scope: target.scope }
        }),
      }
      this.cachedSkillsMessage = message
      this.postMessage(message)
    } catch (error) {
      console.error("[ChipMate New] ChipMateProvider: Failed to fetch skills:", error)
    }
  }

  private clearCommandsCache(): void {
    this.cachedCommandsMessage = null
    clearCommandsCache()
  }

  private async fetchAndSendCommands(): Promise<void> {
    if (!this.client) {
      if (this.cachedCommandsMessage) {
        this.postMessage(this.cachedCommandsMessage)
      }
      return
    }

    try {
      const dir = this.getWorkspaceDirectory()
      const message = await loadCommands(this.client, dir)

      this.cachedCommandsMessage = message
      this.postMessage(message)
    } catch (error) {
      console.error("[ChipMate New] ChipMateProvider: Failed to fetch commands:", error)
    }
  }

  private async handleRemoveLocalSkill(request: SkillRemoveRequest): Promise<void> {
    const post = (phase: SkillRemovePhase) =>
      this.postMessage({ type: "skillRemoveProgress", requestId: request.requestId, phase })
    const result = this.skillRemoval
      ? await this.skillRemoval.remove(request, this.getWorkspaceDirectory(), post)
      : { ...request, success: false, error: "本地 Skill 删除服务不可用。" }
    this.cachedSkillsMessage = null
    this.clearCommandsCache()
    await Promise.all([this.fetchAndSendSkills(), this.fetchAndSendCommands()])
    this.postMessage({ type: "skillRemoveResult", ...result })
    if (result.success) {
      void vscode.window.showInformationMessage("Skill 已删除，无需重启。")
      return
    }
    void vscode.window.showErrorMessage(`Skill 删除失败：${result.error ?? "未知错误"}`)
    this.requirements.clear()
    return
  }

  /** Remove an agent via the CLI backend, then refresh. */
  private async handleRemoveAgent(name: string): Promise<void> {
    if (!this.client) return
    try {
      const result = await this.client.chipmate.removeAgent({ name, directory: this.getWorkspaceDirectory() })
      if (result.error) {
        console.error("[ChipMate New] removeAgent returned error:", result.error)
      }
    } catch (err) {
      console.error("[ChipMate New] Failed to remove agent:", err)
    }
    this.cachedAgentsMessage = null
    await this.fetchAndSendAgents()
    this.requirements.clear()
  }

  private async handleRemoveMcp(name: string): Promise<void> {
    const removed = await removeMcp(this.removeConfigItemCtx, name)
    if (!removed) {
      console.error("[ChipMate New] ChipMateProvider: Failed to remove MCP server:", name)
    }
  }

  private async refreshMcpStatus(): Promise<void> {
    await this.fetchAndSendMcpStatus()
    this.requirements.clear()
  }

  private async fetchAndSendMcpStatus(): Promise<void> {
    if (!this.client) {
      if (this.cachedMcpStatusMessage) {
        this.postMessage(this.cachedMcpStatusMessage)
      }
      return
    }

    try {
      const directory = this.getWorkspaceDirectory()
      const { data } = await retry(() => this.client!.mcp.status({ directory }))
      if (data) {
        const message = { type: "mcpStatusLoaded", status: data }
        this.cachedMcpStatusMessage = message
        this.postMessage(message)
      }
    } catch (error) {
      console.error("[ChipMate New] ChipMateProvider: Failed to fetch MCP status:", error)
    }
  }

  private async handleMemoryMessage(message: Record<string, unknown>): Promise<boolean> {
    return this.memory.handle(message)
  }

  /**
   * Fetch backend config and send to webview.
   */
  private async fetchAndSendConfig(type: "configLoaded" | "configUpdated" = "configLoaded"): Promise<void> {
    const client = this.client
    if (!client || this.connectionState !== "connected") {
      if (type === "configLoaded" && this.cachedConfigMessage) this.postMessage(this.cachedConfigMessage)
      return
    }
    if (this.pending > 0) return
    const connection = this.connectionGeneration
    const directory = this.getWorkspaceDirectory()
    const pending = this.configRead
    if (type === "configLoaded" && pending?.client === client && pending.directory === directory &&
        pending.connection === connection && pending.generation === this.configReadGeneration) return pending.result

    const generation = ++this.configReadGeneration
    const result = this.readAndPostConfig(type, client, directory, connection, generation)
    this.configRead = { client, directory, connection, generation, result }
    try {
      await result
    } finally {
      if (this.configRead?.result === result) this.configRead = undefined
    }
  }

  private async readAndPostConfig(
    type: "configLoaded" | "configUpdated", client: ChipMateClient, directory: string, connection: number, generation: number,
  ): Promise<void> {
    try {
      // 覆盖层已读取同一份生效配置。全局导出仍需原始配置，不能替换为已展开代理的覆盖层。
      const [{ data: overlay }, { data: global }] = await Promise.all([
        retry(() => client.config.overlay({ directory, scope: "project" }, { throwOnError: true })),
        client.global.config.get({ throwOnError: true }),
      ])
      const config = overlay?.effective ?? (await retry(() => client.config.get({ directory }, { throwOnError: true }))).data
      if (generation !== this.configReadGeneration || connection !== this.connectionGeneration || this.pending > 0 || client !== this.client ||
          this.connectionState !== "connected" || directory !== this.getWorkspaceDirectory()) return
      this.cachedGlobalConfig = global ?? null
      const message = {
        type: "configLoaded",
        config,
        globalConfig: global,
        projectConfig: overlay?.project,
        settings: { maxCost: this.maxCostSetting(), languageCommitMessage: this.commitMessageLanguageSetting() },
        features: configFeatures(config),
      }
      this.cachedConfigMessage = message
      this.postMessage({ ...message, type })
    } catch (error) {
      console.error("[ChipMate New] ChipMateProvider: Failed to fetch config:", error)
    }
  }

  /** Fetch global-only config (no project/managed layers) for settings export. */
  private async fetchAndSendGlobalConfig(): Promise<void> {
    if (!this.client || this.connectionState !== "connected") return
    try {
      const { data: config } = await this.client.global.config.get({ throwOnError: true })
      this.cachedGlobalConfig = config ?? null
      this.postMessage({ type: "globalConfigLoaded", config })
    } catch (error) {
      console.error("[ChipMate New] ChipMateProvider: Failed to fetch global config:", error)
    }
  }

  private async handleIndexingMessage(message: {
    type: string
    tab?: string
    scope?: "global" | "project"
    runId?: string
  }): Promise<boolean> {
    switch (message.type) {
      case "indexStorage.list":
      case "indexStorage.action":
        void handleIndexStorage(
          message as IndexStorageRequest,
          this.connectionService.getServerConfig(),
          this.getIndexingDirectory(),
          (result) => this.postMessage(result),
        )
        return true
      case "requestIndexingStatus":
        void this.fetchAndSendIndexingStatus().catch((err) =>
          console.error("[ChipMate New] fetchAndSendIndexingStatus failed:", err),
        )
        return true
      case "copyDocumentIndexingDiagnostics":
        if (typeof message.runId === "string") {
          void this.copyDocumentIndexingDiagnostics(message.runId).catch((err) => {
            console.error("[ChipMate New] copyDocumentIndexingDiagnostics failed:", err)
            void vscode.window.showErrorMessage(`复制 Document RAG 完整诊断失败：${getErrorMessage(err)}`)
          })
        }
        return true
      case "selectDocumentRagFolder":
        void this.selectDocumentRagFolder(message.scope ?? "project").catch((err) =>
          console.error("[ChipMate New] selectDocumentRagFolder failed:", err),
        )
        return true
      case "rebuildDocumentRag":
        void this.rebuildDocumentRag().catch((err) => console.error("[ChipMate New] rebuildDocumentRag failed:", err))
        return true
      case "requestIndexingSettings":
        this.postMessage(buildIndexingSettingsMessage())
        return true
      case "requestChatSettings":
        this.postMessage(buildChatSettingsMessage())
        return true
      case "requestChipMateEmbeddingModels":
        void this.fetchAndSendChipMateEmbeddingModels().catch((err) =>
          console.error("[ChipMate New] fetchAndSendChipMateEmbeddingModels failed:", err),
        )
        return true
      case "requestImageModels":
        void this.fetchAndSendImageModels().catch((err) =>
          console.error("[ChipMate New] fetchAndSendImageModels failed:", err),
        )
        return true
      case "openSettingsTab":
        if (message.tab === "indexing") {
          await vscode.commands.executeCommand("chipmate.v2.openIndexingSettings")
        }
        return true
      default:
        return false
    }
  }

  private async copyDocumentIndexingDiagnostics(runId: string): Promise<void> {
    const dir = this.getIndexingDirectory()
    const client = this.client
    if (!dir || !client || !/^[A-Za-z0-9_-]{1,128}$/.test(runId)) {
      throw new Error("Document RAG 诊断上下文不可用。")
    }
    const { data: report } = await client.indexing.documents.diagnostics(
      { runId, directory: dir },
      { throwOnError: true },
    )
    if (!report) throw new Error("Document indexing diagnostic report is unavailable.")
    await vscode.env.clipboard.writeText(formatDocumentDiagnosticReport(report))
    void vscode.window.showInformationMessage("Document RAG 完整诊断已复制。")
  }

  private fetchAndSendIndexingStatus(): Promise<void> {
    if (this.indexing.dead) return Promise.resolve()
    const dir = this.getIndexingDirectory()
    if (!dir) {
      this.postIndexingStandby("Open a file in the target workspace to view indexing status.")
      return Promise.resolve()
    }

    const client = this.client
    if (!client) {
      if (this.cachedIndexingStatusMessage && this.indexing.dir && sameDirectory(this.indexing.dir, dir)) {
        this.postMessage(this.cachedIndexingStatusMessage)
      }
      return Promise.resolve()
    }

    const config = this.connectionService.getServerConfig?.()
    if (!config) return Promise.resolve()

    const revision = this.indexing.revision
    const target = this.indexing.target
    const request = ++this.indexing.request
    const generation = this.connectionGeneration
    return (async () => {
      void MemoryDebug.append({ event: "indexing.status.request", data: { workspace: MemoryDebug.hash(dir) } })
      const auth = Buffer.from(`chipmate:${config.password}`).toString("base64")
      const res = await fetch(`${config.baseUrl}/indexing/status`, {
        headers: {
          Authorization: `Basic ${auth}`,
          "x-chipmate-directory": encodeURIComponent(dir),
        },
      })
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      const status = (await res.json()) as IndexingStatus
      if (
        this.indexing.dead ||
        target !== this.indexing.target ||
        revision !== this.indexing.revision ||
        generation !== this.connectionGeneration ||
        client !== this.client ||
        !this.isCurrentIndexingDirectory(dir) ||
        request <= this.indexing.accepted
      )
        return

      this.indexing.accepted = request
      this.storeIndexingStatus(dir, status)
      void MemoryDebug.append({
        event: "indexing.status.response",
        data: { workspace: MemoryDebug.hash(dir), state: status.state },
      })
    })().catch((error) => {
      if (
        this.indexing.dead ||
        target !== this.indexing.target ||
        revision !== this.indexing.revision ||
        generation !== this.connectionGeneration ||
        client !== this.client ||
        !this.isCurrentIndexingDirectory(dir) ||
        request <= this.indexing.accepted
      )
        return
      console.error("[ChipMate New] ChipMateProvider: Failed to fetch indexing status:", error)
    })
  }

  private acceptIndexingStatus(dir: string, status: IndexingStatus): void {
    if (this.indexing.dead || !this.isCurrentIndexingDirectory(dir)) return
    this.indexing.revision += 1
    this.storeIndexingStatus(dir, status)
  }

  private storeIndexingStatus(dir: string, status: IndexingStatus): void {
    if (this.indexing.dead || !this.isCurrentIndexingDirectory(dir)) return
    const message = { type: "indexingStatusLoaded", status }
    this.indexing.dir = dir
    this.cachedIndexingStatusMessage = message
    this.recordIndexingStatus(status)
    this.postMessage(message)
  }

  private postIndexingStandby(message: string): void {
    const status: IndexingStatus = {
      state: "Standby",
      message,
      processedFiles: 0,
      totalFiles: 0,
      percent: 0,
    }
    this.postMessage({ type: "indexingStatusLoaded", status })
  }

  private isCurrentIndexingDirectory(dir: string): boolean {
    const current = this.getIndexingDirectory()
    return Boolean(current && sameDirectory(current, dir))
  }

  private updateIndexingTarget(previous: string | undefined): void {
    if (this.indexing.dead) return
    const current = this.getIndexingDirectory()
    const same = previous ? Boolean(current && sameDirectory(previous, current)) : current === undefined
    if (same) return

    this.indexing.revision += 1
    this.indexing.target += 1
    this.indexing.dir = undefined
    this.cachedIndexingStatusMessage = null
    this.postIndexingStandby(
      current ? "Loading indexing status for the current project." : "Open a file in a workspace to select a project.",
    )
    if (current && this.connectionState === "connected") void this.fetchAndSendIndexingStatus()
  }

  private async selectDocumentRagFolder(scope: "global" | "project" = "project"): Promise<void> {
    const root = this.getIndexingDirectory()
    if (!root) {
      void vscode.window.showWarningMessage("Open a workspace folder before adding Document RAG folders.")
      return
    }
    const target = this.indexing.target

    const picks = await vscode.window.showOpenDialog({
      canSelectFiles: false,
      canSelectFolders: true,
      canSelectMany: true,
      defaultUri: vscode.Uri.file(root),
      openLabel: "Add Folder",
    })
    if (!picks || picks.length === 0) return
    if (this.indexing.dead) return
    if (target !== this.indexing.target || !this.isCurrentIndexingDirectory(root)) {
      void vscode.window.showWarningMessage("The project changed while selecting Document RAG folders. Try again.")
      return
    }

    const workspace = await realpath(root).catch(() => path.resolve(root))
    const selected = await Promise.all(
      picks.map(async (uri) => {
        const file = await realpath(uri.fsPath).catch(() => path.resolve(uri.fsPath))
        const rel = path.relative(workspace, file)
        if (!rel || rel === "." || !outside(rel)) return undefined
        return {
          path: file,
          approval: { path: file, ...(scope === "project" ? { workspace } : {}) },
        }
      }),
    )
    const valid = selected.filter((item): item is NonNullable<typeof item> => Boolean(item))
    if (valid.length !== picks.length) {
      void vscode.window.showInformationMessage(
        "Folders inside the current workspace are already included in Document RAG.",
      )
    }
    const roots = [...new Map(valid.map((item) => [item.path, item])).values()]
    const approvals = roots.map((item) => item.approval)
    if (approvals.length > 0) {
      const action = "Allow and Add"
      const choice = await vscode.window.showWarningMessage(
        "Files in external Document RAG folders will be read and sent to the configured embedding provider.",
        { modal: true },
        action,
      )
      if (choice !== action) return
    }
    if (this.indexing.dead) return
    if (target !== this.indexing.target || !this.isCurrentIndexingDirectory(root)) {
      void vscode.window.showWarningMessage("The project changed while authorizing Document RAG folders. Try again.")
      return
    }
    const paths = roots.map((item) => item.path)
    if (paths.length > 0) {
      this.postMessage({ type: "documentRagFoldersSelected", scope, paths, approvals })
    }
  }

  private async rebuildDocumentRag(): Promise<void> {
    const config = this.connectionService.getServerConfig()
    const client = this.client
    if (!config || !client) {
      this.postMessage({ type: "error", message: "Not connected to CLI backend" })
      return
    }

    const dir = this.getIndexingDirectory()
    if (!dir) {
      this.postMessage({ type: "error", message: "Open a workspace folder before rebuilding Document RAG" })
      return
    }

    const generation = this.connectionGeneration
    const revision = ++this.indexing.revision
    const target = this.indexing.target

    try {
      const auth = Buffer.from(`chipmate:${config.password}`).toString("base64")
      const res = await fetch(`${config.baseUrl}/indexing/documents/rebuild`, {
        method: "POST",
        headers: {
          Authorization: `Basic ${auth}`,
          "x-chipmate-directory": encodeURIComponent(dir),
        },
      })
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      const status = (await res.json()) as IndexingStatus
      if (
        this.indexing.dead ||
        target !== this.indexing.target ||
        revision !== this.indexing.revision ||
        generation !== this.connectionGeneration ||
        client !== this.client ||
        !this.isCurrentIndexingDirectory(dir)
      )
        return
      this.indexing.revision += 1
      this.storeIndexingStatus(dir, status)
    } catch (error) {
      if (
        this.indexing.dead ||
        target !== this.indexing.target ||
        revision !== this.indexing.revision ||
        generation !== this.connectionGeneration ||
        client !== this.client ||
        !this.isCurrentIndexingDirectory(dir)
      )
        return
      console.error("[ChipMate New] ChipMateProvider: Failed to rebuild document index:", error)
      this.postMessage({ type: "error", message: getErrorMessage(error) || "Failed to rebuild document index" })
    }
  }

  private recordIndexingStatus(status: IndexingStatus): void {
    if (!this.extensionContext) return
    writeIndexingStatus(this.extensionContext, status)
  }

  private async fetchAndSendChipMateEmbeddingModels(): Promise<void> {
    const catalog = await fetchChipMateEmbeddingModelCatalog()
    const message = { type: "chipmateEmbeddingModelsLoaded", catalog }
    this.cachedChipMateEmbeddingModelsMessage = message
    this.postMessage(message)
  }

  private async fetchAndSendImageModels(): Promise<void> {
    const dir = this.getWorkspaceDirectory()
    const result = await fetchImageModels(this.connectionService, dir)
    if (!result.ok) {
      if (this.cachedImageModelsMessage) {
        this.postMessage(this.cachedImageModelsMessage)
      }
      return
    }
    const message = { type: "imageModelsLoaded" as const, models: result.models }
    this.cachedImageModelsMessage = message
    this.postMessage(message)
  }

  /**
   * Seed sessionStatusMap with current session statuses on connect.
   * Without this, the Settings panel (which has no tracked sessions) would see
   * busyCount() = 0 for sessions that were already running before it opened.
   *
   * @param reconcile When true, reset locally-busy sessions absent from the
   *   server response to idle (crash recovery). Set to false on SSE reconnects
   *   to avoid a race where a brief HTTP fetch gap causes the spinner to vanish.
   */
  private async seedSessionStatusMap(reconcile = true): Promise<void> {
    if (!this.client || this.connectionState !== "connected") return
    const dir = this.getWorkspaceDirectory()
    const client = this.client
    const generation = this.connectionGeneration
    const revision = this.sessionStatusRevision
    await seedSessionStatuses(
      client,
      dir,
      this.sessionStatusMap,
      (msg) => this.postMessage(msg),
      reconcile,
      (sessionID) =>
        this.client === client &&
        this.connectionGeneration === generation &&
        (this.sessionStatusRevisions.get(sessionID) ?? 0) <= revision,
    )
    this.notifySessionExportWaiters()
  }

  private waitForSessionExportIdle(sessionIDs: string[], token: vscode.CancellationToken): Promise<void> {
    return new Promise((resolve, reject) => {
      let cancellation: vscode.Disposable | undefined
      let settled = false
      const finish = (error?: Error) => {
        if (settled) return
        settled = true
        this.sessionExportWaiters.delete(check)
        cancellation?.dispose()
        if (error) reject(error)
        else resolve()
      }
      const check = () => {
        if (token.isCancellationRequested) {
          finish(new Error("已取消导出。"))
          return
        }
        if (this.sessionExportDisposed || this.connectionState !== "connected" || !this.client) {
          finish(new Error("ChipMate 后端连接已断开，导出已停止。"))
          return
        }
        if (sessionIDs.every((sessionID) => this.sessionStatusMap.get(sessionID) === "idle")) finish()
      }
      this.sessionExportWaiters.add(check)
      cancellation = token.onCancellationRequested(check)
      check()
    })
  }

  private notifySessionExportWaiters(): void {
    for (const check of [...this.sessionExportWaiters]) check()
  }

  /**
   * Fetch the latest merged config and push it as configUpdated.
   * Called when global.config.updated SSE fires (config changed without a full dispose).
   */
  private fetchAndSendConfigUpdated(): Promise<void> {
    return this.fetchAndSendConfig("configUpdated")
  }

  /**
   * Fetch config warnings from the server and display a single consolidated
   * VS Code warning with a "Show Details" action button.
   * Only shown once per provider lifecycle (flag resets on dispose/re-create, not on SSE reconnect).
   */
  private async checkConfigWarnings(from: string): Promise<void> {
    if (this.configWarningsShown) {
      console.log("[ChipMate New] ChipMateProvider: config warnings already shown", { from })
      return
    }
    if (!this.client) {
      console.log("[ChipMate New] ChipMateProvider: config warnings skipped (no client)", { from })
      return
    }
    try {
      const dir = this.getWorkspaceDirectory()
      console.log("[ChipMate New] ChipMateProvider: checking config warnings", { from, dir })
      const result = await this.client.config.warnings({ directory: dir })
      const list = result?.data ?? []
      console.log("[ChipMate New] ChipMateProvider: config warnings fetched", { from, count: list.length })
      if (list.length === 0) return
      this.configWarningsShown = true

      const first = list[0]!
      const summary = list.length === 1 ? first.message : `${first.message} (and ${list.length - 1} more)`
      console.warn("[ChipMate New] ChipMateProvider: showing config warnings", {
        from,
        count: list.length,
        path: first.path,
      })

      const action = await vscode.window.showWarningMessage(`Config: ${summary}`, "Show Details")
      if (action === "Show Details") {
        const lines = list.map((w) => {
          const base = `${w.path}\n  ${w.message}`
          return w.detail ? `${base}\n  ${w.detail}` : base
        })
        const channel = vscode.window.createOutputChannel("ChipMate Config Warnings")
        channel.clear()
        channel.appendLine(lines.join("\n\n"))
        channel.show()
      }
    } catch (err) {
      console.warn("[ChipMate New] ChipMateProvider: checkConfigWarnings failed:", { from, err })
    }
  }

  private notificationsContext(): NotificationsContext {
    return {
      context: this.extensionContext,
      client: this.client,
      cached: () => this.cachedNotificationsMessage,
      set: (message) => {
        this.cachedNotificationsMessage = message
      },
      post: (message) => this.postMessage(message),
      notify: (id) => this.connectionService.notifyNotificationDismissed(id),
    }
  }

  private async fetchAndSendNotifications(): Promise<void> {
    if (isInternalOfflineBuild()) {
      const message: NotificationsMessage = { type: "notificationsLoaded", notifications: [], dismissedIds: [] }
      this.cachedNotificationsMessage = message
      this.postMessage(message)
      return
    }
    await fetchNotifications(this.notificationsContext())
  }

  // Cloud session methods extracted to chipmate-provider/handlers/cloud-session.ts

  private async handleDismissNotification(notificationId: string): Promise<void> {
    await dismissNotification(this.notificationsContext(), notificationId)
  }

  /** Read attention settings from VS Code config and push to webview. */
  private sendNotificationSettings(): void {
    const attention = vscode.workspace.getConfiguration("chipmate.v2.attention")
    this.postMessage({
      type: "notificationSettingsLoaded",
      settings: {
        attentionEnabled: attention.get<boolean>("enabled", false),
        attentionSound: attention.get<string>("sound", "default"),
      },
    })
  }

  private sendTimelineSetting(): void {
    const config = vscode.workspace.getConfiguration("chipmate.v2")
    this.postMessage({
      type: "timelineSettingLoaded",
      visible: config.get<boolean>("showTaskTimeline", true),
    })
  }

  private sendWorkStyle(): void {
    this.postMessage(getWorkStylePayload())
  }

  private async fetchAndSendSandboxDefault(directory = this.getContextDirectory(), requestID?: string): Promise<void> {
    const revision = ++this.sandboxRevision
    const generation = this.connectionGeneration
    const client = this.client
    const sandbox = sandboxClient(client)
    if (!client || !sandbox || this.connectionState !== "connected") return
    try {
      const [desired, result] = await Promise.all([
        sandboxDefault(this.connectionService.sandboxPreference, client, directory),
        sandbox.support({ directory }, { throwOnError: true }),
      ])
      if (this.connectionState !== "connected" || this.connectionGeneration !== generation || this.client !== client)
        return
      this.postMessage({
        type: "sandboxDefaultStatus",
        desired,
        enabled: desired && result.data.available,
        available: result.data.available,
        reason: result.data.reason,
        revision,
        requestID,
      })
    } catch (error) {
      if (this.connectionState !== "connected" || this.connectionGeneration !== generation || this.client !== client)
        return
      this.postMessage({
        type: "sandboxDefaultStatus",
        desired: false,
        enabled: false,
        available: false,
        reason: getErrorMessage(error) || "Failed to load sandbox default",
        revision,
        requestID,
      })
    }
  }

  private async handleSetSandboxDefault(
    enabled: boolean,
    requestID: string,
    directory = this.getContextDirectory(),
  ): Promise<void> {
    const client = this.client
    const sandbox = sandboxClient(client)
    if (!client || !sandbox || this.connectionState !== "connected") {
      await this.fetchAndSendSandboxDefault(directory, requestID)
      return
    }
    try {
      await this.connectionService.sandboxPreference.set(enabled, async () => {
        const { data } = await sandbox.support({ directory }, { throwOnError: true })
        if (!data.available) throw new Error(data.reason ?? "Sandbox backend is unavailable")
      })
      await this.fetchAndSendSandboxDefault(directory, requestID)
      vscode.window.showInformationMessage(
        enabled ? "Sandbox enabled for new sessions" : "Sandbox disabled for new sessions",
      )
    } catch (error) {
      this.postMessage({
        type: "sandboxDefaultStatus",
        desired: this.connectionService.sandboxPreference.resolve(false),
        enabled: false,
        available: false,
        reason: getErrorMessage(error) || "Failed to update sandbox default",
        revision: ++this.sandboxRevision,
        requestID,
      })
    }
  }

  private postSandboxError(sessionID: string, error: unknown, revision: number, requestID?: string): void {
    this.postMessage({
      type: "sandboxStatusError",
      sessionID,
      directory: this.getWorkspaceDirectory(sessionID),
      message: getErrorMessage(error) || "Failed to update sandbox",
      requestID,
      revision,
    })
  }

  private async fetchAndSendSandboxStatus(sessionID: string, requestID?: string): Promise<void> {
    const revision = ++this.sandboxRevision
    const generation = this.connectionGeneration
    const client = this.client
    const sandbox = client?.sandbox
    if (!sandbox?.status) return
    if (this.connectionState !== "connected") {
      this.postSandboxError(sessionID, "Not connected to CLI backend", revision, requestID)
      return
    }
    try {
      const directory = this.getWorkspaceDirectory(sessionID)
      const { data } = await sandbox.status({ sessionID, directory }, { throwOnError: true })
      if (this.connectionState !== "connected" || this.connectionGeneration !== generation || this.client !== client)
        return
      if (!sameDirectory(data.directory, this.getWorkspaceDirectory(sessionID))) {
        if (requestID) void this.fetchAndSendSandboxStatus(sessionID, requestID)
        return
      }
      this.postMessage({ type: "sandboxStatus", sessionID, revision, ...data, requestID })
    } catch (error) {
      if (this.connectionState !== "connected" || this.connectionGeneration !== generation || this.client !== client)
        return
      this.postSandboxError(sessionID, error, revision, requestID)
    }
  }

  private sandboxKey(input: {
    sessionID?: string
    draftID?: string
    agentManagerContext?: string
    contextDirectory?: string
  }): string {
    if (input.sessionID) return `session:${input.sessionID}`
    if (input.draftID) return `draft:${input.draftID}`
    return `context:${input.agentManagerContext ?? ""}:${input.contextDirectory ?? this.getRootDirectory()}`
  }

  private handleToggleSandbox(input: {
    sessionID?: string
    draftID?: string
    requestID: string
    agentManagerContext?: string
    contextDirectory?: string
  }): Promise<void> {
    const key = this.sandboxKey(input)
    const pending = this.sandboxTransitions.get(key)
    if (pending) return pending.catch(() => undefined)
    const operation = this.runToggleSandbox(input, key)
    this.sandboxTransitions.set(key, operation)
    return operation
      .catch(() => undefined)
      .finally(() => {
        for (const [id, active] of this.sandboxTransitions) {
          if (active === operation) this.sandboxTransitions.delete(id)
        }
      })
  }

  private async runToggleSandbox(
    input: {
      sessionID?: string
      draftID?: string
      requestID: string
      agentManagerContext?: string
      contextDirectory?: string
    },
    key: string,
  ): Promise<void> {
    const revision = ++this.sandboxRevision
    if (!input.sessionID) {
      const error = new Error("Sandbox session is required")
      this.postSandboxError("", error, revision, input.requestID)
      throw error
    }
    const generation = this.connectionGeneration
    const client = this.client
    const sandbox = client?.sandbox
    if (!sandbox?.toggle || this.connectionState !== "connected") {
      const error = new Error("Not connected to CLI backend")
      this.postSandboxError(input.sessionID ?? "", error, revision, input.requestID)
      throw error
    }
    const resolved = await this.resolveSession(
      input.sessionID,
      input.draftID,
      input.agentManagerContext,
      input.contextDirectory,
    ).catch((error) => {
      this.postSandboxError(input.sessionID ?? "", error, revision, input.requestID)
      throw error
    })
    if (!resolved) {
      const error = new Error("Failed to resolve sandbox session")
      this.postSandboxError(input.sessionID ?? "", error, revision, input.requestID)
      throw error
    }
    const operation = this.sandboxTransitions.get(key)
    if (operation) this.sandboxTransitions.set(`session:${resolved.sid}`, operation)
    if (this.connectionGeneration !== generation || this.client !== client) {
      throw new Error("Sandbox connection changed")
    }
    try {
      const { data } = await sandbox.toggle(
        { sessionID: resolved.sid, directory: resolved.dir },
        { throwOnError: true },
      )
      if (this.connectionState !== "connected" || this.connectionGeneration !== generation || this.client !== client) {
        throw new Error("Sandbox connection changed")
      }
      if (!data.available) throw new Error(data.reason ?? "Sandbox backend is unavailable")
      if (!sameDirectory(data.directory, this.getWorkspaceDirectory(resolved.sid))) {
        throw new Error("Session directory changed during sandbox toggle")
      }
      const remembered = await this.connectionService.sandboxPreference
        .set(data.enabled)
        .then(() => true)
        .catch((error) => {
          console.error("[ChipMate New] Failed to persist sandbox default:", error)
          return false
        })
      this.postMessage({
        type: "sandboxStatus",
        sessionID: resolved.sid,
        revision,
        ...data,
        requestID: input.requestID,
      })
      if (!remembered) {
        vscode.window.showWarningMessage(
          `Sandbox ${data.enabled ? "enabled" : "disabled"} for this session, but the new-session default could not be saved`,
        )
        return
      }
      vscode.window.showInformationMessage(data.enabled ? "Sandbox enabled" : "Sandbox disabled")
    } catch (error) {
      if (this.connectionState === "connected" && this.connectionGeneration === generation && this.client === client) {
        this.postSandboxError(resolved.sid, error, revision, input.requestID)
        void this.fetchAndSendSandboxStatus(resolved.sid)
      }
      throw error
    }
  }

  private async handleUpdateConfig(
    partial: Partial<Config>,
    project: Partial<Config> = {},
    requestId: string,
    globalUnset: string[][] = [],
    projectUnset: string[][] = [],
  ): Promise<void> {
    if (!this.client || this.connectionState !== "connected") {
      this.postMessage({ type: "configUpdateFailed", requestId, message: "Not connected to CLI backend" })
      return
    }

    const refreshProviders =
      partial.provider !== undefined ||
      partial.disabled_providers !== undefined ||
      partial.enabled_providers !== undefined ||
      partial.hide_prompt_training_models !== undefined
    const refreshAgents =
      partial.default_agent !== undefined ||
      partial.agent !== undefined ||
      project.default_agent !== undefined ||
      project.agent !== undefined
    const hasGlobal = Object.keys(partial).length > 0 || globalUnset.length > 0
    const hasProject = Object.keys(project).length > 0 || projectUnset.length > 0
    const indexingOnly = isIndexingOnlySave(partial, project, globalUnset, projectUnset)

    this.configReadGeneration++
    this.pending++
    const dir = this.getWorkspaceDirectory()
    const operation = MemoryDebug.operation("settings-save", requestId)
    const started = Date.now()
    const controller = new AbortController()
    const timeout = setTimeout(
      () => controller.abort(new Error(`Settings save timed out after ${this.configSaveTimeoutMs}ms`)),
      this.configSaveTimeoutMs,
    )
    let stage: ConfigSaveStage = indexingOnly ? (hasGlobal ? "write-global" : "write-project") : "drain-prompts"
    void MemoryDebug.append({
      event: "settings.save.begin",
      operationId: operation,
      data: { stage },
    })

    try {
      if (!indexingOnly) {
        void MemoryDebug.append({ event: "settings.save.drain-prompts.begin", operationId: operation })
        await this.connectionService.drainPendingPrompts(controller.signal)
        void MemoryDebug.append({ event: "settings.save.drain-prompts.end", operationId: operation })
      }
      if (!hasGlobal && !hasProject) return

      let output: unknown
      if (hasGlobal) {
        stage = "write-global"
        const response = await this.client.config.overlayUpdate(
          { scope: "global", set: partial, unset: globalUnset, directory: dir },
          { throwOnError: true, signal: controller.signal, headers: MemoryDebug.header(operation) },
        )
        output = response.data
      }
      if (hasProject) {
        stage = "write-project"
        const response = await this.client.config.overlayUpdate(
          { scope: "project", set: project, unset: projectUnset, directory: dir },
          { throwOnError: true, signal: controller.signal, headers: MemoryDebug.header(operation) },
        )
        output = response.data
      }

      stage = "confirm"
      const resolved = configOverlayResult(output)
      if (!resolved) throw new ConfigProtocolMismatchError()
      const merged = resolved.effective
      this.cachedGlobalConfig = resolved.global
      this.cachedConfigMessage = {
        type: "configLoaded",
        config: merged,
        globalConfig: resolved.global,
        projectConfig: resolved.project,
        settings: { maxCost: this.maxCostSetting(), languageCommitMessage: this.commitMessageLanguageSetting() },
        features: configFeatures(merged),
      }
      this.postMessage({
        type: "configUpdated",
        requestId,
        config: merged,
        globalConfig: resolved.global,
        projectConfig: resolved.project,
        settings: { maxCost: this.maxCostSetting(), languageCommitMessage: this.commitMessageLanguageSetting() },
        features: configFeatures(merged),
      })
      this.requirements.clear()
      void MemoryDebug.append({
        event: "settings.save.end",
        operationId: operation,
        data: { stage, durationMs: Date.now() - started },
      })

      void Promise.all([
        refreshProviders ? this.fetchAndSendProviders() : Promise.resolve(),
        refreshAgents ? this.fetchAndSendAgents() : Promise.resolve(),
      ]).catch((error) => {
        console.warn("[ChipMate New] ChipMateProvider: Post-save config refresh failed:", getErrorMessage(error))
      })
    } catch (error) {
      const reason: ConfigSaveReason = controller.signal.aborted
        ? "timeout"
        : error instanceof ConfigProtocolMismatchError
          ? "protocol-mismatch"
          : "request-failed"
      void MemoryDebug.append({
        event: "settings.save.failed",
        operationId: operation,
        data: { reason, stage, durationMs: Date.now() - started },
      })
      this.postConfigFailure(error, requestId, reason, stage)
    } finally {
      clearTimeout(timeout)
      this.pending--
    }
  }
  private postConfigFailure(
    error: unknown,
    requestId: string,
    reason: ConfigSaveReason = "request-failed",
    stage?: ConfigSaveStage,
  ): void {
    console.error("[ChipMate New] ChipMateProvider: Failed to update config:", error)
    this.postMessage({
      type: "configUpdateFailed",
      requestId,
      reason,
      stage,
      message: getErrorMessage(error) || "Failed to update config",
      details: getConfigErrorDetails(error),
    })
  }
  private async selectNewSessionDirectory(draftID?: string) {
    const folders = vscode.workspace.workspaceFolders ?? []
    if (folders.length < 2) return this.getRootDirectory()
    const coordinator = this.opts.surface?.coordinator ?? this.connectionService.sessionSurfaces
    const content = draftID && coordinator
      ? (await coordinator.draftSnapshot({ kind: "draft", id: draftID })).content
      : undefined
    const recorded = Array.isArray(content?.workspaceFolders)
      ? folders.filter((folder) => content.workspaceFolders!.some((value) =>
        typeof value === "string" && sameDirectory(value, folder.uri.fsPath)))
      : []
    if (recorded.length === 1) return recorded[0]!.uri.fsPath
    const active = vscode.window.activeTextEditor?.document.uri ?? vscode.window.activeNotebookEditor?.notebook.uri
    const current = active && vscode.workspace.getWorkspaceFolder(active)
    if (!recorded.length && current && !content?.workspaceFolders?.length) return current.uri.fsPath
    const choices = recorded.length ? recorded : folders
    const selected = await vscode.window.showQuickPick(
      choices.map((folder) => ({ label: folder.name, description: folder.uri.fsPath, folder })),
      { placeHolder: "选择这个新会话使用的工作区目录" },
    )
    return selected?.folder.uri.fsPath
  }

  private async resolveSession(sessionID?: string, draftID?: string, context?: string, contextDirectory?: string) {
    if (!sessionID && this.opts.pendingSideChat) {
      const side = await this.pendingSideReady
      if (!side || this.sessionExportDisposed) return undefined
      return { sid: side.id, dir: side.directory }
    }
    const client = this.client
    if (!client) return undefined
    const sameAccount = this.currentAccount()

    const choose = !sessionID && !contextDirectory && (draftID || !this.currentSession) &&
      (vscode.workspace.workspaceFolders?.length ?? 0) > 1
    const directory = choose
      ? await this.selectNewSessionDirectory(draftID)
      : contextDirectory
    if ((choose && !directory) || !sameAccount()) return undefined
    const dir = resolveNewSessionDirectory({
      sessionID,
      currentSessionID: this.currentSession?.id,
      contextSessionID: this.contextSessionID,
      agentManagerContext: context,
      contextDirectory: directory,
      sessionDirectories: this.sessionDirectories,
      workspaceDirectory: this.getRootDirectory(),
    })

    const key = `${draftID ?? context ?? "new"}\0${dir}`
    const now = Date.now()
    for (const [draft, session] of this.draftSessions) {
      if (session.expires <= now) this.draftSessions.delete(draft)
    }
    if (!sessionID && draftID) {
      const resolved = this.draftSessions.get(key)
      if (resolved) {
        this.trackedSessionIds.add(resolved.sid)
        return { sid: resolved.sid, dir: resolved.dir }
      }
    }

    if (!sessionID && (draftID || !this.currentSession)) {
      const pending = this.sessionCreations.get(key)
      if (pending) return pending
      if (draftID) this.creatingDrafts.add(draftID)
      const creation = (async () => {
        const metadata = await sandboxSessionMetadata(this.connectionService.sandboxPreference, client, dir)
        if (!sameAccount()) return undefined
        const { data: session } = await client.session.create(
          { directory: dir, platform: this.opts.platform, metadata },
          { throwOnError: true },
        )
        if (!sameAccount()) return undefined
        if (draftID && this.closedDrafts.delete(draftID)) {
          await client.session.delete({ sessionID: session.id, directory: dir }, { throwOnError: true })
          return undefined
        }
        this.stopCurrentSessionProcesses(session.id)
        this.setCurrentSession(session)
        this.contextSessionID = session.id
        this.focusSession(session.id)
        this.trackDirectory(session.id, dir)
        this.trackedSessionIds.add(session.id)
        this.postMessage({
          type: "sessionCreated",
          session: this.sessionToWebview(session),
          draftID,
        })
        if (draftID && this.opts.surface) {
          this.opts.surface.coordinator.promote(
            { kind: "draft", id: draftID },
            { kind: "session", id: session.id },
            { title: session.title, directory: dir },
          )
        }
        const resolved = { sid: session.id, dir }
        if (draftID) this.draftSessions.set(key, { ...resolved, expires: Date.now() + 60_000 })
        return resolved
      })().finally(() => {
        if (!sameAccount()) return
        this.sessionCreations.delete(key)
        if (draftID) this.creatingDrafts.delete(draftID)
      })
      this.sessionCreations.set(key, creation)
      return creation
    }

    const sid = sessionID || this.currentSession?.id
    if (!sid) throw new Error("No session available")
    this.trackedSessionIds.add(sid)
    return { sid, dir }
  }

  private settleSidePreparation?: (side?: Session) => void
  private preparedSideBackend?: Promise<Session | undefined>
  private earlySideSending = false

  public setPreparedSideBackend(value: Promise<Session | undefined>): void {
    this.preparedSideBackend = value
  }

  private async sendEarlySideChat(text: string, messageID: string): Promise<void> {
    const pending = this.opts.pendingSideChat
    const surface = this.opts.surface
    if (!pending || !surface || this.earlySideSending || typeof text !== "string" || !text.trim() ||
        typeof messageID !== "string" || !/^msg_[a-f0-9]{48}$/.test(messageID)) return
    this.earlySideSending = true
    const operationId = pending.operationID
    this.recordStreamDiagnostic({ stage: "side-send", operationId, sessionID: pending.parent, messageID }, pending.directory)
    const sameAccount = this.currentAccount()
    try {
      const side = await this.preparedSideBackend
      if (!side) throw new Error("侧边对话还未就绪，草稿已保留。")
      const checkOwnership = () => {
        if (this.sessionExportDisposed || !sameAccount()) {
          throw new Error("连接已切换，草稿已保留。")
        }
        const state = surface.coordinator.stateForSurface(surface.id)
        if (state?.ownerSurfaceId !== surface.id || state.storageMaintenance ||
            (state.key.kind === "session" ? state.key.id !== side.id : state.key.id !== `${SIDE_PENDING_PREFIX}${pending.operationID}`)) {
          throw new Error("会话暂不可写入，请重试。草稿已保留。")
        }
      }
      checkOwnership()
      const client = this.client ?? await this.connectionService.getClientAsync(side.directory)
      const check = () => {
        checkOwnership()
        if (this.client !== client) throw new Error("连接已切换，草稿已保留。")
      }
      check()
      const model = side.model && { providerID: side.model.providerID, modelID: side.model.id }
      await this.opts.beforePrompt?.({ sessionID: side.id, directory: side.directory, agent: side.agent })
      await this.requirements.assertAgentRequirements(side.agent, side.directory)
      const editorContext = await this.gatherEditorContext(side.directory)
      this.connectionService.recordMessageSessionId(messageID, side.id)
      const response = await this.withRetry(
        (requestId) => {
          check()
          return client.session.promptAsync({
            sessionID: side.id, directory: side.directory, messageID, model, agent: side.agent,
            variant: side.model?.variant, editorContext, snapshotInitialization: this.opts.snapshotInitialization,
            parts: [{ type: "text", text, metadata: { chipmateRetryModelRateLimit: true } }],
          }, {
            headers: { "x-chipmate-trace-attempt": requestId, "x-chipmate-prompt-receipt": "1" },
            signal: AbortSignal.timeout(16_000),
          })
        },
        side.id, messageID, { directory: side.directory, durable: true },
      )
      if (!sameAccount()) return
      const receipt = receiptFrom(response) ?? (await client.session.promptSubmission({
        sessionID: side.id, directory: side.directory, messageID,
      })).data
      if (!receipt?.saved || receipt.state === "failed") throw new Error("未确认消息发送成功，原稿已保留。")
      if (sameAccount()) this.postMessage({ type: "sideChat.composerResult", ok: true })
    } catch (error) {
      if (sameAccount()) this.postMessage({ type: "sideChat.composerResult", error: getErrorMessage(error) })
    } finally {
      this.earlySideSending = false
    }
  }

  private pendingSideReady = this.prepareSideDeferred()
  private retrySidePreparation?: () => Promise<void>

  private prepareSideDeferred(): Promise<Session | undefined> {
    return new Promise((resolve) => { this.settleSidePreparation = resolve })
  }

  public setSidePreparationRetry(retry?: () => Promise<void>): void {
    this.retrySidePreparation = retry
  }

  public finishSidePreparation(side?: Session): void {
    this.settleSidePreparation?.(side)
  }

  /** Drafts closed while their backend session is being created or submitted. */
  private closedDrafts = new Set<string>()
  private creatingDrafts = new Set<string>()

  /** Abort controllers for active retry loops, keyed by session ID */
  private retryAbortControllers = new Map<string, Set<AbortController>>()

  /** Execute an SDK call with visible exponential backoff for retryable HTTP errors. */
  private async withRetry(
    fn: (requestId?: string) => Promise<{ error?: unknown; response?: Response }>,
    sid: string,
    messageID?: string,
    options?: { command?: boolean; durable?: boolean; directory?: string; timing?: SubmissionTiming },
  ): Promise<Response | undefined> {
    const abortController = new AbortController()
    const controllers = this.retryAbortControllers.get(sid) ?? new Set<AbortController>()
    controllers.add(abortController)
    this.retryAbortControllers.set(sid, controllers)
    const command = options?.command
    const unknown = () => ({ code: "command_result_unknown", message: "命令结果未确认，请查看原会话" })

    try {
      for (let attempt = 1; ; attempt++) {
        if (abortController.signal.aborted) {
          if (command) throw unknown()
          return
        }

        const timing = options?.timing
        timing?.ready()
        const traced = !command && messageID && timing
        if (!traced) conversationDiagnostic({ stage: "send-cli-start", sessionID: sid, messageID, attempt }, options?.directory)
        const request = traced
          ? timing.prompt({ sessionID: sid, messageID, directory: options?.directory, attempt, signal: abortController.signal }, fn)
          : fn()
        const result = await request.catch((error: unknown) => {
          if (!command && !options?.durable) throw error
          return { error, response: undefined }
        })
        if (!result.error && (!result.response || result.response.ok)) return result.response
        if (command && commandConflictCode(result.error)) throw result.error
        if (!command && !options?.durable && this.confirmations.has(messageID)) return

        const status = result.response?.status ?? 0
        // 没有明确的接收回执时先按原编号查后端状态。
        const ambiguous = !command && options?.durable && (status === 0 || status === 408 || status >= 500)
        if (ambiguous) {
          const client = this.client
          if (!client || !messageID || !options.directory) return undefined
          const receipt = await client.session.promptSubmission(
            { sessionID: sid, messageID, directory: options.directory },
            { signal: AbortSignal.any([abortController.signal, AbortSignal.timeout(4_000)]) },
          ).catch(() => undefined)
          const result = receipt?.data
          if (!result?.recoverable && !(result?.state === "missing" && result.saved === false)) return undefined
        }
        const uncertain = command && (status === 0 || status === 408 || status >= 500)
        if (abortController.signal.aborted) {
          if (command) throw unknown()
          return
        }

        if ((command && !messageID) || (!retryable(status) && !(messageID && uncertain)) || attempt >= MAX_RETRIES) {
          if (options?.durable && status >= 400 && status < 500 && status !== 408 && !retryable(status)) return result.response
          this.postMessage({ type: "sessionStatus", sessionID: sid, status: "idle" })
          if (command && uncertain) throw unknown()
          throw result.error ?? new Error("CLI 未确认消息提交")
        }

        const delay = backoff(attempt, result.response?.headers)
        conversationDiagnostic({
          stage: "send-cli-retry", sessionID: sid, messageID, attempt, elapsed: delay, result: status ? String(status) : "连接中断",
        }, options?.directory)
        console.log(
          `[ChipMate New] ChipMateProvider: Retry on ${status}, attempt ${attempt}/${MAX_RETRIES}, delay ${delay}ms`,
        )

        this.postMessage({
          type: "sessionStatus",
          sessionID: sid,
          status: "retry",
          attempt,
          message: `Error (${status}). Retrying...`,
          next: Date.now() + delay,
        })

        // Wait for delay or until aborted
        const waiting = performance.now()
        await new Promise<void>((resolve) => {
          const done = () => {
            clearTimeout(timer)
            abortController.signal.removeEventListener("abort", done)
            resolve()
          }
          const timer = setTimeout(done, delay)
          abortController.signal.addEventListener("abort", done, { once: true })
        })
        conversationDiagnostic({ stage: "send-cli-backoff", sessionID: sid, messageID, attempt, elapsed: performance.now() - waiting,
          result: abortController.signal.aborted ? "等待期间取消" : undefined }, options?.directory)
        if (!command && !options?.durable && this.confirmations.has(messageID)) return
      }
    } finally {
      controllers.delete(abortController)
      if (!controllers.size) this.retryAbortControllers.delete(sid)
    }
  }

  /** Cancel an active retry loop for a session */
  private cancelRetry(sid: string): void {
    const controllers = this.retryAbortControllers.get(sid)
    if (controllers) {
      for (const controller of controllers) controller.abort()
      this.postMessage({ type: "sessionStatus", sessionID: sid, status: "idle" })
    }
  }

  private maxCostSetting(): number {
    return this.setMaxCost(vscode.workspace.getConfiguration("chipmate.v2").get<number>("maxCost", 0))
  }

  private commitMessageLanguageSetting(): string {
    return vscode.workspace.getConfiguration("chipmate.v2").get<string>("languageCommitMessage", "sync")
  }

  private setMaxCost(value: unknown): number {
    maxCost = MaxCostNudge.normalizeLimit(typeof value === "number" ? value : Number(value)) ?? 0
    this.costs.setLimit(maxCost)
    return maxCost
  }

  private costLimit(): number | undefined {
    const limit = maxCost
    this.costs.setLimit(limit)
    return this.costs.limit
  }

  private requestCostAlert(sid: string, cost: number): void {
    const limit = this.costLimit()
    if (limit === undefined || !Number.isFinite(cost) || cost < limit) return

    this.costs.setSessionCost(sid, cost)
    const alert = this.costs.check(sid)
    if (!alert) return
    this.activeAlerts.set(sid, alert.limit)
    this.postMessage({
      type: "sessionCostAlert",
      sessionID: sid,
      limit: alert.limit,
      cost: MaxCostNudge.formatCost(alert.cost),
    })
  }

  private async handleCostAlertResponse(sid: string, limit: number, response: MaxCostChoice): Promise<void> {
    this.activeAlerts.delete(sid)
    this.costs.resolve(sid, response, limit)
    if (response !== "continue") await this.handleAbort(sid)
    this.postMessage({ type: "sessionCostAlertResolved", sessionID: sid, limit })
  }

  private resetMessageCosts(
    sid: string,
    messages: Array<{ id: string; sessionID: string; role?: string; cost?: number }>,
  ) {
    const total = this.costs.resetMessageCosts(sid, messages)
    this.requestCostAlert(sid, total)
  }

  private updateMessageCost(
    sid: string,
    id: string,
    role: string | undefined,
    cost: number | undefined,
  ): number | undefined {
    if (role !== "assistant" || !Number.isFinite(cost)) return undefined
    return this.costs.updateMessageCost(sid, id, role, cost)
  }

  private removeMessageCost(id: string): void {
    this.costs.removeMessageCost(id)
  }

  private async handleSendMessage(
    text: string,
    messageID?: string,
    sessionID?: string,
    draftID?: string,
    providerID?: string,
    modelID?: string,
    agent?: string,
    variant?: string,
    files?: MessageFile[],
    review?: ReviewMessageData,
    context?: string,
    contextDirectory?: string,
    sessionSurfaceDraftRevision?: number,
    selections?: TextSelection[],
    timing?: SubmissionTiming,
  ): Promise<void> {
    const measure = timing?.wait ?? unmeasured
    const sameAccount = this.currentAccount()
    const client = this.client
    const surface = this.opts.surface
    const coordinator = surface?.coordinator ?? this.connectionService.sessionSurfaces
    const recovery = messageID ? coordinator?.submissions : undefined
    const reject = (error: unknown) => {
      if (messageID && recovery) void recovery.failBeforeDispatch(messageID).catch(() => {
        console.warn("[ChipMate New] 未能恢复发送前保存的草稿")
      })
      this.postMessage({
        type: "sendMessageFailed", error: getErrorMessage(error), text, sessionID, draftID, messageID, files, review, selections,
      })
    }
    const model = modelSelection(providerID, modelID)
    if (!model) {
      reject("Select a model before sending")
      return
    }
    if (!client) {
      reject("Not connected to CLI backend")
      return
    }

    let resolved: { sid: string; dir: string } | undefined
    let dispatched = false
    try {
      const sandbox = this.sandboxTransitions.get(
        this.sandboxKey({ sessionID, draftID, agentManagerContext: context, contextDirectory }),
      )
      resolved = await measure("session-prepare", this.resolveSession(sessionID, draftID, context, contextDirectory))
      if (!sameAccount()) return
      if (!resolved) {
        this.postMessage({
          type: "sendMessageFailed",
          code: "submission-cancelled",
          error: "消息提交已取消",
          text,
          sessionID,
          draftID,
          messageID,
          files,
          review,
          selections,
        })
        return
      }
      if (sandbox) await measure("sandbox-wait", sandbox)
      if (!sameAccount()) return
      const sid = resolved.sid
      const dir = resolved.dir

      if (this.opts.beforePrompt) await measure("before-prompt", this.opts.beforePrompt({ sessionID: sid, directory: dir, agent }))

      const parts: Array<TextPartInput | FilePartInput> = []
      if (files) {
        for (const f of files) {
          parts.push({ type: "file", mime: f.mime, url: f.url, filename: f.filename, source: f.source })
        }
      }
      parts.push({
        type: "text",
        text,
        metadata: { ...messageContextMetadata(review, selections), chipmateRetryModelRateLimit: true },
      })

      await measure("requirements-wait", this.requirements.assertAgentRequirements(agent, dir))
      const editorContext = await measure("editor-context", this.gatherEditorContext(dir))
      if (draftID && this.closedDrafts.delete(draftID)) {
        for (const [k, v] of this.draftSessions) if (v.sid === sid) this.draftSessions.delete(k)
        this.postMessage({
          type: "sendMessageFailed",
          code: "submission-cancelled",
          error: "消息提交已取消",
          text,
          sessionID: sid,
          draftID,
          messageID,
          files,
          review,
          selections,
        })
        return
      }

      if (!sameAccount()) return
      if (messageID) {
        this.connectionService.recordMessageSessionId(messageID, sid)
      }

      const checkpoint = this.checkpoints.get(sid)
      if (checkpoint) await measure("checkpoint-wait", checkpoint)
      if (!sameAccount()) return
      if (messageID && recovery) {
        const key = { kind: "session" as const, id: sid }
        if (coordinator && !surface) {
          const original = selectedMessage(messageContextMetadata(review, selections), text)
          await coordinator.stageStandaloneSubmission(messageID, key, {
            boxId: "prompt:default", text: original.body, reviewComments: review?.comments ?? [],
            selections: original.selections, inputScrollTop: 0,
            references: (files ?? []).flatMap((file) => file.source?.text.value ? [file.source.text.value] : []),
            images: (files ?? []).flatMap((file) => file.mime.startsWith("image/") && file.url.startsWith("data:")
              ? [{ id: crypto.randomUUID(), filename: file.filename ?? "image", mime: file.mime, dataUrl: file.url }] : []),
            pastChats: (files ?? []).flatMap((file) => {
              const token = file.source?.text.value.replace(/^@/, "")
              return file.url.startsWith("session:") && token
                ? [{ id: file.url.slice("session:".length), title: token, token, updated: 0 }] : []
            }),
          })
        }
        await recovery.dispatch({
          messageID, key, revision: sessionSurfaceDraftRevision,
          target: { sessionID: sid, directory: dir },
        })
        await recovery.flushStop(messageID, client)
      }
      const request = () => this.withRetry(
        (requestId) => client.session.promptAsync({
          sessionID: sid, directory: dir, messageID, parts, model, agent, variant, editorContext,
          snapshotInitialization: this.opts.snapshotInitialization,
        }, {
          headers: {
            ...(requestId && { "x-chipmate-trace-attempt": requestId }),
            ...(recovery && { "x-chipmate-prompt-receipt": "1" }),
          },
          ...(recovery && { signal: AbortSignal.timeout(16_000) }),
        }),
        sid, messageID, { directory: dir, timing, durable: !!recovery },
      )
      if (!sameAccount()) return
      dispatched = true
      if (messageID && recovery) {
        const response = await request()
        const receipt = receiptFrom(response) ??
          (response && !response.ok ? { state: "failed" as const, saved: false } : undefined)
        await recovery.settle(messageID, receipt, client)
        if (!sameAccount()) return
        if (receipt?.saved && receipt.state === "failed") {
          this.postMessage({
            type: "sendMessageFailed", error: "消息已保存，但回复未完成，原稿已保留",
            text, sessionID: sid, draftID, messageID, files, review, selections,
          })
          return
        }
        if (receipt && !receipt.saved && (receipt.state === "failed" || receipt.state === "conflict")) {
          dispatched = false
          throw new Error(receipt.state === "conflict" ? "同一消息编号已关联其他内容" : "发送未完成，已保留原稿")
        }
        if (!receipt?.saved) {
          this.postMessage({ type: "sendMessagePending", sessionID: sid, messageID })
          return
        }
      } else await runWithMessageConfirmation(this.confirmations, messageID, "ChipMateProvider: Message request", request)
      if (!sameAccount()) return
      if (messageID) {
        this.postMessage({
          type: "sendMessageAccepted",
          messageID,
          sessionID: sid,
          draftID,
          revision: sessionSurfaceDraftRevision,
        })
      }
    } catch (error) {
      if (!sameAccount()) return
      if (messageID && recovery && dispatched) {
        await recovery.settle(messageID, undefined, client).catch(() =>
          console.warn("[ChipMate New] 待核对的消息仍保留在草稿存储中"))
        this.postMessage({ type: "sendMessagePending", sessionID: resolved?.sid ?? sessionID, messageID })
        return
      }
      if (messageID && recovery) await recovery.failBeforeDispatch(messageID).catch(() =>
        console.warn("[ChipMate New] 未能恢复发送前保存的草稿"))
      console.error("[ChipMate New] ChipMateProvider: Failed to send message:", error)
      this.postMessage({
        type: "sendMessageFailed",
        error: getErrorMessage(error) || "Failed to send message",
        text,
        sessionID: resolved?.sid ?? sessionID,
        draftID,
        messageID,
        files,
        review,
        selections,
      })
    }
  }

  private async handleSendCommand(
    command: string,
    args: string,
    messageID?: string,
    sessionID?: string,
    draftID?: string,
    providerID?: string,
    modelID?: string,
    agent?: string,
    variant?: string,
    files?: MessageFile[],
    context?: string,
    contextDirectory?: string,
    sessionSurfaceDraftRevision?: number,
    timing?: SubmissionTiming,
  ): Promise<void> {
    const measure = timing?.wait ?? unmeasured
    const sameAccount = this.currentAccount()
    const model = modelSelection(providerID, modelID)
    if (!model) {
      this.postMessage({
        type: "sendMessageFailed",
        error: "Select a model before sending",
        text: `/${command} ${args}`.trim(),
        sessionID,
        draftID,
        messageID,
        files,
      })
      return
    }
    if (!this.client) {
      this.postMessage({
        type: "sendMessageFailed",
        error: "Not connected to CLI backend",
        text: `/${command} ${args}`.trim(),
        sessionID,
        draftID,
        messageID,
        files,
      })
      return
    }

    let resolved: { sid: string; dir: string } | undefined
    try {
      const sandbox = this.sandboxTransitions.get(
        this.sandboxKey({ sessionID, draftID, agentManagerContext: context, contextDirectory }),
      )
      resolved = await measure("session-prepare", this.resolveSession(sessionID, draftID, context, contextDirectory))
      if (!sameAccount()) return
      if (!resolved) {
        this.postMessage({
          type: "sendMessageFailed",
          code: "submission-cancelled",
          error: "命令提交已取消",
          text: `/${command} ${args}`.trim(),
          sessionID,
          draftID,
          messageID,
          files,
        })
        return
      }
      if (sandbox) await measure("sandbox-wait", sandbox)
      if (!sameAccount()) return
      const sid = resolved.sid
      const dir = resolved.dir

      if (!sameAccount()) return
      if (messageID) {
        this.connectionService.recordMessageSessionId(messageID, sid)
      }

      const parts = files?.map((f) => ({
        type: "file" as const,
        mime: f.mime,
        url: f.url,
        filename: f.filename,
        source: f.source,
      }))

      await measure("requirements-wait", this.requirements.assertAgentRequirements(agent, dir))
      const checkpoint = this.checkpoints.get(sid)
      if (checkpoint) await measure("checkpoint-wait", checkpoint)
      if (!sameAccount()) return
      await this.withRetry(
          () =>
            this.client!.session.command({
              sessionID: sid,
              directory: dir,
              command,
              arguments: args,
              messageID,
              model: `${model.providerID}/${model.modelID}`,
              agent,
              variant,
              parts,
              snapshotInitialization: this.opts.snapshotInitialization,
            }),
          sid,
          messageID,
          { command: true, directory: dir, timing },
      )
      if (!sameAccount()) return
      await this.opts.surface?.coordinator.acceptDraft(
        this.opts.surface.id,
        { kind: "session", id: sid },
        sessionSurfaceDraftRevision,
      )
      if (!sameAccount()) return
      if (messageID) {
        this.postMessage({
          type: "sendMessageAccepted",
          messageID,
          sessionID: sid,
          draftID,
          revision: sessionSurfaceDraftRevision,
        })
      }
      if (messageID && completesWithoutStatus(command)) {
        this.postMessage({ type: "sessionCommandCompleted", messageID })
      }
    } catch (error) {
      if (!sameAccount()) return
      console.error("[ChipMate New] ChipMateProvider: Failed to send command:", error)
      this.postMessage({
        type: "sendMessageFailed",
        code: commandConflictCode(error),
        error: getErrorMessage(error) || "Failed to send command",
        text: `/${command} ${args}`.trim(),
        sessionID: resolved?.sid ?? sessionID,
        draftID,
        messageID,
        files,
      })
    }
  }

  public acknowledgeDraft(draftID: string, sessionID: string): void {
    for (const [k, v] of this.draftSessions) {
      if (v.sid === sessionID) {
        this.draftSessions.delete(k)
        break
      }
    }
    this.closedDrafts.delete(draftID)
  }

  public async abortSessions(ids: readonly string[]): Promise<void> {
    const sessions = [...new Set(ids)]
    const targets = new Set(sessions.filter((sid) => !sid.startsWith("pending:")))
    for (const draft of sessions.filter((sid) => sid.startsWith("pending:"))) {
      let sid: string | undefined
      for (const [k, v] of this.draftSessions) {
        if (k.startsWith(`${draft}\0`)) {
          sid = v.sid
          break
        }
      }
      if (!sid && !this.creatingDrafts.has(draft)) continue
      this.closedDrafts.add(draft)
      if (sid) targets.add(sid)
    }
    await Promise.all([...targets].map((sid) => this.stopSession(sid)))
  }

  private async handleStopSubmission(message: {
    messageID?: string; operationId: string; sessionID?: string; draftID?: string
  }) {
    const { messageID, operationId, sessionID, draftID } = message
    const key = sessionID ? { kind: "session" as const, id: sessionID }
      : draftID ? { kind: "draft" as const, id: draftID } : undefined
    if (!key || typeof operationId !== "string") return
    const submissions = (this.opts.surface?.coordinator ?? this.connectionService.sessionSurfaces)?.submissions
    conversationDiagnostic({ stage: "cancel-received", operationId, sessionID: key.id, messageID, result: "Webview" })
    if (!submissions || typeof messageID !== "string") {
      this.postMessage({ type: "sessionSurface.submissionResolved", key, messageID, result: "stop-unavailable" })
      conversationDiagnostic({ stage: "cancel-result", operationId, sessionID: key.id, messageID, result: "未能确认单条停止目标" })
      return
    }
    const target = sessionID ? { sessionID, directory: this.getWorkspaceDirectory(sessionID) } : undefined
    try {
      await submissions.stop({ messageID, key, operationId, target }, this.client)
    } catch (error) {
      conversationDiagnostic({ stage: "cancel-result", operationId, sessionID: key.id, messageID, result: "未能保存停止意图" })
      console.warn("[ChipMate New] 未能保存对话停止意图", (error as NodeJS.ErrnoException)?.code ?? "unknown")
    }
  }

  private stopSession(sid: string, trace?: { operationId?: string; messageID?: string }): Promise<boolean> {
    this.cancelRetry(sid)
    const client = this.client
    if (!client) return Promise.resolve(false)
    return this.aborts.stop(client, sid, this.getWorkspaceDirectory(sid), trace)
  }

  private async handleAbort(sessionID?: string, trace?: { operationId?: string; messageID?: string }) {
    const sid = sessionID || this.currentSession?.id
    if (!sid || !(await this.stopSession(sid, trace))) return
    this.sessionStatusMap.set(sid, "idle")
    this.streams.flush(sid)
    this.postMessage({ type: "sessionTurnClosed", sessionID: sid, reason: "interrupted" })
    this.postMessage({ type: "sessionStatus", sessionID: sid, status: "idle" })
    return true
  }

  private async handleRevertSession(sessionID: string, messageID: string, partID?: string): Promise<void> {
    if (!this.client) return
    const dir = this.getWorkspaceDirectory(sessionID)
    const { data, error } = await this.client.session.revert({ sessionID, messageID, partID, directory: dir })
    if (error) {
      console.error("[ChipMate New] ChipMateProvider: Failed to revert session:", error)
      this.postMessage({ type: "error", message: "Failed to revert session", sessionID })
      throw error
    }
    if (!data) throw new Error("Revert returned no session")
    this.refreshes.set(sessionID, (this.refreshes.get(sessionID) ?? 0) + 1)
    if (this.currentSession?.id === sessionID && this.matchesSessionSelection(sessionID)) this.setCurrentSession(data)
    this.postMessage({ type: "sessionUpdated", session: sessionToWebview(data) })
  }

  private async handleUnrevertSession(sessionID: string): Promise<void> {
    if (!this.client) return
    const dir = this.getWorkspaceDirectory(sessionID)
    const { data, error } = await this.client.session.unrevert({ sessionID, directory: dir })
    if (error) {
      console.error("[ChipMate New] ChipMateProvider: Failed to unrevert session:", error)
      this.postMessage({ type: "error", message: "Failed to redo session", sessionID })
      throw error
    }
    if (!data) throw new Error("Redo returned no session")
    this.refreshes.set(sessionID, (this.refreshes.get(sessionID) ?? 0) + 1)
    if (this.currentSession?.id === sessionID && this.matchesSessionSelection(sessionID)) this.setCurrentSession(data)
    this.postMessage({ type: "sessionUpdated", session: sessionToWebview(data) })
  }

  /**
   * Handle compact (context summarization) request from the webview.
   */
  private async handleCompact(sessionID?: string, providerID?: string, modelID?: string): Promise<void> {
    if (!this.client) {
      this.postMessage({
        type: "error",
        message: "Not connected to CLI backend",
      })
      return
    }

    const target = sessionID || this.currentSession?.id
    if (!target) {
      console.error("[ChipMate New] ChipMateProvider: No sessionID for compact")
      return
    }

    if (!providerID || !modelID) {
      console.error("[ChipMate New] ChipMateProvider: No model selected for compact")
      this.postMessage({
        type: "error",
        message: "No model selected. Connect a provider to compact this session.",
      })
      return
    }

    try {
      const workspaceDir = this.getWorkspaceDirectory(target)
      await this.client.session.summarize(
        { sessionID: target, directory: workspaceDir, providerID, modelID },
        { throwOnError: true },
      )
    } catch (error) {
      console.error("[ChipMate New] ChipMateProvider: Failed to compact session:", error)
      this.postMessage({
        type: "error",
        message: getErrorMessage(error) || "Failed to compact session",
      })
    }
  }

  // Permission + question handlers extracted to chipmate-provider/handlers/permission.ts and question.ts

  private get permissionCtx(): PermissionContext {
    return {
      client: this.client,
      currentSessionId: this.currentSession?.id,
      trackedSessionIds: this.trackedSessionIds,
      sessionDirectories: this.sessionDirectories,
      extraDirectories: this.opts.worktreeDirectories,
      postMessage: (msg) => this.postMessage(msg),
      getWorkspaceDirectory: (sid) => this.getWorkspaceDirectory(sid),
      recordPermissionDirectory: (id, dir) => this.connectionService.recordPermissionDirectory(id, dir),
      getPermissionDirectory: (id) => this.connectionService.getPermissionDirectory(id),
      clearPermissionDirectory: (id) => this.connectionService.clearPermissionDirectory(id),
      prunePermissionDirectories: (active, dirs) => this.connectionService.prunePermissionDirectories(active, dirs),
    }
  }

  private get questionCtx() {
    return {
      client: this.client,
      currentSessionId: this.currentSession?.id,
      trackedSessionIds: this.trackedSessionIds,
      sessionDirectories: this.sessionDirectories,
      extraDirectories: this.opts.worktreeDirectories,
      postMessage: (msg: unknown) => this.postMessage(msg),
      getWorkspaceDirectory: (sid?: string) => this.getWorkspaceDirectory(sid),
      recordQuestionDirectory: (id: string, dir: string) => this.connectionService.recordQuestionDirectory(id, dir),
      getQuestionDirectory: (id: string) => this.connectionService.getQuestionDirectory(id),
      clearQuestionDirectory: (id: string) => this.connectionService.clearQuestionDirectory(id),
      getQuestionRevision: () => this.connectionService.getQuestionRevision(),
      pruneQuestionDirectories: (active: Set<string>, dirs: Set<string>) =>
        this.connectionService.pruneQuestionDirectories(active, dirs),
    }
  }

  // Cloud session handlers extracted to chipmate-provider/handlers/cloud-session.ts

  private get cloudSessionCtx(): CloudSessionContext {
    const self = this
    const isCurrent = this.currentAccount()
    return {
      client: this.client,
      isCurrent,
      get currentSession() {
        return self.currentSession
      },
      set currentSession(session) {
        self.stopCurrentSessionProcesses(session?.id)
        self.setCurrentSession(session)
        if (session) self.contextSessionID = session.id
      },
      trackedSessionIds: this.trackedSessionIds,
      connectionService: this.connectionService,
      postMessage: (msg) => { if (isCurrent()) this.postMessage(msg) },
      getWorkspaceDirectory: (sid) => this.getWorkspaceDirectory(sid),
      gatherEditorContext: () => this.gatherEditorContext(),
      runWithMessageConfirmation: (id, label, run) => runWithMessageConfirmation(this.confirmations, id, label, run),
    }
  }

  // Auth handlers extracted to chipmate-provider/handlers/auth.ts

  private get authCtx(): AuthContext {
    return {
      client: this.client,
      postMessage: (msg) => this.postMessage(msg),
      getWorkspaceDirectory: () => this.getWorkspaceDirectory(),
      disposeGlobal: () => this.disposeGlobal(),
      fetchAndSendProviders: () => this.fetchAndSendProviders(),
      fetchAndSendAgents: () => this.fetchAndSendAgents(),
    }
  }

  private async disposeGlobal(): Promise<void> {
    if (!this.client) return

    await this.client.global
      .dispose()
      .catch((e: unknown) =>
        console.warn("[ChipMate New] ChipMateProvider: global.dispose() after org switch failed:", e),
      )

    // Org switch succeeded — refresh profile and providers independently (best-effort)
    try {
      const profileResult = await this.client!.chipmate.profile()
      // Broadcast to all webviews (sidebar, profile tab, agent manager, etc.)
      this.connectionService.notifyProfileChanged(profileResult.data ?? null)
    } catch (error) {
      console.error("[ChipMate New] ChipMateProvider: Failed to refresh profile after org switch:", error)
    }
    try {
      await this.fetchAndSendProviders()
    } catch (error) {
      console.error("[ChipMate New] ChipMateProvider: Failed to refresh providers after org switch:", error)
    }
  }

  /**
   * Handle a generic setting update from the webview.
   * The key uses dot notation relative to `chipmate.v2` (e.g. "browserAutomation.enabled").
   */
  private async handleUpdateSetting(key: string, value: unknown, requestId?: string): Promise<void> {
    try {
      if (key.startsWith("appearance.")) {
        throw new Error("外观设置必须通过完整外观保存通道更新。")
      }
      if (key === "maxCost") {
        const normalized = this.setMaxCost(value)
        await vscode.workspace
          .getConfiguration("chipmate.v2")
          .update("maxCost", normalized, vscode.ConfigurationTarget.Global)
        for (const sid of this.trackedSessionIds) {
          const oldLimit = this.activeAlerts.get(sid)
          if (oldLimit !== undefined) {
            this.activeAlerts.delete(sid)
            this.postMessage({ type: "sessionCostAlertResolved", sessionID: sid, limit: oldLimit })
          }
          this.costs.rearm(sid)
          this.requestCostAlert(sid, this.costs.sessionCost(sid))
        }
        if (requestId) this.postMessage({ type: "settingUpdated", key, value: normalized, requestId })
        return
      }
      if (key === UPDATE_AUTO_DOWNLOAD_KEY) {
        if (typeof value !== "boolean") throw new Error("Invalid update auto-download setting.")
        await vscode.workspace
          .getConfiguration("chipmate.v2.updateCheck")
          .update("autoDownload", value, vscode.ConfigurationTarget.Global)
        if (requestId) this.postMessage({ type: "settingUpdated", key, value, requestId })
        return
      }
      const { section, leaf } = buildSettingPath(key)
      if (section === "autocomplete" && !validAutocompleteSetting(leaf, value)) {
        throw new Error(`Invalid autocomplete setting: ${leaf}`)
      }
      if (section === "indexing" && !validIndexingSetting(leaf, value)) {
        throw new Error(`Invalid indexing setting: ${leaf}`)
      }
      if (section === "chat" && !validChatSetting(leaf, value)) {
        throw new Error(`Invalid chat setting: ${leaf}`)
      }
      if (section === "patentRadar" && !validPatentRadarSetting(leaf, value)) {
        throw new Error(`Invalid Patent Radar setting: ${leaf}`)
      }
      const config = vscode.workspace.getConfiguration(`chipmate.v2${section ? `.${section}` : ""}`)
      // Normalize a webview-side clear to `undefined` so VS Code removes the
      // key from settings.json rather than persisting a literal `null`. This
      // lets the runtime fall back to the resolved default.
      const raw = value === null ? undefined : value
      const next = normalizeSetting(key, leaf, raw)
      const target =
        section === "patentRadar" && leaf !== "serverBaseUrl" && vscode.workspace.workspaceFolders?.length
          ? vscode.ConfigurationTarget.Workspace
          : vscode.ConfigurationTarget.Global
      await config.update(leaf, next, target)
      if (isWorkStyleSetting(key)) this.sendWorkStyle()
      if (!requestId) return
      this.postMessage({ type: "settingUpdated", key, value: next, requestId })
      if (key !== CHIPMATE_SERVER_KEY) return
      await promptChipmateServerReload()
    } catch (err) {
      if (!requestId) throw err
      this.postMessage({
        type: "settingUpdateFailed",
        key,
        requestId,
        message: err instanceof Error ? err.message : String(err),
      })
    }
  }

  private async handleAutocompleteSelection(message: Record<string, unknown>): Promise<void> {
    const requestId = typeof message.requestId === "string" ? message.requestId : ""
    if (!requestId || !this.extensionContext) return
    const providerID = typeof message.providerID === "string" ? message.providerID : undefined
    const modelID = typeof message.modelID === "string" ? message.modelID : undefined
    const automatic = message.automatic === true
    try {
      const result = await updateAutocompleteSelection(this.extensionContext, { providerID, modelID, automatic })
      this.postMessage({
        type: "settingUpdated",
        key: "autocomplete.provider",
        value: result.providerID ?? null,
        requestId,
      })
      this.postMessage({
        type: "settingUpdated",
        key: "autocomplete.model",
        value: result.modelID ?? null,
        requestId,
      })
    } catch (err) {
      this.postMessage({
        type: "settingUpdateFailed",
        key: "autocomplete.selection",
        requestId,
        message: err instanceof Error ? err.message : String(err),
      })
    }
  }

  private async resetAutocompleteAfterProviderRemoval(providerID: string): Promise<void> {
    if (!this.extensionContext) return
    if (!(await resetAutocompleteSelectionAfterProviderRemoval(this.extensionContext, providerID))) {
      if (buildAutocompleteSettingsMessage(this.extensionContext).settings.provider === providerID)
        void vscode.window.showInformationMessage(
          "The selected autocomplete Provider is unavailable. The selection was kept so you can reconnect it or choose another model.",
        )
      return
    }
    this.postMessage(buildAutocompleteSettingsMessage(this.extensionContext))
    void vscode.window.showInformationMessage(
      "The removed autocomplete Provider was selected. ChipMate switched to Automatic and is looking for another compatible Qwen Provider.",
    )
  }

  private async sendChipmateServerSettings(): Promise<void> {
    const state = resolveChipmateServer()
    const autoDownload = updateAutoDownload(vscode.workspace.getConfiguration("chipmate.v2.updateCheck"))
    this.postMessage({ type: "chipmateServerSettingsLoaded", state, autoDownload })
  }

  /**
   * Reset all "chipmate.v2.*" extension settings to their defaults by reading
   * contributes.configuration from the extension's package.json at runtime.
   * Only resets settings under the "chipmate.v2." namespace to avoid touching
   * settings from the previous version of the extension which shares the same
   * extension ID and "chipmate.v2.*" namespace.
   */
  private async handleResetAllSettings(): Promise<void> {
    const confirmed = await vscode.window.showWarningMessage(
      "Reset all ChipMate extension settings to defaults?",
      { modal: true },
      "Reset",
    )
    if (confirmed !== "Reset") return

    const prefix = "chipmate.v2."
    const ext = vscode.extensions.getExtension("chipmate.chipmate")
    const properties = ext?.packageJSON?.contributes?.configuration?.properties as Record<string, unknown> | undefined
    if (!properties) return

    for (const key of Object.keys(properties)) {
      if (!key.startsWith(prefix)) continue
      const parts = key.split(".")
      const section = parts.slice(0, -1).join(".")
      const leaf = parts[parts.length - 1]!
      const config = vscode.workspace.getConfiguration(section)
      await config.update(leaf, undefined, vscode.ConfigurationTarget.Global)
    }

    // Clear globalState items that are not part of the configuration
    await this.extensionContext?.globalState.update("variantSelections", undefined)
    await this.extensionContext?.globalState.update("recentModels", undefined)
    await this.extensionContext?.globalState.update("chipmate.v2.dismissedNotificationIds", undefined)
    await this.extensionContext?.globalState.update("chipmate.v2.agentMigrationBannerDismissed", undefined)
    await this.extensionContext?.globalState.update("chipmate.v2.marketplace.dismissedSuggestions", undefined)

    // Re-send all settings to the webview so the UI reflects the reset
    this.postMessage(buildAutocompleteSettingsMessage(this.extensionContext))
    this.postMessage(buildAutocompleteSettingsMessage())
    this.postMessage(buildIndexingSettingsMessage())
    this.sendBrowserSettings()
    this.sendNotificationSettings()
    this.sendTimelineSetting()
    this.postMessage(buildThroughputSettingMessage())
    this.sendWorkStyle()
    await ModelState.reset(this.client, (msg) => this.postMessage(msg))

    // Re-send globalState items to the webview
    this.postMessage({ type: "variantsLoaded", variants: {} })
    this.postMessage({ type: "recentsLoaded", recents: [] })

    // Re-fetch notifications to reflect cleared dismissed IDs
    await this.fetchAndSendNotifications()

    vscode.window.showInformationMessage("ChipMate settings have been reset to defaults.")
  }

  /**
   * Read the current browser automation settings and push them to the webview.
   */
  private sendBrowserSettings(): void {
    const config = vscode.workspace.getConfiguration("chipmate.v2.browserAutomation")
    this.postMessage({
      type: "browserSettingsLoaded",
      settings: {
        enabled: config.get<boolean>("enabled", false),
        useSystemChrome: config.get<boolean>("useSystemChrome", true),
        headless: config.get<boolean>("headless", false),
      },
    })
  }

  /**
   * Read the current Claude Code compatibility setting and push it to the webview.
   */
  private sendClaudeCompatSetting(): void {
    const enabled = vscode.workspace.getConfiguration("chipmate.v2").get<boolean>("claudeCodeCompat", false)
    this.postMessage({
      type: "claudeCompatSettingLoaded",
      enabled: enabled ?? false,
    })
  }

  /** Re-fetch all server-side state after an auth change. */
  private async reloadAfterAuthChange(): Promise<void> {
    void MemoryDebug.append({
      event: "provider.reload.begin",
      data: { workspace: MemoryDebug.hash(this.getWorkspaceDirectory()) },
    })
    this.requirements.clear()
    await this.fetchAndSendConfig()
    await Promise.all([
      this.fetchAndSendProviders(),
      this.fetchAndSendAgents(),
      this.fetchAndSendSkills(),
      this.fetchAndSendCommands(),
      this.fetchAndSendIndexingStatus(),
      this.fetchAndSendNotifications(),
    ])
    void MemoryDebug.append({
      event: "provider.reload.end",
      data: { workspace: MemoryDebug.hash(this.getWorkspaceDirectory()) },
    })
  }

  /** Reload config, skills, agents, and commands from disk by rebooting the instance. */
  private async handleReload(): Promise<void> {
    if (!this.client) {
      console.warn("[ChipMate New] handleReload: no client connection")
      return
    }
    const dir = this.getWorkspaceDirectory(this.currentSession?.id)
    try {
      await this.client.instance.reload({ directory: dir }, { throwOnError: true })
    } catch (err) {
      // wrapClientError exposes the HTTP status via `cause`, not `response`.
      const cause = err instanceof Error ? err.cause : undefined
      const status =
        cause && typeof cause === "object" && "status" in cause ? (cause as { status?: number }).status : undefined
      if (status === 409) {
        vscode.window.showWarningMessage(
          "Cannot reload while a session is running. Wait for it to finish or abort it first.",
        )
        return
      }
      console.error("[ChipMate New] handleReload: reload endpoint failed:", err)
      const detail = err instanceof Error && err.message ? err.message : "See extension logs for details."
      vscode.window.showErrorMessage(`Reload failed. ${detail}`)
      return
    }
    this.clearCommandsCache()
    if (!sameDirectory(dir, this.getWorkspaceDirectory())) {
      await this.reloadAfterAuthChange()
    }
  }

  /** Public reload entry point for VS Code commands. */
  async reload(): Promise<void> {
    return this.handleReload()
  }

  private mapSyncEventToWebviewMessage(event: LegacySyncEvent) {
    switch (event.type) {
      case "message.updated": {
        const info = event.properties.info
        return {
          type: "messageCreated" as const,
          message: {
            ...info,
            createdAt: new Date(info.time.created).toISOString(),
          },
        }
      }
      case "message.removed":
        return {
          type: "messageRemoved" as const,
          sessionID: event.properties.sessionID,
          messageID: event.properties.messageID,
        }
      case "message.part.updated":
        return {
          type: "partUpdated" as const,
          sessionID: event.properties.sessionID,
          messageID: event.properties.part.messageID,
          part: event.properties.part,
        }
      case "message.part.removed":
        return {
          type: "partRemoved" as const,
          sessionID: event.properties.sessionID,
          messageID: event.properties.messageID,
          partID: event.properties.partID,
        }
      case "session.created":
        return {
          type: "sessionCreated" as const,
          session: this.sessionToWebview(event.properties.info),
        }
      case "session.updated":
        return {
          type: "sessionUpdated" as const,
          session: this.sessionToWebview(event.properties.info),
        }
      case "session.deleted":
        return {
          type: "sessionDeleted" as const,
          sessionID: event.properties.sessionID,
        }
    }
  }

  private resolveEventSessionId(event: ProviderEvent): string | undefined {
    switch (event.type) {
      case "session.created":
      case "session.updated":
      case "session.deleted":
        return event.properties.sessionID
      case "message.updated":
        this.connectionService.recordMessageSessionId(event.properties.info.id, event.properties.sessionID)
        return event.properties.sessionID
      case "message.removed":
      case "message.part.updated":
      case "message.part.removed":
        return event.properties.sessionID
      default:
        return this.connectionService.resolveEventSessionId(event)
    }
  }

  private postModelUsageChanged(event: ProviderEvent, sessionID: string | undefined): boolean {
    if (!sessionID || this.trackedSessionIds.has(sessionID)) return false
    if (event.type === "session.created") {
      const parent = event.properties.info.parentID
      if (!parent || !this.modelUsageSessionIds.has(parent)) return false
      this.modelUsageSessionIds.add(sessionID)
      this.postMessage({ type: "sessionModelUsageChanged", sessionID })
      return true
    }
    if (!this.modelUsageSessionIds.has(sessionID)) return false
    if (event.type === "message.part.updated") {
      const part = event.properties.part as {
        type?: string
        tool?: string
        metadata?: { sessionId?: string }
        state?: { metadata?: { sessionId?: string } }
      }
      const child = childID(part)
      if (child && !this.modelUsageSessionIds.has(child)) {
        this.modelUsageSessionIds.add(child)
        this.postMessage({ type: "sessionModelUsageChanged", sessionID: child })
        return true
      }
    }
    const changed =
      event.type === "message.removed" ||
      event.type === "message.part.removed" ||
      event.type === "session.deleted" ||
      (event.type === "message.part.updated" && event.properties.part.type === "step-finish")
    if (!changed) return false
    if (event.type === "session.deleted") this.modelUsageSessionIds.delete(sessionID)
    this.postMessage({ type: "sessionModelUsageChanged", sessionID })
    return true
  }

  private get conversationSurfaceId() {
    return this.opts.surface?.id ?? this.instanceId
  }

  private readonly recordStreamDiagnostic = (row: ConversationTrace, directory?: string) =>
    conversationDiagnostic({ ...row, surfaceId: this.conversationSurfaceId }, directory)

  private notifySideActivity(event: ProviderEvent): void {
    const side = this.currentSession
    const parent = sideChatMetadata(side?.metadata)?.parent
    if (side && parent && ("properties" in event)) {
      const properties = event.properties as { sessionID?: string; part?: { sessionID?: string; type?: string } }
      if ((properties.sessionID ?? properties.part?.sessionID) === parent &&
          (properties.part?.type === "tool" || /^(permission|question|session\.status)/.test(event.type)) && !this.activityTimer) {
        const generation = this.connectionGeneration
        this.activityTimer = setTimeout(() => {
          this.activityTimer = undefined
          if (this.currentSession?.id === side.id && generation === this.connectionGeneration)
            this.postMessage({ type: "sideChat.activity.changed", sessionID: side.id })
        }, 75)
      }
    }
  }

  private handleEvent(event: ProviderEvent, directory?: string): void {
    if (event.type === "session.turn.changes") {
      this.postMessage({
        type: "turnChangesUpdated",
        sessionID: event.properties.sessionID,
        messageID: event.properties.messageID,
      })
      return
    }

    if (event.type === "chipmate-sessions.remote-status-changed") {
      this.remoteService?.updateFromEvent({ enabled: event.properties.enabled, connected: event.properties.connected })
      return
    }

    if (event.type === "memory.status" || event.type === "memory.updated" || event.type === "memory.error") {
      const props = event.properties as { sessionID?: unknown; detail?: unknown; reason?: unknown }
      const eventSessionID = typeof props.sessionID === "string" ? props.sessionID : undefined
      const active = this.currentSession?.id
      const local =
        !directory || sameDirectory(directory, this.getProjectDirectory(active) ?? this.getWorkspaceDirectory(active))
      const trackedById = Boolean(eventSessionID && this.trackedSessionIds.has(eventSessionID))
      // Directory-scoped events (enable/disable/rebuild/configure/purge) carry no
      // sessionID, so also match any tracked session sharing the event directory —
      // e.g. a non-active Agent Manager tab on the same worktree.
      const trackedByDir = directory
        ? [...this.sessionDirectories.entries()]
            .filter(([sid, dir]) => this.trackedSessionIds.has(sid) && sameDirectory(directory, dir))
            .map(([sid]) => sid)
        : []
      const tracked = trackedById || trackedByDir.length > 0
      if (!local && !tracked) return
      if (trackedById && eventSessionID && directory) this.trackDirectory(eventSessionID, directory)
      const targets = new Set<string | undefined>()
      if (trackedById && eventSessionID) targets.add(eventSessionID)
      for (const sid of trackedByDir) targets.add(sid)
      if (local && active) targets.add(active)
      if (targets.size === 0 && local) targets.add(undefined)
      const detail =
        props.detail && typeof props.detail === "object"
          ? props.detail
          : event.type === "memory.error" && typeof props.reason === "string"
            ? { type: "error", message: props.reason, reason: props.reason }
            : undefined
      for (const sessionID of targets) {
        if (detail) {
          this.postMessage({
            type: "memoryEvent",
            sessionID,
            detail,
          })
        }
        void this.memory.fetch(sessionID)
      }
      return
    }

    // Drop session events from other projects before any tracking logic.
    // This must come first: the trackedSessionIds guard below would otherwise
    // let a foreign session through if it was accidentally tracked.
    if (!isLegacySyncEvent(event) && isEventFromForeignProject(event, this.projectID)) return
    if (
      this.projectID &&
      (event.type === "session.created" || event.type === "session.updated") &&
      event.properties.info.projectID !== undefined &&
      event.properties.info.projectID !== null &&
      event.properties.info.projectID !== this.projectID
    ) {
      return
    }

    if (event.type === "mcp.browser.open.failed") {
      McpOAuth.openMcpOAuthUrlOnce(event.properties.url)
      return
    }

    if (event.type === "message.updated") {
      const info = event.properties.info
      this.confirmations.confirm(info.id)
      if (info.role === "user") this.promptObservations.observe(info.sessionID, info.id)
    }

    // session.status events pass the onEventFiltered pre-filter for all providers (see line 842),
    // so this runs on every ChipMateProvider instance — including the Settings panel which has no
    // tracked sessions. Update sessionStatusMap and forward to webview before the
    // trackedSessionIds guard so the Settings panel's allStatusMap stays current for the
    // busy-session warning on Save.
    if (event.type === "session.queue.changed") {
      const mapped = mapSSEEventToWebviewMessage(event, event.properties.sessionID)
      if (mapped) this.postMessage(mapped)
      return
    }
    if (event.type === "session.status") {
      const sid = event.properties.sessionID
      this.sessionStatusRevision += 1
      this.sessionStatusRevisions.set(sid, this.sessionStatusRevision)
      const prev = this.sessionStatusMap.get(sid)
      if ((prev === undefined || prev === "idle") && event.properties.status.type !== "idle") {
        this.costs.rearm(sid)
      }
      this.sessionStatusMap.set(sid, event.properties.status.type)
      this.notifySessionExportWaiters()
      this.aborts.observe(sid, event.properties.status.type, directory)
      const msg = mapSSEEventToWebviewMessage(event, sid)
      if (msg) {
        this.streams.flush(sid)
        this.postMessage(msg)
      }
      return
    }

    // Extract sessionID from the event
    if (event.type === "session.created" && this.adoptPendingFollowup(event.properties.info)) {
      return
    }

    const sessionID = this.resolveEventSessionId(event)

    // Events without sessionID (server.connected, server.heartbeat, indexing.status) → always forward
    // Events with sessionID → only forward if this webview tracks that session
    // message.part.* events are always session-scoped; drop if session unknown.
    if (!sessionID && isSessionScopedPartEvent(event.type)) return
    if (this.postModelUsageChanged(event, sessionID)) return
    if (
      event.type !== "indexing.status" &&
      event.type !== "session.deleted" &&
      sessionID &&
      !this.trackedSessionIds.has(sessionID)
    )
      return

    if (
      event.type === "message.updated" || event.type === "message.removed" ||
      event.type === "message.part.updated" || event.type === "message.part.delta" ||
      event.type === "message.part.removed"
    ) {
      const active = this.contextSessionID ?? this.currentSession?.id
      const visibility = !this.isWebviewReady ? "unknown"
        : !this.historyVisible ? "hidden"
        : active === sessionID ? "visible"
        : this.opts.disableViewedRegistration ? "unknown" : "background"
      this.conversationStreams.observe(event, visibility, directory
        ? (row) => this.recordStreamDiagnostic(row, directory)
        : this.recordStreamDiagnostic)
    }

    if (event.type === "session.updated" && typeof event.properties.info.cost === "number") {
      const cost = this.costs.setSessionCost(event.properties.sessionID, event.properties.info.cost)
      this.requestCostAlert(event.properties.sessionID, cost)
    }

    if (event.type === "session.updated") {
      // Full bus snapshots duplicate sync patches with the same event ID but no sequence metadata.
      if (!isLegacySyncEvent(event)) return
      const sid = event.properties.sessionID
      const revision = this.revisions.get(sid)
      const versioned = event.seq > 0 || (revision?.seq ?? 0) > 0
      if (revision && (versioned ? event.seq <= revision.seq : event.id <= revision.id)) return
      this.revisions.set(sid, { id: event.id, seq: event.seq })
    }

    // Refresh provider and agent lists when the server signals a state disposal
    if (event.type === "global.disposed") {
      void this.reloadAfterAuthChange()
      return
    }

    if (event.type === "server.instance.disposed") {
      const props = event.properties as Record<string, unknown> | null
      const dir = typeof props?.directory === "string" ? props.directory : undefined
      if (dir) for (const sid of this.aborts.dispose(dir)) this.sessionStatusMap.set(sid, "idle")
      if (dir && !sameDirectory(dir, this.getWorkspaceDirectory())) return
      void this.reloadAfterAuthChange()
      return
    }

    // Config was updated without a full dispose (e.g. permission-only save).
    // Fetch and push the updated config + refresh agents and providers so the
    // Settings panel and mode/model pickers reflect the change.
    if (event.type === "global.config.updated") {
      const props = event.properties as Record<string, unknown> | null
      if (props?.deferred === true) {
        void MemoryDebug.append({
          event: "provider.config.reload.deferred",
          data: { workspace: MemoryDebug.hash(this.getWorkspaceDirectory()) },
        })
        return
      }
      this.requirements.clear()
      void Promise.all([this.fetchAndSendConfigUpdated(), this.fetchAndSendAgents(), this.fetchAndSendProviders()])
      return
    }

    // Forward relevant events to webview
    // Side effects that must happen before the webview message is sent
    if (event.type === "message.updated") {
      const info = event.properties.info
      const value = info.role === "assistant" ? info.cost : undefined
      const cost = this.updateMessageCost(event.properties.sessionID, info.id, info.role, value)
      if (cost !== undefined) this.requestCostAlert(event.properties.sessionID, cost)
    }
    if (event.type === "message.removed") {
      this.removeMessageCost(event.properties.messageID)
    }
    if (event.type === "session.created" && !this.currentSession) {
      this.setCurrentSession(event.properties.info)
      this.contextSessionID = event.properties.info.id
      this.trackedSessionIds.add(event.properties.info.id)
    }
    if (
      event.type === "session.updated" &&
      this.currentSession?.id === event.properties.sessionID &&
      this.matchesSessionSelection(event.properties.sessionID)
    ) {
      this.setCurrentSession(event.properties.info)
      this.contextSessionID = event.properties.sessionID
    }
    if (event.type === "session.deleted") {
      const dir = this.getIndexingDirectory()
      const sid = event.properties.sessionID
      this.trackedSessionIds.delete(sid)
      this.modelUsageSessionIds.delete(sid)
      this.sessionDirectories.delete(sid)
      this.connectionService.pruneSession(sid)
      this.costs.onSessionDeleted(sid)
      this.updateIndexingTarget(dir)
    }

    // Auto-adopt child sessions as soon as the task tool part reveals their ID.
    // This means the child's permission/question events are tracked immediately —
    // before the webview renderer has a chance to call syncSession — eliminating
    // the race where the child blocks on a prompt that the UI never sees.
    if (event.type === "message.part.updated") {
      const part = event.properties.part as {
        type?: string
        tool?: string
        metadata?: { sessionId?: string }
        state?: { metadata?: { sessionId?: string } }
        sessionID?: string
      }
      const childId = childID(part)
      if (childId && !this.trackedSessionIds.has(childId)) {
        conversationDiagnostic({ stage: "child-linked", sessionID: part.sessionID, targetSessionID: childId,
          messageID: (event.properties.part as { messageID?: string }).messageID }, directory)
        console.log("[ChipMate New] ChipMateProvider: 🔗 Auto-adopting child session from task tool", { childId })
        void this.handleSyncSession(childId, part.sessionID ?? sessionID)
      }
    }

    // Drop the per-session caches for deleted sessions so a late
    // handleLoadMessages response (or any other guarded read) can't resurrect
    // transcript state for a session the webview just cleaned up. The
    // prefilter lets session.deleted through without re-tracking, and the
    // handleEvent guard does the same — this is the matching prune.
    if (event.type === "session.deleted" && sessionID) {
      this.pruneDeletedSession(sessionID)
    }

    if (!isLegacySyncEvent(event)) {
      const props = event.properties
      handleNetworkEvent(
        event.type,
        {
          id: "id" in props && typeof props.id === "string" ? props.id : undefined,
          sessionID: "sessionID" in props && typeof props.sessionID === "string" ? props.sessionID : undefined,
          requestID: "requestID" in props && typeof props.requestID === "string" ? props.requestID : undefined,
        },
        this.client,
        (s) => this.getWorkspaceDirectory(s),
      )
    }

    if (event.type === "indexing.status") {
      const dir = this.getIndexingDirectory()
      if (!directory || !dir || !sameDirectory(directory, dir)) return
    }

    const msg = isLegacySyncEvent(event)
      ? this.mapSyncEventToWebviewMessage(event)
      : mapSSEEventToWebviewMessage(event, sessionID)
    if (!msg) return
    if (msg.type === "partUpdated") {
      this.streams.push({ ...msg, part: this.slimPart(msg.part) })
      return
    }
    const next = msg.type === "messageCreated" ? { ...msg, message: this.slimInfo(msg.message) } : msg
    if (next.type === "sandboxStatus") {
      if (!sameDirectory(next.directory, this.getWorkspaceDirectory(next.sessionID))) return
      this.postMessage({ ...next, revision: ++this.sandboxRevision })
      return
    }
    if (next.type === "indexingStatusLoaded") {
      if (!directory) return
      this.streams.flush(sessionID)
      this.acceptIndexingStatus(directory, next.status)
      return
    }
    this.streams.flush(sessionID)
    this.postMessage(next)
  }

  /** Wait until the webview has sent "webviewReady". Resolves immediately when already ready. */
  public waitForReady(): Promise<void> {
    return this.isWebviewReady && this.webview ? Promise.resolve() : new Promise((r) => this.readyResolvers.push(r))
  }

  public getSurfaceId(): string | undefined {
    return this.opts.surface?.id
  }

  public getSurfaceKind(): "sidebar" | "main-editor" | undefined {
    return this.opts.surface?.kind
  }

  public getPinnedSurfaceKey(): SessionSurfaceKey | undefined {
    const surface = this.opts.surface
    return surface?.coordinator.keyForSurface(surface.id) ?? surface?.pinnedKey
  }

  private postSessionSurfaceBootstrap(): void {
    const surface = this.opts.surface
    if (!surface) return
    const message: SessionSurfaceExtensionMessage = {
      type: "sessionSurface.bootstrap",
      surfaceId: surface.id,
      kind: surface.kind,
      pinnedKey: this.getPinnedSurfaceKey(),
    }
    this.postMessage(message)
    const key =
      this.getPinnedSurfaceKey() ??
      (this.currentSession ? { kind: "session" as const, id: this.currentSession.id } : undefined)
    if (key) surface.coordinator.bindSurface(surface.id, key)
  }
  /** Post a message to the webview. Public so toolbar button commands can send messages. */
  public postMessage(message: unknown): void {
    const event = message as { type?: string; dispatchId?: string; operationId?: string; messageID?: string; sessionID?: string; clientSeq?: number;
      draftKind?: ConversationTrace["draftKind"]; key?: { id: string }; state?: { key: { id: string } } } | undefined
    const type = event?.type
    const deliveryStage = type === "sessionSurface.binding" || type === "sessionSurface.bindingFailed"
      ? "binding-delivery"
      : type === "sessionSurface.draft.ack" || type === "sessionSurface.draft.rejected" ? "draft-delivery" : undefined
    const delivery = (result: string) => {
      if (type === "diagnostics.sendReceived") conversationDiagnostic({
        stage: "send-receipt-delivery", operationId: event?.operationId, requestId: event?.dispatchId,
        surfaceId: this.conversationSurfaceId, result,
      })
      if (deliveryStage && event?.operationId) conversationDiagnostic({
        stage: deliveryStage, operationId: event.operationId, sessionID: event.key?.id ?? event.state?.key.id,
        surfaceId: this.conversationSurfaceId, clientSeq: event.clientSeq, draftKind: event.draftKind, result,
      })
    }
    if (type === "sendMessageAccepted" || type === "sendMessageFailed") conversationDiagnostic({
      stage: type === "sendMessageAccepted" ? "send-accepted" : "send-failed", messageID: event?.messageID, sessionID: event?.sessionID,
    })
    if (!this.webview) {
      delivery("未投递：Webview 不存在")
      console.warn("[ChipMate New] ChipMateProvider: ⚠️ postMessage dropped (no webview)", { type: type ?? "<unknown>" })
      return
    }
    const payload = type?.startsWith("sessionSurface.") ?
      { ...event, accountScope: enterpriseLogin()?.snapshot().accountScope } : message
    void this.webview.postMessage(payload).then(
      (sent) => delivery(sent ? "已交给 Webview 通道" : "通道拒收"),
      (error) => {
        delivery("投递失败")
        console.error("[ChipMate New] ChipMateProvider: ❌ postMessage failed", error)
      },
    )
  }

  private flushPendingChipMateModel(): void {
    if (!this.webview || !this.isWebviewReady || !this.client || !this.pendingChipMateModel) return

    const pending = this.pendingChipMateModel
    this.pendingChipMateModel = null
    this.postMessage({ type: "selectChipMateModel", ...pending })
  }

  public async appendReviewComments(comments: unknown[], autoSend = false): Promise<void> {
    this.pendingReviewComments.push({ comments, autoSend })

    if (!this.webview) {
      await vscode.commands.executeCommand(`${ChipMateProvider.viewType}.focus`)
    }

    this.flushPendingReviewComments()
  }

  public async showMemory(sessionID?: string): Promise<void> {
    await this.memory.show(sessionID ?? this.currentSession?.id)
  }

  public async toggleMemory(sessionID?: string): Promise<void> {
    try {
      const operation = await this.memory.toggle(sessionID ?? this.currentSession?.id)
      if (operation) {
        void vscode.window.showInformationMessage(`Project memory ${operation === "enable" ? "enabled" : "disabled"}.`)
      }
    } catch (error) {
      console.error("[ChipMate New] ChipMateProvider: Failed to toggle memory:", error)
      void vscode.window.showErrorMessage(getErrorMessage(error) || "Failed to toggle memory")
    }
  }

  private flushPendingReviewComments(): void {
    if (!this.webview || !this.isWebviewReady || this.pendingReviewComments.length === 0) return

    const pending = this.pendingReviewComments
    this.pendingReviewComments = []

    for (const entry of pending) {
      this.postMessage({ type: "appendReviewComments", comments: entry.comments, autoSend: entry.autoSend })
    }
  }

  /**
   * Get the git remote URL for the current workspace using VS Code's built-in Git API.
   * Returns undefined if not in a git repo or no remotes are configured.
   */
  private async getGitRemoteUrl(): Promise<string | undefined> {
    try {
      const extension = vscode.extensions.getExtension("vscode.git")
      if (!extension) return undefined
      const api = extension.isActive ? extension.exports?.getAPI(1) : (await extension.activate())?.getAPI(1)
      if (!api) return undefined
      const repo = api.repositories?.[0]
      if (!repo) return undefined
      const remote = repo.state?.remotes?.find((r: { name: string }) => r.name === "origin")
      return remote?.fetchUrl ?? remote?.pushUrl
    } catch (error) {
      console.warn("[ChipMate New] ChipMateProvider: Failed to get git remote URL:", error)
      return undefined
    }
  }

  /**
   * Gather VS Code editor context to send alongside messages to the CLI backend.
   */
  /**
   * Return the set of relative paths for all open text-editor tabs within the
   * given directory, filtered through .chipmate-v2ignore.
   */
  private async getOpenTabPaths(dir: string): Promise<Set<string>> {
    const controller = await this.getIgnoreController(dir)
    const result = new Set<string>()
    for (const group of vscode.window.tabGroups.all) {
      for (const tab of group.tabs) {
        const uri =
          tab.input instanceof vscode.TabInputText || tab.input instanceof vscode.TabInputNotebook
            ? tab.input.uri
            : undefined
        if (uri?.scheme !== "file") continue

        const rel = path.relative(dir, uri.fsPath)
        if (!rel.startsWith("..") && !path.isAbsolute(rel) && controller.validateAccess(uri.fsPath)) {
          result.add(rel.replaceAll("\\", "/"))
        }
      }
    }
    return result
  }

  /**
   * Get or create a FileIgnoreController for the current workspace directory.
   * Reinitializes if the workspace directory has changed.
   */
  private async getIgnoreController(workspaceDir: string): Promise<FileIgnoreController> {
    if (this.ignoreController && this.ignoreControllerDir === workspaceDir) {
      return this.ignoreController
    }
    const controller = new FileIgnoreController(workspaceDir)
    await controller.initialize()
    this.ignoreController = controller
    this.ignoreControllerDir = workspaceDir
    return controller
  }

  private async gatherEditorContext(dir?: string): Promise<EditorContext> {
    const workspaceDir = dir ?? this.getWorkspaceDirectory()
    const controller = await this.getIgnoreController(workspaceDir)

    const toRelative = (fsPath: string): string | undefined => {
      if (!workspaceDir) {
        return undefined
      }
      const relative = path.relative(workspaceDir, fsPath)
      if (relative.startsWith("..") || path.isAbsolute(relative)) {
        return undefined
      }
      return relative
    }

    // Visible files (capped to avoid bloating context, filtered through .chipmate-v2ignore)
    const visibleFiles = [
      ...new Set(
        [
          ...vscode.window.visibleTextEditors.map((editor) => notebookUri(editor.document.uri)),
          ...vscode.window.visibleNotebookEditors.map((editor) => editor.notebook.uri),
        ]
          .filter((uri): uri is vscode.Uri => uri?.scheme === "file")
          .map((uri) => toRelative(uri.fsPath))
          .filter(
            (file): file is string => file !== undefined && controller.validateAccess(path.resolve(workspaceDir, file)),
          ),
      ),
    ].slice(0, 200)

    // Open tabs — text and notebook files only; exclude diffs and custom editors
    const openTabs = [...(await this.getOpenTabPaths(workspaceDir))].slice(0, 20)

    // Active file (also filtered through .chipmate-v2ignore)
    const activeEditor = vscode.window.activeTextEditor
    const activeUri = activeEditor
      ? notebookUri(activeEditor.document.uri)
      : vscode.window.activeNotebookEditor?.notebook.uri
    const activeRel = activeUri ? toRelative(activeUri.fsPath) : undefined
    const activeFile = activeRel && activeUri && controller.validateAccess(activeUri.fsPath) ? activeRel : undefined

    // Shell
    const shell = vscode.env.shell || undefined

    return {
      ...(visibleFiles.length > 0 ? { visibleFiles } : {}),
      ...(openTabs.length > 0 ? { openTabs } : {}),
      ...(activeFile ? { activeFile } : {}),
      ...(shell ? { shell } : {}),
    }
  }

  private getWorkspaceDirectory(sessionId?: string): string {
    return resolveWorkspaceDirectory({
      sessionID: sessionId,
      sessionDirectories: this.sessionDirectories,
      workspaceDirectory: this.getRootDirectory(),
    })
  }

  private getSessionDirectory(sessionId: string, session?: Session): string {
    return this.sessionDirectories.get(sessionId) ?? session?.directory ?? this.getRootDirectory()
  }

  private getContextDirectory(): string {
    return resolveContextDirectory({
      currentSessionID: this.currentSession?.id,
      contextSessionID: this.contextSessionID,
      sessionDirectories: this.sessionDirectories,
      workspaceDirectory: this.getRootDirectory(),
    })
  }

  private getRootDirectory(): string {
    const workspaceFolders = vscode.workspace.workspaceFolders
    if (workspaceFolders && workspaceFolders.length > 0) {
      return workspaceFolders[0]!.uri.fsPath
    }
    return this.extensionContext?.globalStorageUri.fsPath ?? process.cwd()
  }

  private trackDirectory(sessionId: string, dir: string) {
    if (this.indexing.authoritative.has(sessionId)) return
    const current = this.getIndexingDirectory()
    const known = this.currentSession?.id === sessionId ? this.currentSession.directory || dir : dir
    this.indexing.local.delete(sessionId)
    if (sameDirectory(known, this.getRootDirectory())) {
      this.sessionDirectories.delete(sessionId)
      this.updateIndexingTarget(current)
      return
    }
    this.sessionDirectories.set(sessionId, known)
    this.updateIndexingTarget(current)
  }

  private noteFollowup(answers: string[][], sessionID?: string) {
    const dir = this.getWorkspaceDirectory(sessionID)
    this.pendingFollowup = recordFollowup({ answers, dir, now: Date.now() }) ?? null
  }

  private matchesPendingFollowup(session: Session) {
    return matchFollowup({
      pending: this.pendingFollowup,
      dir: session.directory,
      now: Date.now(),
      parentID: session.parentID,
    })
  }

  private adoptPendingFollowup(session: Session) {
    const now = Date.now()
    const match = this.matchesPendingFollowup(session)
    if (!match) {
      if (
        this.pendingFollowup &&
        !matchFollowup({ pending: this.pendingFollowup, dir: this.pendingFollowup.dir, now })
      ) {
        this.pendingFollowup = null
      }
      return false
    }

    this.pendingFollowup = null
    this.trackDirectory(session.id, session.directory)
    for (const cb of this.followupListeners) cb(session, session.directory)
    this.registerSession(session, true)
    void this.handleLoadMessages(session.id)
    return true
  }

  private getProjectDirectory(sessionId?: string): string | undefined {
    return resolveProjectDirectory(this.projectDirectory, () => this.getWorkspaceDirectory(sessionId))
  }

  private getIndexingDirectory(): string | undefined {
    if (this.projectDirectory !== undefined) return this.projectDirectory ?? undefined
    const root = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath
    if (!root) return undefined
    const session = this.currentSession
    if (!session) return root
    return (
      this.sessionDirectories.get(session.id) ??
      (this.indexing.local.has(session.id) ? root : session.directory) ??
      root
    )
  }

  private _getHtmlForWebview(webview: vscode.Webview, nativeNavigation = false): string {
    const surface = this.opts.surface?.kind === "main-editor" ? this.opts.surface : undefined
    const key = surface && this.getPinnedSurfaceKey()
    return buildWebviewHtml(webview, {
      scriptUri: webview.asWebviewUri(vscode.Uri.joinPath(this.extensionUri, "dist",
        this.opts.initialPanel?.view === "settings" ? "settings.js" : "webview.js")),
      styleUri: webview.asWebviewUri(vscode.Uri.joinPath(this.extensionUri, "dist", "webview.css")),
      iconsBaseUri: webview.asWebviewUri(vscode.Uri.joinPath(this.extensionUri, "assets", "icons")),
      motionBaseUri: webview.asWebviewUri(vscode.Uri.joinPath(this.extensionUri, "assets", "loading-motion")),
      workerUri: webview.asWebviewUri(vscode.Uri.joinPath(this.extensionUri, "dist", "shiki-worker.js")),
      extensionVersion: this.extensionVersion,
      title: "ChipMate",
      extensionUri: this.extensionUri,
      initialPanel: this.opts.initialPanel,
      nativeNavigation,
      mainEditor: key && surface ? {
        ...surface.coordinator.panelState(key),
        enterpriseAccountScope: enterpriseLogin()?.snapshot().accountScope,
      } : undefined,
      earlySideChat: this.opts.pendingSideChat,
      audio: Boolean(vscode.env.remoteName),
      port: this.connectionService.getServerInfo()?.port,
      extraStyles: `.container { height: 100%; display: flex; flex-direction: column; border-right: 1px solid var(--border-weak-base); }`,
    })
  }

  // ── Worktree stats polling (sidebar diff badge) ──────────────────
  private startStatsPolling(): void {
    this.statsPoller?.stop()
    this.statsGitOps?.dispose()
    const git = new GitOps({ log: () => {} })
    this.statsGitOps = git
    this.statsPoller = new GitStatsPoller({
      getWorktrees: () => [],
      getWorkspaceRoot: () => getWorkspaceRoot(),
      localDiff: (dir, base) => localDiffSummary(git, dir, base),
      git,
      onStats: () => {},
      onLocalStats: (stats: LocalStats) => {
        const msg = {
          type: "worktreeStatsLoaded" as const,
          files: stats.files,
          additions: stats.additions,
          deletions: stats.deletions,
        }
        this.cachedStats = msg
        this.postMessage(msg)
      },
      log: () => {},
      hiddenIntervalMs: 60000,
    })
    this.statsPoller.setEnabled(true)
    this.statsPoller.setVisible(true)
  }

  /**
   * Dispose of the provider and clean up subscriptions.
   * Does NOT kill the server — that's the connection service's job.
   */
  dispose(): void {
    clearTimeout(this.activityTimer)
    this.colleagueMessaging?.dispose()
    this.promptObservations.clear()
    this.submissionSubscription?.dispose()
    this.historyBudget?.dispose()
    this.historyBudget = undefined
    this.historySearchAbort?.abort()
    for (const loads of this.historyLoads.values()) for (const request of loads) request.abort()
    this.historyLoads.clear()
    this.historyBodies.clear()
    clearChatSurface(this)
    if (this.extensionContext) introductionStore(this.extensionContext.globalState).release(this)
    this.enterpriseSubscription?.dispose()
    this.editorReferences.dispose()
    this.enterpriseTitle?.dispose()
    this.sessionExportDisposed = true
    this.notifySessionExportWaiters()
    this.indexing.dead = true
    this.indexing.revision += 1
    this.indexing.target += 1
    this.indexing.dir = undefined
    this.indexing.authoritative.clear()
    this.indexing.local.clear()
    this.cachedIndexingStatusMessage = null
    this.unsubscribeRemote?.()
    this.streams.focus(undefined)
    this.connectionService.unregisterVisible(this.instanceId)
    this.connectionService.unregisterAttached(this.instanceId)
    this.statsPoller?.stop()
    this.statsGitOps?.dispose()
    this.unsubscribeEvent?.()
    this.unsubscribeState?.()
    this.unsubscribeNotificationDismiss?.()
    this.unsubscribeLanguageChange?.()
    this.unsubscribeProfileChange?.()
    this.unsubscribeMigrationComplete?.()
    this.unsubscribeFavoritesChange?.()
    this.unsubscribeModelSelectorExpanded?.()
    this.unsubscribeClearPendingPrompts?.()
    this.unsubscribeDirectoryProvider?.()
    this.unsubscribeSandboxPreference?.()
    this.viewStateDisposable?.dispose()
    this.visibilityDisposable?.dispose()
    for (const capture of this.terminalCaptures.values()) capture.abort()
    this.terminalCaptures.clear()
    this.webviewMessageDisposable?.dispose()
    this.autocompleteConfigDisposable?.dispose()
    this.indexingConfigDisposable?.dispose()
    this.chatConfigDisposable?.dispose()
    this.throughputConfigDisposable?.dispose()
    this.telemetryStateDisposable?.dispose()
    this.autoApproveBridge?.dispose()
    this.visibleTaskStreams.clear()
    this.conversationStreams.clear(this.recordStreamDiagnostic, "界面已关闭")
    this.streams.dispose()
    this.isWebviewReady = false
    this.pendingWebviewReady = undefined
    // Release any waitForReady() awaiters so their callers don't hang after disposal.
    this.readyResolvers.splice(0).forEach((r) => r())
    this.promptRecoveryQueued = false
    clearNetworkWaits(this.trackedSessionIds)
    this.trackedSessionIds.clear()
    this.openSessionIds.clear()
    this.syncedChildSessions.clear()
    this.draftSessions.clear()
    this.sessionDirectories.clear()
    this.anacondaDesktop.dispose()
    this.aborts.clear()
    this.sessionStatusMap.clear()
    this.skillRemoval?.dispose()
    this.requirements.dispose()
    this.sessionSurfaceRegistration?.dispose()
    this.sessionForkSubscription?.dispose()
    this.ignoreController?.dispose()
    this.chatAutocomplete?.dispose()
    this.promptPredictions.dispose()
    disposeGitChangesTarget()
  }
}

function normalizeSetting(key: string, leaf: string, value: unknown): unknown {
  if (key === CHIPMATE_SERVER_KEY && typeof value === "string") return normalizeChipmateServerBaseUrl(value)
  if (key === PATENT_RADAR_SERVER_KEY && typeof value === "string") {
    return value.trim() ? normalizePatentServerBaseUrl(value) : ""
  }
  return value
}
