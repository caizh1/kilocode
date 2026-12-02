import type { ColleagueResponse } from "../../../../src/shared/colleague-messaging"
import type { IndexStorageResponse } from "../../../../src/shared/index-storage"
import type { SessionSearchItem, SessionSearchResultMessage } from "../../../../src/shared/session-mention"
export type { SessionSearchItem, SessionSearchResultMessage } from "../../../../src/shared/session-mention"
import type { TextSelection } from "../../../../src/shared/text-selections"
import type { PredictionResult } from "../../../../src/shared/prompt-prediction"
import type { ChipmateUpdateStateMessage } from "../../../../src/shared/update-check"
export type { ChipmateUpdateStateMessage } from "../../../../src/shared/update-check"
import type { DiagnosticResponse } from "../../../../src/shared/diagnostics"
import type { AppearanceMessage } from "../../../../src/shared/appearance"
import type { TurnChangesMessage } from "../../../../src/shared/turn-changes"
import type { CommandIntroductionResponse } from "../../../../src/shared/command-introduction"
import type { ProviderAuthAuthorization, ProviderAuthMethod } from "@chipmate/sdk/v2/client"
import type { DiffSourceCapabilities, DiffSourceDescriptor } from "../../../../src/diff/sources/types"
import type { PartBatch, PartRemove, PartUpdate } from "../../../../src/shared/stream-messages"
import type { ChipmateServerState, ChipmateServerTestResult } from "../../../../src/shared/chipmate-server"
import type { ChipmateUpdateResult } from "../../../../src/shared/update-check"
import type { SessionMode } from "../../context/worktree-mode"
import type {
  AnalyticsSeries,
  BatchPublicationResult,
  InstallationState,
  LocalSkillImportProgress,
  MarketCapabilities,
  MarketplaceItem,
  MarketplaceIdentityState,
  MarketplaceInstalledMetadata,
  MarketplaceRelevanceMetadata,
  MarketplaceServerState,
  MarketplaceUser,
  MarketStatus,
  PublicationRun,
  SkillDetail,
  SkillImportPreview,
  SkillImportResult,
} from "../marketplace"
import type { ConnectionState, ServerInfo, SessionStatus } from "./connection"
import type { FileAttachment, Part } from "./parts"
import type {
  CloudSessionInfo,
  Message,
  MessageLoadMode,
  SessionCloseReason,
  SessionInfo,
  SessionModelUsage,
  SessionUpdate,
} from "./sessions"
import type { PermissionRequest } from "./permissions"
import type { AnacondaDesktopExtensionMessage } from "../../../../src/shared/anaconda-desktop-messages"
import type { SessionSurfaceExtensionMessage } from "../../../../src/shared/session-surface"
import type {
  PatentCenterAction,
  PatentCenterSettings,
  PatentCenterTestResult,
} from "../../../../src/shared/patent-center"
import type { PatentRadarRun } from "../../../../src/patent-radar/types"
import type { QuestionRequest, SuggestionRequest, TodoItem } from "./questions"
import type { ModelSelection, Provider, ProviderAuthState } from "./providers"
import type { AgentInfo, AgentRequirementResult, SkillInfo, SlashCommandInfo } from "./agents"
import type { BrowserSettings, Config, FeatureFlags, IndexingStatus, ChipMateEmbeddingModelCatalog } from "./config"
import type { WorkStyle, WorkStyleState } from "../../../../src/shared/work-style-presets"
import type { ChipMateNotification, ProfileData } from "./profile"
import type {
  AgentManagerApplyWorktreeDiffConflict,
  AgentManagerApplyWorktreeDiffStatus,
  BranchInfo,
  ContinueInWorktreeStatus,
  ExternalWorktreeInfo,
  LocalGitStats,
  ManagedSessionState,
  PRStatus,
  ReviewComment,
  RunStatus,
  SectionState,
  TerminalFont,
  WorktreeErrorCode,
  WorktreeFileDiff,
  WorktreeGitStats,
  WorktreeState,
} from "./agent-manager"
import type {
  MigrationCompleteMessage,
  MigrationDataMessage,
  MigrationProgressMessage,
  MigrationSessionProgressMessage,
  MigrationStateMessage,
} from "./migration"
import type { MemoryEventMessage, MemoryLoadedMessage, MemoryOperationResultMessage } from "./memory"

// ============================================
// Messages FROM extension TO webview
// ============================================

export interface ReadyMessage {
  type: "ready"
  serverInfo?: ServerInfo
  extensionVersion?: string
  vscodeLanguage?: string
  languageOverride?: string
  fontSize?: number
  workspaceDirectory?: string
}

export interface FontSizeChangedMessage {
  type: "fontSizeChanged"
  fontSize: number
}

export interface GitStatusMessage {
  type: "gitStatus"
  repo: boolean
}

export interface WorkspaceDirectoryChangedMessage {
  type: "workspaceDirectoryChanged"
  directory: string
}

export interface LanguageChangedMessage {
  type: "languageChanged"
  locale: string
}

export interface ConnectionStateMessage {
  type: "connectionState"
  state: ConnectionState
  error?: string
  userMessage?: string
  userDetails?: string
}

export interface ErrorMessage {
  type: "error"
  message: string
  code?: string
  sessionID?: string
}

export interface SendMessageFailedMessage {
  type: "sendMessageFailed"
  error: string
  code?: string
  text: string
  sessionID?: string
  draftID?: string
  messageID?: string
  files?: FileAttachment[]
  review?: import("../../../../src/shared/review-comments").ReviewMessageData
  selections?: TextSelection[]
}

export interface SendMessageAcceptedMessage {
  type: "sendMessageAccepted"
  messageID: string
  sessionID?: string
  draftID?: string
  revision?: number
}

export interface SessionCommandCompletedMessage {
  type: "sessionCommandCompleted"
  messageID: string
}

// Wire shape lives in src/shared/stream-messages.ts; narrow `part` to the
// webview's concrete union.
export type PartUpdatedMessage = PartUpdate<Part>
export type PartsUpdatedMessage = PartBatch<Part>
export type PartRemovedMessage = PartRemove

export interface SessionStatusMessage {
  type: "sessionStatus"
  sessionID: string
  status: SessionStatus
  // Retry fields (present when status === "retry")
  attempt?: number
  message?: string
  next?: number
}

export interface SessionTurnClosedMessage {
  type: "sessionTurnClosed"
  sessionID: string
  reason: SessionCloseReason
  sourceMessageID?: string
}

export interface SessionQueueMessage {
  type: "sessionQueue"
  sessionID: string
  queued: string[]
  active?: string
  revision?: number
}

export interface SessionErrorMessage {
  type: "sessionError"
  sessionID?: string
  messageID?: string
  error?: { name: string; data?: Record<string, unknown> }
}

export interface PermissionRequestMessage {
  type: "permissionRequest"
  permission: PermissionRequest
}

export interface PermissionResolvedMessage {
  type: "permissionResolved"
  permissionID: string
}

export interface PermissionErrorMessage {
  type: "permissionError"
  permissionID: string
  stale?: boolean
}

export interface TodoUpdatedMessage {
  type: "todoUpdated"
  sessionID: string
  items: TodoItem[]
}

export interface SessionCreatedMessage {
  type: "sessionCreated"
  session: SessionInfo
  draftID?: string
  activate?: boolean
}

export interface SessionForkedMessage {
  type: "sessionForked"
  sessionID: string
  forkedFromID: string
}

export interface SessionForkStateMessage {
  type: "sessionForkState"
  sessionID: string
  afterMessageID?: string
  state: "pending" | "slow" | "complete" | "error"
  message?: string
}

export interface SessionUpdatedMessage {
  type: "sessionUpdated"
  session: SessionUpdate
}

export interface SessionDeletedMessage {
  type: "sessionDeleted"
  sessionID: string
}

export interface MessageRemovedMessage {
  type: "messageRemoved"
  sessionID: string
  messageID: string
}

export interface HistorySearchPageMessage {
  type: "historySearchPage"
  requestId: string
  messages?: Message[]
  cursor?: string
  error?: string
}

export interface HistoryBodyMessage {
  type: "historyBody"
  requestId: string
  text?: string
  total?: number
  offset?: number
  next?: number | null
  error?: string
}

export interface MessagesLoadedMessage {
  generation?: number
  type: "messagesLoaded"
  windowed?: boolean
  sessionID: string
  messages: Message[]
  mode?: Exclude<MessageLoadMode, "focus">
  cursor?: string
  hasMore?: boolean
  since?: number
  requestId?: string
}

export interface SessionModelUsageLoadedMessage {
  type: "sessionModelUsageLoaded"
  sessionID: string
  requestID: string
  data?: SessionModelUsage
}

export interface SessionModelUsageChangedMessage {
  type: "sessionModelUsageChanged"
  sessionID: string
}

export interface MessageCreatedMessage {
  type: "messageCreated"
  message: Message
}

export interface SessionsLoadedMessage {
  type: "sessionsLoaded"
  sessions: SessionInfo[]
  preserveSessionIds?: string[]
  requestId?: string
  revision?: number
  partial?: boolean
}

export interface CloudSessionsLoadedMessage {
  type: "cloudSessionsLoaded"
  sessions: CloudSessionInfo[]
  nextCursor: string | null
}

export interface GitRemoteUrlLoadedMessage {
  type: "gitRemoteUrlLoaded"
  gitUrl: string | null
}

export interface CloudSessionDataLoadedMessage {
  type: "cloudSessionDataLoaded"
  cloudSessionId: string
  title: string
  messages: Message[]
}

export interface CloudSessionImportedMessage {
  type: "cloudSessionImported"
  cloudSessionId: string
  session: SessionInfo
}

export interface CloudSessionImportFailedMessage {
  type: "cloudSessionImportFailed"
  cloudSessionId: string
  error: string
}

export interface OpenCloudSessionMessage {
  type: "openCloudSession"
  sessionId: string
}

export interface SelectChipMateModelMessage {
  type: "selectChipMateModel"
  modelID?: string
  agent?: string
}

export interface ActionMessage {
  type: "action"
  action: string
}

export interface SetChatBoxMessage {
  type: "setChatBoxMessage"
  selectionStart?: number
  selectionEnd?: number
  focused?: boolean
  selections?: TextSelection[]
  text: string
  /**
   * Exact relative paths of the file attachments carried by the restored
   * message, if known (e.g. when reverting to a message that had @mentions).
   * When present, PromptInput seeds these directly instead of re-deriving
   * candidate mentions from the text via regex, which cannot tell a complete
   * mention from a truncated prefix when the real path contains a space.
   */
  paths?: string[]
  /** Past chats referenced by the restored message, seeded the same way as paths. */
  sessions?: SessionSearchItem[]
}

export interface AppendChatBoxMessage {
  type: "appendChatBoxMessage"
  text: string
  workspaceFolder?: string
}

export interface AppendReviewCommentsMessage {
  type: "appendReviewComments"
  requestId?: string
  expires?: number
  sessionId?: string
  comments: ReviewComment[]
  autoSend?: boolean
}

export interface AppendReviewCommentsToTerminalMessage {
  type: "appendReviewCommentsToTerminal"
  comments: ReviewComment[]
  autoSend?: boolean
  targetTerminalId: string
}

export interface TriggerTaskMessage {
  type: "triggerTask"
  text: string
}

export interface ProfileDataMessage {
  type: "profileData"
  data: ProfileData | null
}

export interface DeviceAuthStartedMessage {
  type: "deviceAuthStarted"
  code?: string
  verificationUrl: string
  expiresIn: number
}

export interface DeviceAuthCompleteMessage {
  type: "deviceAuthComplete"
}

export interface DeviceAuthFailedMessage {
  type: "deviceAuthFailed"
  error: string
}

export interface DeviceAuthCancelledMessage {
  type: "deviceAuthCancelled"
}

export interface NavigateMessage {
  type: "navigate"
  view: "newTask" | "marketplace" | "history" | "profile" | "settings" | "subAgentViewer"
  tab?: string
}

export interface IndexingStatusLoadedMessage {
  type: "indexingStatusLoaded"
  status: IndexingStatus
}

export interface DocumentRagFoldersSelectedMessage {
  type: "documentRagFoldersSelected"
  scope: "global" | "project"
  paths: string[]
  approvals: Array<{ path: string; workspace?: string }>
}

export interface IndexingSettingsLoadedMessage {
  type: "indexingSettingsLoaded"
  settings: {
    showButtonWhenDisabled: boolean
  }
}

export interface ChatSettingsLoadedMessage {
  type: "chatSettingsLoaded"
  settings: {
    shiftTabCyclesVariant: boolean
    promptPredictionEnabled?: boolean
  }
}

export interface ChipMateEmbeddingModelsLoadedMessage {
  type: "chipmateEmbeddingModelsLoaded"
  catalog: ChipMateEmbeddingModelCatalog
}

export interface ImageModelsLoadedMessage {
  type: "imageModelsLoaded"
  models: Array<{ id: string; name: string; description?: string }>
}

export interface ProvidersLoadedMessage {
  type: "providersLoaded"
  providers: Record<string, Provider>
  connected: string[]
  defaults: Record<string, string>
  defaultSelection: ModelSelection | null
  authMethods: Record<string, ProviderAuthMethod[]>
  authStates: Record<string, ProviderAuthState>
}

export interface AgentsLoadedMessage {
  type: "agentsLoaded"
  agents: AgentInfo[]
  allAgents: AgentInfo[]
  defaultAgent: string
}

export interface SkillsLoadedMessage {
  type: "skillsLoaded"
  skills: SkillInfo[]
}

export interface SkillRemoveProgressMessage {
  type: "skillRemoveProgress"
  requestId: string
  phase: "validating" | "removing" | "refreshing" | "reconciling"
}

export interface SkillRemoveResultMessage {
  type: "skillRemoveResult"
  requestId: string
  skillId: string
  scope: "global" | "project"
  success: boolean
  error?: string
}

export interface AgentRequirementsLoadedMessage {
  type: "agentRequirementsLoaded"
  sessionID?: string
  result: AgentRequirementResult
}

export interface AgentRequirementsInvalidatedMessage {
  type: "agentRequirementsInvalidated"
}

export interface CommandsLoadedMessage {
  type: "commandsLoaded"
  commands: SlashCommandInfo[]
}

export interface AutocompleteSettingsLoadedMessage {
  type: "autocompleteSettingsLoaded"
  settings: {
    enableAutoTrigger: boolean
    enableSmartInlineTaskKeybinding: boolean
    enableChatAutocomplete: boolean
    /** `null` means "no explicit setting — use the resolved default." */
    provider: string | null
    /** `null` means "no explicit setting — use the resolved default." */
    model: string | null
    automatic?: boolean
    scope?: "global" | "workspace" | "workspace-folder" | "none"
  }
}

export interface ChatCompletionResultMessage {
  type: "chatCompletionResult"
  text: string
  requestId: string
}

export interface SpeechToTextResultMessage {
  type: "speechToTextResult"
  text: string
  requestId: string
}

export interface SpeechToTextStartedMessage {
  type: "speechToTextStarted"
  requestId: string
}

export interface SpeechToTextCancelledMessage {
  type: "speechToTextCancelled"
  requestId: string
}

export interface SpeechToTextErrorMessage {
  type: "speechToTextError"
  error: string
  code?: string
  requestId: string
}

export interface FileSearchItem {
  path: string
  type: "file" | "folder" | "opened-file"
}

export interface FileSearchResultMessage {
  type: "fileSearchResult"
  paths: string[]
  items?: FileSearchItem[]
  dir: string
  requestId: string
}

export interface FilePickerResultMessage {
  type: "filePickerResult"
  path: string
  requestId: string
}

export interface EditorReferenceResultMessage {
  type: "editorReferenceResult"
  requestId: string
  path?: string
  text?: string
  error?: string
}

export interface TerminalContextResultMessage {
  type: "terminalContextResult"
  requestId: string
  content: string
  truncated?: boolean
}

export interface TerminalContextErrorMessage {
  type: "terminalContextError"
  requestId: string
  error: string
}

export interface GitChangesContextResultMessage {
  type: "gitChangesContextResult"
  requestId: string
  content: string
  truncated?: boolean
}

export interface GitChangesContextErrorMessage {
  type: "gitChangesContextError"
  requestId: string
  error: string
}

export interface QuestionRequestMessage {
  type: "questionRequest"
  question: QuestionRequest
}

export interface QuestionResolvedMessage {
  type: "questionResolved"
  requestID: string
}

export interface QuestionErrorMessage {
  type: "questionError"
  requestID: string
}

export interface SessionCostAlertMessage {
  type: "sessionCostAlert"
  sessionID: string
  limit: number
  cost: string
}

export interface SessionCostAlertResolvedMessage {
  type: "sessionCostAlertResolved"
  sessionID: string
  limit: number
}

export interface SuggestionRequestMessage {
  type: "suggestionRequest"
  suggestion: SuggestionRequest
}

export interface SuggestionResolvedMessage {
  type: "suggestionResolved"
  requestID: string
}

export interface SuggestionErrorMessage {
  type: "suggestionError"
  requestID: string
}

export interface BrowserSettingsLoadedMessage {
  type: "browserSettingsLoaded"
  settings: BrowserSettings
}

export interface ClaudeCompatSettingLoadedMessage {
  type: "claudeCompatSettingLoaded"
  enabled: boolean
}

export interface ExtensionSettings {
  maxCost?: number
  [key: string]: unknown
}

export interface ConfigLoadedMessage {
  type: "configLoaded"
  config: Config
  globalConfig?: Config
  projectConfig?: Config
  settings?: ExtensionSettings
  features: FeatureFlags
}

export interface ConfigUpdatedMessage {
  type: "configUpdated"
  config: Config
  globalConfig?: Config
  projectConfig?: Config
  settings?: ExtensionSettings
  features: FeatureFlags
  requestId?: string
}

export interface ConfigUpdateFailedMessage {
  type: "configUpdateFailed"
  message: string
  details?: string
  requestId?: string
  reason?: "timeout" | "request-failed" | "protocol-mismatch"
  stage?: "drain-prompts" | "write-global" | "write-project" | "confirm"
}

export interface SettingUpdatedMessage {
  type: "settingUpdated"
  key: string
  value: unknown
  requestId: string
}

export interface SettingUpdateFailedMessage {
  type: "settingUpdateFailed"
  key: string
  message: string
  requestId: string
}

export interface ChipmateServerSettingsLoadedMessage {
  type: "chipmateServerSettingsLoaded"
  state: ChipmateServerState
  autoDownload: boolean
}

export interface ChipmateServerTestResultMessage {
  type: "chipmateServerTestResult"
  requestId: string
  result: ChipmateServerTestResult
}

export interface PatentCenterSettingsLoadedMessage {
  type: "patentCenterSettingsLoaded"
  settings: PatentCenterSettings
}

export interface PatentServerTestResultMessage {
  type: "patentServerTestResult"
  requestId: string
  result: PatentCenterTestResult
}

export interface PatentRadarActivityLoadedMessage {
  type: "patentRadarActivityLoaded"
  requestId: string
  run: PatentRadarRun | null
  error?: string
}

export interface PatentRadarActionCompletedMessage {
  type: "patentRadarActionCompleted"
  requestId: string
  action: PatentCenterAction
  run: PatentRadarRun | null
  cancelled: boolean
  error?: string
}

export interface PatentRadarCancelCompletedMessage {
  type: "patentRadarCancelCompleted"
  requestId: string
  run: PatentRadarRun | null
  error?: string
}

export interface GlobalConfigLoadedMessage {
  type: "globalConfigLoaded"
  config: Config
}

export interface NotificationSettingsLoadedMessage {
  type: "notificationSettingsLoaded"
  settings: {
    attentionEnabled: boolean
    attentionSound: string
  }
}

export interface TimelineSettingLoadedMessage {
  type: "timelineSettingLoaded"
  visible: boolean
}

export interface ThroughputSettingLoadedMessage {
  type: "throughputSettingLoaded"
  visible: boolean
}

export interface WorkStyleLoadedMessage {
  type: "workStyleLoaded"
  style: WorkStyleState
}

export interface WorkStyleAppliedMessage {
  type: "workStyleApplied"
  style: WorkStyle
}

export interface WorkStyleApplyFailedMessage {
  type: "workStyleApplyFailed"
  message: string
  rollbackFailed: boolean
}

export interface NotificationsLoadedMessage {
  type: "notificationsLoaded"
  notifications: ChipMateNotification[]
  dismissedIds: string[]
}

// Agent Manager worktree session metadata
export interface AgentManagerSessionMetaMessage {
  type: "agentManager.sessionMeta"
  sessionId: string
  mode: SessionMode
  branch?: string
  path?: string
  parentBranch?: string
}

// Agent Manager repo info (current branch of the main workspace)
export interface AgentManagerRepoInfoMessage {
  type: "agentManager.repoInfo"
  branch: string
  defaultBranch?: string
}

// Agent Manager worktree setup progress
export interface AgentManagerWorktreeSetupMessage {
  type: "agentManager.worktreeSetup"
  status: "creating" | "starting" | "ready" | "error"
  message: string
  sessionId?: string
  branch?: string
  worktreeId?: string
  errorCode?: WorktreeErrorCode
}

// Agent Manager session added to an existing worktree (no setup overlay needed)
export interface AgentManagerSessionAddedMessage {
  type: "agentManager.sessionAdded"
  sessionId: string
  worktreeId: string
}

// Agent Manager session forked from an existing session
export interface AgentManagerSessionForkedMessage {
  type: "agentManager.sessionForked"
  sessionId: string
  forkedFromId: string
  worktreeId?: string
}

export interface AgentManagerSessionClosedMessage {
  type: "agentManager.sessionClosed"
  sessionId: string
}

// Full state push from extension to webview
export interface AgentManagerStateMessage {
  type: "agentManager.state"
  worktrees: WorktreeState[]
  sessions: ManagedSessionState[]
  sections?: SectionState[]
  staleWorktreeIds?: string[]
  tabOrder?: Record<string, string[]>
  worktreeOrder?: string[]
  sessionsCollapsed?: boolean
  sidebarCollapsed?: boolean
  reviewDiffStyle?: "unified" | "split"
  reviewMarkdownRender?: boolean
  isGitRepo?: boolean
  defaultBaseBranch?: string
  runStatuses?: RunStatus[]
  runScriptConfigured?: boolean
  runScriptPath?: string
}

// ---------------------------------------------------------------------------
// Agent Manager terminal messages
// ---------------------------------------------------------------------------

export interface AgentManagerTerminalCreatedMessage {
  type: "agentManager.terminal.created"
  /** null for LOCAL, worktree id otherwise */
  worktreeId: string | null
  terminalId: string
  title: string
  wsUrl: string
  font: TerminalFont
}

export interface AgentManagerTerminalFontChangedMessage {
  type: "agentManager.terminal.fontChanged"
  font: TerminalFont
}

export interface AgentManagerTerminalClosedMessage {
  type: "agentManager.terminal.closed"
  terminalId: string
}

export interface AgentManagerTerminalErrorMessage {
  type: "agentManager.terminal.error"
  terminalId?: string
  message: string
}

export interface AgentManagerRunStatusMessage extends RunStatus {
  type: "agentManager.runStatus"
}

// Resolved keybindings for agent manager actions
export interface AgentManagerKeybindingsMessage {
  type: "agentManager.keybindings"
  bindings: Record<string, string>
}

export interface AutoApproveStateMessage {
  type: "autoApproveState"
  active: boolean
}

export interface SandboxStatusMessage {
  type: "sandboxStatus"
  sessionID: string
  enabled: boolean
  available: boolean
  reason?: string
  version: number
  directory: string
  revision: number
  requestID?: string
}

export interface SandboxDefaultStatusMessage {
  type: "sandboxDefaultStatus"
  desired: boolean
  enabled: boolean
  available: boolean
  reason?: string
  revision: number
  requestID?: string
}

export interface SandboxStatusErrorMessage {
  type: "sandboxStatusError"
  sessionID: string
  directory: string
  message: string
  revision: number
  requestID?: string
}

// Multi-version creation progress (extension → webview)
export interface AgentManagerMultiVersionProgressMessage {
  type: "agentManager.multiVersionProgress"
  status: "creating" | "done"
  total: number
  completed: number
  groupId?: string
}

// Stored variant selections loaded from extension globalState (extension → webview)
export interface VariantsLoadedMessage {
  type: "variantsLoaded"
  variants: Record<string, string>
}

export interface RecentsLoadedMessage {
  type: "recentsLoaded"
  recents: ModelSelection[]
}

// Persisted model-selector expand/collapse preference (extension → webview)
export interface ModelSelectorExpandedLoadedMessage {
  type: "modelSelectorExpandedLoaded"
  value: boolean
}

export interface FavoritesLoadedMessage {
  type: "favoritesLoaded"
  favorites: ModelSelection[]
}

// Per-mode model selections loaded from model.json (extension → webview)
export interface ModelSelectionsLoadedMessage {
  type: "modelSelectionsLoaded"
  selections: Record<string, ModelSelection>
}

export interface AgentManagerBranchesMessage {
  type: "agentManager.branches"
  branches: BranchInfo[]
  defaultBranch: string
}

export interface AgentManagerExternalWorktreesMessage {
  type: "agentManager.externalWorktrees"
  worktrees: ExternalWorktreeInfo[]
}

// Agent Manager Import tab: result feedback (extension → webview)
export interface AgentManagerImportResultMessage {
  type: "agentManager.importResult"
  success: boolean
  message: string
  errorCode?: WorktreeErrorCode
}

// Agent Manager: Diff data push (extension → webview)
export interface AgentManagerWorktreeDiffMessage {
  type: "agentManager.worktreeDiff"
  sessionId: string
  diffs: WorktreeFileDiff[]
}

export interface AgentManagerWorktreeDiffFileMessage {
  type: "agentManager.worktreeDiffFile"
  sessionId: string
  file: string
  diff: WorktreeFileDiff | null
}

// Agent Manager: Diff loading state (extension → webview)
export interface AgentManagerWorktreeDiffLoadingMessage {
  type: "agentManager.worktreeDiffLoading"
  sessionId: string
  loading: boolean
}

export interface AgentManagerApplyWorktreeDiffResultMessage {
  type: "agentManager.applyWorktreeDiffResult"
  worktreeId: string
  status: AgentManagerApplyWorktreeDiffStatus
  message: string
  conflicts?: AgentManagerApplyWorktreeDiffConflict[]
}

// Agent Manager: Revert single file result (extension → webview)
export interface AgentManagerRevertWorktreeFileResultMessage {
  type: "agentManager.revertWorktreeFileResult"
  sessionId: string
  file: string
  status: "success" | "error"
  message: string
}

// Agent Manager: Worktree git stats push (extension → webview)
export interface AgentManagerWorktreeStatsMessage {
  type: "agentManager.worktreeStats"
  stats: WorktreeGitStats[]
}

// Agent Manager: Local workspace git stats push (extension → webview)
export interface AgentManagerLocalStatsMessage {
  type: "agentManager.localStats"
  stats: LocalGitStats
}

// Agent Manager: PR status push (extension → webview)
export interface AgentManagerPRStatusMessage {
  type: "agentManager.prStatus"
  worktreeId: string
  pr: PRStatus | null
  error?: "gh_missing" | "gh_auth" | "fetch_failed"
}

// Sidebar: Live worktree diff stats (extension → webview)
export interface WorktreeStatsLoadedMessage {
  type: "worktreeStatsLoaded"
  files: number
  additions: number
  deletions: number
}

// Set the model for a session (extension → webview, used during multi-version creation)
export interface AgentManagerSetSessionModelMessage {
  type: "agentManager.setSessionModel"
  sessionId: string
  providerID: string
  modelID: string
}

// Request webview to send initial prompt to a newly created session (extension → webview)
export interface AgentManagerSendInitialMessage {
  type: "agentManager.sendInitialMessage"
  sessionId: string
  worktreeId: string
  text?: string
  providerID?: string
  modelID?: string
  agent?: string
  variant?: string
  files?: Array<{ mime: string; url: string }>
}

// Enhance prompt result (extension → webview)
export interface EnhancePromptResultMessage {
  type: "enhancePromptResult"
  text: string
  requestId: string
}

// Enhance prompt error (extension → webview)
export interface EnhancePromptErrorMessage {
  type: "enhancePromptError"
  error: string
  requestId: string
}

// Sub-agent viewer: open a child session in read-only mode (extension → webview)
export interface ViewSubAgentSessionMessage {
  type: "viewSubAgentSession"
  sessionID: string
}

export interface DiffViewerDiffsMessage {
  type: "diffViewer.diffs"
  diffs: WorktreeFileDiff[]
}

export interface DiffViewerLoadingMessage {
  type: "diffViewer.loading"
  loading: boolean
}

export interface DiffViewerRevertFileResultMessage {
  type: "diffViewer.revertFileResult"
  file: string
  status: "success" | "error"
  message: string
}

export interface DiffViewerDiffFileMessage {
  type: "diffViewer.diffFile"
  file: string
  diff: WorktreeFileDiff | null
}

export interface DiffViewerMarkdownRenderMessage {
  type: "diffViewer.markdownRender"
  render: boolean
}

export interface SetAvailableSourcesMessage {
  type: "setAvailableSources"
  descriptors: DiffSourceDescriptor[]
  currentId: string
}

export interface DiffViewerCapabilitiesMessage {
  type: "diffViewer.capabilities"
  capabilities: DiffSourceCapabilities
}

/**
 * Well-known notice kinds surfaced by a diff source. The webview maps these
 * to translated user-facing messages. `undefined` clears any active notice.
 */
export type DiffViewerNotice = "snapshots-disabled"

export interface DiffViewerNoticeMessage {
  type: "diffViewer.notice"
  notice: DiffViewerNotice | undefined
}

/**
 * Branch list and current base state for the workspace source's base picker.
 * Sent in response to `diffViewer.requestBranches`. `currentBase` is the
 * active base (override when set, otherwise `autoBase`); `isAuto` is true
 * when no override is active.
 */
export interface DiffViewerBranchesLoadedMessage {
  type: "diffViewer.branches"
  branches: BranchInfo[]
  defaultBranch: string
  autoBase: string | undefined
  currentBase: string | undefined
  isAuto: boolean
  currentBranch: string | undefined
}

export type PendingPromptsReconcileMessage =
  | { type: "pendingPromptsReconcileStart"; requestId: string; sessionIDs: string[] }
  | { type: "pendingPromptsReconciled"; requestId: string; permissionIDs?: string[]; questionIDs?: string[] }

export interface ClearPendingPromptsMessage {
  type: "clearPendingPrompts"
}

export interface ExtensionDataReadyMessage {
  type: "extensionDataReady"
}

export interface TelemetryStateMessage {
  type: "telemetryState"
  enabled: boolean
}

// ============================================
// Marketplace Messages
// ============================================

export interface MarketplaceDataMessage {
  type: "marketplaceData"
  marketplaceItems: MarketplaceItem[]
  marketplaceInstalledMetadata: MarketplaceInstalledMetadata
  marketplaceRelevance: MarketplaceRelevanceMetadata
  marketplaceUser?: MarketplaceUser
  marketplaceBaseUrl?: string
  marketplaceSkillsOnly?: boolean
  marketplaceMode?: "skills-only" | "full"
  marketplaceProtocol?: "aligned-v1" | "legacy"
  marketplaceCapabilities?: MarketCapabilities
  marketplaceInstallations?: InstallationState[]
  marketplacePublications?: PublicationRun[]
  marketplaceStatus?: MarketStatus
  marketplaceAnalytics?: AnalyticsSeries[]
  marketplaceServerState?: MarketplaceServerState
  marketplaceIdentityState?: MarketplaceIdentityState
  errors?: string[]
  showAgentMigrationBanner?: boolean
}

export interface MarketplaceRuntimeStateMessage {
  type: "marketplaceRuntimeState"
  marketplaceServerState?: MarketplaceServerState
  marketplaceIdentityState?: MarketplaceIdentityState
}

export interface MarketplaceSyncMessage {
  type: "marketplaceSync"
  marketplaceInstallations?: InstallationState[]
  marketplacePublications?: PublicationRun[]
  marketplaceAnalytics?: AnalyticsSeries[]
}

export interface MarketplaceCatalogMessage {
  type: "marketplaceCatalog"
  marketplaceItems: MarketplaceItem[]
  marketplaceInstalledMetadata: MarketplaceInstalledMetadata
  errors?: string[]
}

export interface MarketplacePublicationResultMessage {
  type: "marketplacePublicationResult"
  run: PublicationRun
}

export interface MarketplaceBatchPublicationResultMessage {
  type: "marketplaceBatchPublicationResult"
  result: BatchPublicationResult
}

export interface MarketplaceSkillDetailMessage {
  type: "marketplaceSkillDetail"
  id: string
  detail?: SkillDetail
  error?: string
}

export interface LocalSkillImportPreviewMessage {
  type: "localSkillImportPreview"
  preview: SkillImportPreview
}

export interface LocalSkillImportResultMessage {
  type: "localSkillImportResult"
  result: SkillImportResult
}

export interface LocalSkillImportProgressMessage {
  type: "localSkillImportProgress"
  progress: LocalSkillImportProgress
}

export interface LocalSkillImportErrorMessage {
  type: "localSkillImportError"
  error: string
}

export interface MarketplaceInstallResultMessage {
  type: "marketplaceInstallResult"
  success: boolean
  slug: string
  errorCode?: "skill-identity-mismatch"
  error?: string
  filePath?: string
  line?: number
}

export interface OpenInstallModalMessage {
  type: "openInstallModal"
  mpItem: MarketplaceItem
}

export interface MarketplaceRemoveResultMessage {
  type: "marketplaceRemoveResult"
  success: boolean
  slug: string
  error?: string
}

export interface ProviderOAuthReadyMessage {
  type: "providerOAuthReady"
  requestId: string
  providerID: string
  authorization: ProviderAuthAuthorization
}

export interface ProviderConnectedMessage {
  type: "providerConnected"
  requestId: string
  providerID: string
}

export interface ProviderDisconnectedMessage {
  type: "providerDisconnected"
  requestId: string
  providerID: string
}

export interface ProviderActionErrorMessage {
  type: "providerActionError"
  requestId: string
  providerID: string
  action: "authorize" | "connect" | "disconnect"
  message: string
}

export interface CustomProviderModelsFetchedMessage {
  type: "customProviderModelsFetched"
  requestId: string
  models?: Array<{ id: string; name: string }>
  error?: string
  /** True when error was HTTP 401/403 — hints the user to check their API key */
  auth?: boolean
}

export interface McpStatusEntry {
  status: "connected" | "disabled" | "failed" | "needs_auth" | "needs_client_registration"
  error?: string
}

export interface McpStatusLoadedMessage {
  type: "mcpStatusLoaded"
  status: Record<string, McpStatusEntry>
}

// Continue in Worktree: progress updates (extension → webview)
export interface ContinueInWorktreeProgressMessage {
  type: "continueInWorktreeProgress"
  status: ContinueInWorktreeStatus
  detail?: string
  error?: string
}

export interface RemoteStatusMessage {
  type: "remoteStatus"
  enabled: boolean
  connected: boolean
}

export interface ValidateFilesResultMessage {
  type: "validateFilesResult"
  id: string
  existing: string[]
}

export interface PlantUmlRenderedMessage {
  type: "plantUmlRendered"
  requestId: string
  ok: boolean
  dataUrl?: string
  width?: number
  height?: number
  issues?: string[]
}

export type ExtensionMessage =
  | { type: "sideChat.activity.changed"; sessionID: string }
  | { type: "sideChat.activity.result"; sessionID: string; request: string; data?: import("@chipmate/sdk/v2/client").SessionSideActivityResponse; error?: string }
  | { type: "captureResult"; id: string; image?: string }
  | { type: "captureShortcut" }
  | ColleagueResponse
  | { type: "colleagueOpen" }
  | IndexStorageResponse
  | { type: "sendMessagePending"; sessionID?: string; messageID: string }
  | { type: "sessionReadFailed"; requestId: string; sessionID?: string }
  | { type: "historyBudget"; bytes: number; visible: boolean }
  | PredictionResult
  | { type: "enterpriseAccountOpen" | "enterpriseAccountRequest" }
  | {
      type: "enterpriseAuthState"
      requestId?: string
      state: {
        authenticated: boolean
        authenticating?: boolean
        name?: string
        error?: string
        expired?: boolean
        phase?: import("../../../../src/shared/enterprise-auth").EnterpriseLoginPhase
        accountScope?: string
        requestId?: string
        reauthenticate?: boolean
        device?: import("../../../../src/shared/enterprise-auth").EnterpriseDeviceAuthorization
        statistics?: { pending: number; lost: number; lastSuccess?: number; error?: string }
      }
    }
  | { type: "sideChat.composerReady"; sessionID?: string }
  | { type: "sideChat.composerResult"; ok?: boolean; error?: string }
  | { type: "sideChat.preparing"; parent?: string; error?: string }
  | { type: "sideChat.failed"; sessionID: string; message: string }
  | { type: "sideChat.opened"; sessionID: string; commandText?: string }
  | { type: "sideChat.openSelection" | "sideChat.addSelection"; requestID: string }
  | DiagnosticResponse
  | AppearanceMessage
  | TurnChangesMessage
  | CommandIntroductionResponse
  | SessionSurfaceExtensionMessage
  | ReadyMessage
  | FontSizeChangedMessage
  | GitStatusMessage
  | ConnectionStateMessage
  | ErrorMessage
  | SendMessageAcceptedMessage
  | SendMessageFailedMessage
  | SessionCommandCompletedMessage
  | PartUpdatedMessage
  | PartsUpdatedMessage
  | PartRemovedMessage
  | SessionStatusMessage
  | SessionQueueMessage
  | SessionTurnClosedMessage
  | SessionErrorMessage
  | PermissionRequestMessage
  | PermissionResolvedMessage
  | PermissionErrorMessage
  | TodoUpdatedMessage
  | SessionCreatedMessage
  | SessionForkedMessage
  | SessionForkStateMessage
  | SessionUpdatedMessage
  | SessionDeletedMessage
  | MessageRemovedMessage
  | HistorySearchPageMessage
  | { type: "inputDirectory"; sessionID: string; requestId: string; items?: { messageID: string; timestamp: number; preview: string }[]; cursor?: string; error?: string }
  | HistoryBodyMessage
  | MessagesLoadedMessage
  | SessionModelUsageLoadedMessage
  | SessionModelUsageChangedMessage
  | MessageCreatedMessage
  | SessionsLoadedMessage
  | CloudSessionsLoadedMessage
  | GitRemoteUrlLoadedMessage
  | ActionMessage
  | ProfileDataMessage
  | DeviceAuthStartedMessage
  | DeviceAuthCompleteMessage
  | DeviceAuthFailedMessage
  | DeviceAuthCancelledMessage
  | NavigateMessage
  | IndexingStatusLoadedMessage
  | DocumentRagFoldersSelectedMessage
  | IndexingSettingsLoadedMessage
  | ChatSettingsLoadedMessage
  | ChipMateEmbeddingModelsLoadedMessage
  | ImageModelsLoadedMessage
  | ProvidersLoadedMessage
  | AgentsLoadedMessage
  | SkillsLoadedMessage
  | SkillRemoveProgressMessage
  | SkillRemoveResultMessage
  | AgentRequirementsLoadedMessage
  | AgentRequirementsInvalidatedMessage
  | CommandsLoadedMessage
  | AutocompleteSettingsLoadedMessage
  | ChatCompletionResultMessage
  | SpeechToTextStartedMessage
  | SpeechToTextCancelledMessage
  | SpeechToTextResultMessage
  | SpeechToTextErrorMessage
  | FileSearchResultMessage
  | SessionSearchResultMessage
  | FilePickerResultMessage
  | EditorReferenceResultMessage
  | TerminalContextResultMessage
  | TerminalContextErrorMessage
  | GitChangesContextResultMessage
  | GitChangesContextErrorMessage
  | QuestionRequestMessage
  | QuestionResolvedMessage
  | QuestionErrorMessage
  | SessionCostAlertMessage
  | SessionCostAlertResolvedMessage
  | SuggestionRequestMessage
  | SuggestionResolvedMessage
  | SuggestionErrorMessage
  | BrowserSettingsLoadedMessage
  | ClaudeCompatSettingLoadedMessage
  | ConfigLoadedMessage
  | ConfigUpdatedMessage
  | ConfigUpdateFailedMessage
  | SettingUpdatedMessage
  | SettingUpdateFailedMessage
  | ChipmateServerSettingsLoadedMessage
  | ChipmateServerTestResultMessage
  | PatentCenterSettingsLoadedMessage
  | PatentServerTestResultMessage
  | PatentRadarActivityLoadedMessage
  | PatentRadarActionCompletedMessage
  | PatentRadarCancelCompletedMessage
  | ChipmateUpdateStateMessage
  | GlobalConfigLoadedMessage
  | NotificationSettingsLoadedMessage
  | TimelineSettingLoadedMessage
  | ThroughputSettingLoadedMessage
  | WorkStyleLoadedMessage
  | WorkStyleAppliedMessage
  | WorkStyleApplyFailedMessage
  | NotificationsLoadedMessage
  | AgentManagerSessionMetaMessage
  | AgentManagerRepoInfoMessage
  | AgentManagerWorktreeSetupMessage
  | AgentManagerSessionAddedMessage
  | AgentManagerSessionForkedMessage
  | AgentManagerSessionClosedMessage
  | AgentManagerStateMessage
  | AgentManagerRunStatusMessage
  | AgentManagerKeybindingsMessage
  | AutoApproveStateMessage
  | SandboxStatusMessage
  | SandboxDefaultStatusMessage
  | SandboxStatusErrorMessage
  | AgentManagerMultiVersionProgressMessage
  | AgentManagerSetSessionModelMessage
  | AgentManagerSendInitialMessage
  | SetChatBoxMessage
  | AppendChatBoxMessage
  | AppendReviewCommentsMessage
  | AppendReviewCommentsToTerminalMessage
  | TriggerTaskMessage
  | VariantsLoadedMessage
  | CloudSessionDataLoadedMessage
  | CloudSessionImportedMessage
  | CloudSessionImportFailedMessage
  | OpenCloudSessionMessage
  | SelectChipMateModelMessage
  | AgentManagerBranchesMessage
  | AgentManagerExternalWorktreesMessage
  | AgentManagerImportResultMessage
  | WorkspaceDirectoryChangedMessage
  | AgentManagerWorktreeDiffMessage
  | AgentManagerWorktreeDiffFileMessage
  | AgentManagerWorktreeDiffLoadingMessage
  | AgentManagerApplyWorktreeDiffResultMessage
  | AgentManagerRevertWorktreeFileResultMessage
  | AgentManagerWorktreeStatsMessage
  | AgentManagerLocalStatsMessage
  | AgentManagerPRStatusMessage
  | AgentManagerTerminalCreatedMessage
  | AgentManagerTerminalFontChangedMessage
  | AgentManagerTerminalClosedMessage
  | AgentManagerTerminalErrorMessage
  // legacy-migration start
  | MigrationStateMessage
  | MigrationDataMessage
  | MigrationProgressMessage
  | MigrationSessionProgressMessage
  | MigrationCompleteMessage
  // legacy-migration end
  | EnhancePromptResultMessage
  | EnhancePromptErrorMessage
  | ViewSubAgentSessionMessage
  | DiffViewerDiffsMessage
  | DiffViewerLoadingMessage
  | DiffViewerRevertFileResultMessage
  | DiffViewerDiffFileMessage
  | DiffViewerMarkdownRenderMessage
  | SetAvailableSourcesMessage
  | DiffViewerCapabilitiesMessage
  | { type: "diffViewer.commentsRejected"; comments: ReviewComment[] }
  | DiffViewerNoticeMessage
  | DiffViewerBranchesLoadedMessage
  | MarketplaceDataMessage
  | MarketplaceRuntimeStateMessage
  | MarketplaceSyncMessage
  | MarketplaceCatalogMessage
  | MarketplaceInstallResultMessage
  | MarketplacePublicationResultMessage
  | MarketplaceBatchPublicationResultMessage
  | MarketplaceSkillDetailMessage
  | MarketplaceRemoveResultMessage
  | LocalSkillImportPreviewMessage
  | LocalSkillImportProgressMessage
  | LocalSkillImportResultMessage
  | LocalSkillImportErrorMessage
  | OpenInstallModalMessage
  | ProviderOAuthReadyMessage
  | ProviderConnectedMessage
  | ProviderDisconnectedMessage
  | ProviderActionErrorMessage
  | AnacondaDesktopExtensionMessage
  | CustomProviderModelsFetchedMessage
  | RecentsLoadedMessage
  | ModelSelectorExpandedLoadedMessage
  | FavoritesLoadedMessage
  | ModelSelectionsLoadedMessage
  | LanguageChangedMessage
  | ContinueInWorktreeProgressMessage
  | WorktreeStatsLoadedMessage
  | McpStatusLoadedMessage
  | ClearPendingPromptsMessage
  | PendingPromptsReconcileMessage
  | ExtensionDataReadyMessage
  | TelemetryStateMessage
  | RemoteStatusMessage
  | ValidateFilesResultMessage
  | PlantUmlRenderedMessage
  | MemoryLoadedMessage
  | MemoryEventMessage
  | MemoryOperationResultMessage
