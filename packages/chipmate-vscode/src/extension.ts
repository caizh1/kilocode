import { enterpriseLogin, initializeEnterpriseLogin, registerEnterpriseCommand } from "./services/enterprise-login"
import { deliverReviewComments } from "./diff/comment-delivery"
import { chatCommand, chatKey, focusedChatSurface } from "./services/code-actions/focused-surface"
import type { PendingSideChat } from "./chipmate-provider/options"
import { registerSideChatMenu } from "./chipmate-provider/side-chat-menu"
import { SIDE_PENDING_PREFIX, sideChatMetadata } from "./shared/side-chat"
import { initializeDiagnostics, diagnostic } from "./services/diagnostics/record"
import { initializeDiagnosticService } from "./services/diagnostics/service"
import { disposeAppearance } from "./appearance"
import { openAppearanceSidebar } from "./appearance-navigation"
import { registerTurnChangesEdits } from "./chipmate-provider/turn-changes"
import * as vscode from "vscode"
import { randomUUID } from "node:crypto"
import { ChipMateProvider } from "./ChipMateProvider"
import { AgentManagerProvider } from "./agent-manager/AgentManagerProvider"
import { VscodeHost } from "./agent-manager/vscode-host"
import { ChipMateClawProvider } from "./chipmateclaw/ChipMateClawProvider"
import { DiffViewerProvider } from "./diff/DiffViewerProvider"
import { DiffSourceCatalog } from "./diff/sources/catalog"
import { DiffVirtualProvider } from "./DiffVirtualProvider"
import { SettingsEditorProvider } from "./SettingsEditorProvider"
import { restoreMainEditorAfterSettings, type SettingsReturnTarget } from "./settings-panel-return"
import { MarketplacePanelProvider } from "./MarketplacePanelProvider"
import { DesignDocPanelProvider } from "./design-doc/DesignDocPanelProvider"
import { MarketplaceNotifier } from "./services/marketplace/notifier"
import { SubAgentViewerProvider } from "./SubAgentViewerProvider"
import { EXTENSION_DISPLAY_NAME } from "./constants"
import { ChipMateConnectionService } from "./services/cli-backend"
import { registerAutocompleteProvider } from "./services/autocomplete"
import { ensureBackendForAutocomplete } from "./services/autocomplete/ensure-backend"
import { AutocompleteServiceManager } from "./services/autocomplete/AutocompleteServiceManager"
import { AttentionService } from "./services/attention"
import { BrowserAutomationService } from "./services/browser-automation"
import { TelemetryEventName, TelemetryProxy } from "./services/telemetry"
import { registerCommitMessageService } from "./services/commit-message"
import { registerCodeActions, registerTerminalActions, ChipMateActionProvider } from "./services/code-actions"
import { registerHighConfidenceCodeComments } from "./services/code-comments"
import { registerToggleAutoApprove } from "./commands/toggle-auto-approve"
import { registerHeapSnapshot } from "./commands/heap-snapshot"
import { registerMemoryDebug } from "./commands/memory-debug"
import { RemoteStatusService } from "./services/RemoteStatusService"
import { markWorkspace } from "./util/spotlight"
import { createUpdateLog, registerUpdateCheck } from "./services/update-check"
import {
  confirmPendingUpdateActivation,
} from "./services/update-check/activation"
import { registerDocumentArtifactCommands } from "./services/document-artifacts"
import { createNotebookBridge } from "./services/notebook"
import { createSkillMarketBridge } from "./services/skill-market"
import { registerCoexistence } from "./chipmate/coexistence"
import { isolate } from "./chipmate/storage"
import { INTERNAL_OFFLINE_CONTEXT, isInternalOfflineBuild } from "./shared/internal-offline"
import { migrateLegacyProductState } from "./migration/legacy-product-state"
import { prepareStorage } from "./chipmate/storage-migration/bootstrap"
import { registerStorageRetry } from "./chipmate/storage-migration/retry"
import { registerStorageDiagnostics } from "./chipmate/storage-migration/diagnostics"
import { migratePackagedModelState } from "./migration/packaged-model-state"
import { registerChatHistoryMigration } from "./commands/chat-history-migration"
import { SessionSurfaceCoordinator } from "./services/session-surface/coordinator"
import { resolveMainEditorPanelState, restoreEditorPanel } from "./services/session-surface/restore-panel"
import { SessionForkCoordinator } from "./services/session-fork/coordinator"
import {
  sameSessionSurfaceKey,
  sessionSurfaceKey,
  type MainEditorPanelStateV1,
  type SessionSurfaceKey,
} from "./shared/session-surface"
import { registerScheduler } from "./services/scheduler"
import { registerPrAutopilot } from "./services/pr-autopilot"
import { registerPatentRadar } from "./patent-radar/register"
import { registerEnterpriseAccountCommand } from "./chipmate-provider/enterprise-account-title"
import { registerColleagueToolbar } from "./chipmate-provider/colleague-toolbar"

let agentManager: AgentManagerProvider | undefined
let connection: ChipMateConnectionService | undefined
let shuttingDown = false

const RESTORE_KEY = "chipmate.v2.workbench.restore"
const UPDATE_LOG = "View Update Log"

type RestoreState = {
  agentManager?: boolean
}

const panelTitleHandler =
  (panel: vscode.WebviewPanel, prefix = "") =>
  (title: string) => {
    panel.title = title ? `${prefix}${title}` : EXTENSION_DISPLAY_NAME
  }

// Activated via "onStartupFinished" (package.json) so that commands, code actions, keybindings,
// autocomplete, commit-message generation, and URI deep links all work immediately — without
// requiring the user to open a ChipMate sidebar or panel first. The CLI backend normally starts lazily;
// configured autocomplete may prewarm the shared connection so ghost text works before a webview opens.
// Activated via "onStartupFinished" and "onUri" (package.json) so that commands, code actions,
// keybindings, autocomplete, commit-message generation, and URI deep links all work immediately —
// without requiring the user to open a ChipMate sidebar or panel first. The CLI backend is NOT spawned here;
// it starts lazily when a webview connects or when ensureBackendForAutocomplete() triggers it.
export async function activate(source: vscode.ExtensionContext) {
  try { return await activateDiagnosticHost(source) } catch (error) { diagnostic("扩展激活失败", { error }, "ERROR", "extension.activation"); throw error }
}

async function activateDiagnosticHost(source: vscode.ExtensionContext) {
  const context = isolate(source, await prepareStorage(source))
  initializeDiagnostics(context)
  context.subscriptions.push({ dispose: disposeAppearance })
  const updateLog = createUpdateLog()
  context.subscriptions.push({ dispose: () => updateLog.dispose?.() })
  await migrateLegacyProductState(context)
  await migratePackagedModelState(context)
  void confirmPendingUpdateActivation(context)
    .then(async (result) => {
      if (result.status === "none") return
      if (result.status === "invalid") {
        updateLog.warn("[ChipMate New] 已清除无效的更新激活收据。")
        return
      }
      if (result.status === "host-active") {
        updateLog.log(
          `[ChipMate New] 更新首次重载已激活：${result.record.extensionId} ${result.record.expectedVersion} ${result.record.target}。`,
        )
        return
      }
      if (result.status === "superseded") {
        updateLog.log(`[ChipMate New] 旧更新事务已被新版替代：目标 ${result.pending.expectedVersion}，当前 ${result.actual.version}。`)
        return
      }
      if (!result.pending.reloadRequestedAt) {
        updateLog.log(
          `[ChipMate New] 更新已安装但尚未请求重载：${result.pending.expectedVersion}/${result.pending.target}。`,
        )
        return
      }
      updateLog.warn(
        `[ChipMate New] 更新首次重载未切换目标版本：期望 ${result.pending.expectedVersion}/${result.pending.target}，实际 ${result.actual.version}/${result.actual.target ?? "unknown"}。`,
      )
      const choice = await vscode.window.showWarningMessage(
        `ChipMate 更新尚未在当前窗口激活：期望 ${result.pending.expectedVersion}/${result.pending.target}，实际 ${result.actual.version || "未知版本"}/${result.actual.target ?? "未知平台"}。请查看更新日志，确认当前配置文件的安装结果。`,
        UPDATE_LOG,
      )
      if (choice === UPDATE_LOG) updateLog.show?.()
    })
    .catch((err) =>
      updateLog.warn(`[ChipMate New] 更新激活收据确认失败：${err instanceof Error ? err.message : String(err)}`),
    )
  const internal = isInternalOfflineBuild()
  void vscode.commands.executeCommand("setContext", INTERNAL_OFFLINE_CONTEXT, internal)
  console.log("ChipMate extension is now active")
  shuttingDown = false

  const coexistence = registerCoexistence()
  context.subscriptions.push(coexistence)

  const telemetry = TelemetryProxy.getInstance()

  // Create shared connection service (one server for all webviews)
  const login = await initializeEnterpriseLogin(context)
  const connectionService = new ChipMateConnectionService(context)
  connection = connectionService
  context.subscriptions.push(
    vscode.window.onDidChangeWindowState(state => { if (state.focused) login.checkRenewal() }),
    { dispose: connectionService.onStateChange(state => { if (state === "connected") login.checkRenewal() }) },
  )
  context.subscriptions.push(login.onDidChange(state => {
    if (state.phase === "required") void connectionService.suspendForLogin().catch(() =>
      console.warn("[ChipMate New] 登录失效后的后台停止未完成；旧转发能力已撤销"))
  }))
  initializeDiagnosticService(context, connectionService)
  context.subscriptions.push(registerTurnChangesEdits(connectionService))
  const sessionSurfaces = new SessionSurfaceCoordinator(context)
  connectionService.sessionSurfaces = sessionSurfaces
  const initialLogin = login.snapshot()
  sessionSurfaces.setAccount(initialLogin.authenticated ? initialLogin.accountScope : undefined)
  sessionSurfaces.connectSubmissions(connectionService)
  context.subscriptions.push(login.onDidChange(state => {
    if (state.loggedOut) sessionSurfaces.setAccount()
    else if (state.authenticated && state.accountScope) sessionSurfaces.setAccount(state.accountScope)
  }))
  const sessionForks = new SessionForkCoordinator(context, connectionService)
  context.subscriptions.push(sessionSurfaces, sessionForks)
  const notebookBridge = createNotebookBridge(connectionService)
  const skillMarketBridge = createSkillMarketBridge(connectionService, context)
  let restore = context.workspaceState.get<RestoreState>(RESTORE_KEY) ?? {}
  const remember = (patch: RestoreState) => {
    const next = { ...restore, ...patch }
    if (shuttingDown && patch.agentManager === false) next.agentManager = restore.agentManager
    restore = next
    void context.workspaceState.update(RESTORE_KEY, restore)
  }

  // Create browser automation service (manages Playwright MCP registration)
  const browserAutomationService = new BrowserAutomationService(connectionService)
  browserAutomationService.syncWithSettings()

  // Create remote status service (one status bar item for all webviews)
  const remoteService = new RemoteStatusService()
  context.subscriptions.push(remoteService)
  connectionService.setRemoteService(remoteService)

  // Re-register browser automation MCP server on CLI backend reconnect, configure telemetry,
  // and set remote service client.
  const unsubscribeStateChange = connectionService.onStateChange((state) => {
    if (state === "connected") {
      void sessionForks.recover()
      browserAutomationService.reregisterIfEnabled()
      const config = connectionService.getServerConfig()
      if (config) {
        telemetry.configure(config.baseUrl, config.password)
        // Sync the CLI's PostHog client with the current consent state. The
        // CLI reads CHIPMATE_TELEMETRY_LEVEL once at spawn, so without this call
        // a fresh CLI started while VS Code telemetry was off would stay
        // opted out for the rest of the session.
        telemetry.setEnabled(vscode.env.isTelemetryEnabled)
      }
      try {
        remoteService.setClient(connectionService.getClient())
        console.log("[ChipMate New] CLI connected, calling remoteService.refresh()")
        remoteService.refresh().catch((err) => console.warn("[ChipMate New] initial remote refresh failed:", err))
      } catch {
        remoteService.setClient(null)
      }
    } else {
      remoteService.clearState()
      remoteService.setClient(null)
    }
  })

  // Propagate runtime telemetry consent changes to the CLI subprocess so its
  // PostHog client stays in sync with the user's VS Code telemetry setting.
  context.subscriptions.push(
    vscode.env.onDidChangeTelemetryEnabled((enabled) => {
      telemetry.setEnabled(enabled)
    }),
  )

  for (const folder of vscode.workspace.workspaceFolders ?? []) {
    void markWorkspace(folder.uri.fsPath, (msg) => console.warn(`[ChipMate New] ${msg}`))
  }

  // Track all open tab panel providers so toolbar button commands can target them.
  // NOTE: The editor/title toolbar for tab panels intentionally omits Agent Manager
  // and Marketplace buttons (unlike the sidebar). Too many icons causes VS Code to
  // collapse them into a "..." overflow menu, hiding important buttons like Settings.
  const tabPanels = new Map<vscode.WebviewPanel, ChipMateProvider>()
  const activeTabProvider = () => {
    for (const [panel, p] of tabPanels) {
      if (panel.active) return p
    }
    return undefined
  }

  // Create the provider with shared service
  const provider = new ChipMateProvider(context.extensionUri, connectionService, context, {
    surface: {
      id: "sidebar",
      kind: "sidebar",
      coordinator: sessionSurfaces,
    },
    sessionForks,
    forkOwnerID: "sidebar",
  })
  provider.setRemoteService(remoteService)

  // Register the webview view provider for the sidebar.
  // retainContextWhenHidden keeps the webview alive when switching to other sidebar panels.
  context.subscriptions.push(
    vscode.window.registerWebviewViewProvider(ChipMateProvider.viewType, provider, {
      webviewOptions: { retainContextWhenHidden: true },
    }),
  )

  // Ensure Agent Manager navigation keybindings work when a VS Code terminal has focus.
  // The terminal intercepts all keystrokes unless the command is listed in
  // terminal.integrated.commandsToSkipShell, which only contains built-in
  // commands by default.
  const skip = ["chipmate.v2.agentManagerOpen", "chipmate.v2.agentManager.showTerminal"]
  if (process.platform === "darwin") skip.push("chipmate.v2.agentManager.runScript")
  ensureCommandsSkipShell(skip)

  // Create ChipMateClaw chat provider for editor panel
  const chipmateClawProvider = new ChipMateClawProvider(context.extensionUri, connectionService)
  context.subscriptions.push(chipmateClawProvider)

  const designDocProvider = new DesignDocPanelProvider(context.extensionUri, connectionService)
  context.subscriptions.push(designDocProvider)

  // Create Agent Manager provider for editor panel
  const agentManagerHost = new VscodeHost(
    context.extensionUri,
    connectionService,
    context,
    remoteService,
    sessionForks,
  )
  const agentManagerProvider = new AgentManagerProvider(agentManagerHost, connectionService, sessionForks)
  agentManagerProvider.onPanelVisibilityChange((visible) => remember({ agentManager: visible }))
  agentManager = agentManagerProvider
  context.subscriptions.push(agentManagerProvider)

  // Wire "Continue in Worktree" from sidebar → Agent Manager
  provider.setContinueInWorktreeHandler((sessionId, progress) =>
    agentManagerProvider.continueFromSidebar(sessionId, progress),
  )
  provider.setCreateWorktreeHandler((baseBranch, branchName) =>
    agentManagerProvider.createFromSidebar(baseBranch, branchName),
  )

  // Register toggle auto-approve shortcut (Ctrl+Alt+A / Cmd+Alt+A)
  const defaultDir = () => vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? process.cwd()
  const autoApprove = registerToggleAutoApprove(
    context,
    connectionService,
    (sessionId) => {
      if (sessionId) {
        const dir =
          provider.getSessionDirectories().get(sessionId) ?? agentManagerProvider.getSessionDirectories().get(sessionId)
        if (dir) return dir
      }
      return defaultDir()
    },
    () => {
      const dirs = new Set([defaultDir()])
      for (const dir of provider.getSessionDirectories().values()) dirs.add(dir)
      for (const dir of agentManagerProvider.getSessionDirectories().values()) dirs.add(dir)
      return [...dirs]
    },
  )
  const attention = new AttentionService(connectionService, {
    approve: (event, directory) => autoApprove.approve(event, directory),
  })

  // Prewarm only after all global event consumers are ready.
  if (coexistence.autocomplete()) ensureBackendForAutocomplete(connectionService)
  context.subscriptions.push(
    coexistence.onDidChangeAutocomplete((enabled) => {
      if (enabled) ensureBackendForAutocomplete(connectionService)
    }),
  )

  provider.setAutoApproveController(autoApprove)
  agentManagerHost.setAutoApproveController(autoApprove)

  // Register serializer so Agent Manager restores when VS Code restarts
  context.subscriptions.push(
    vscode.window.registerWebviewPanelSerializer(AgentManagerProvider.viewType, {
      deserializeWebviewPanel(panel: vscode.WebviewPanel) {
        if (restore.agentManager === false) {
          panel.dispose()
          return Promise.resolve()
        }
        const ctx = agentManagerHost.wrapExistingPanel(panel, {
          onBeforeMessage: (msg) => agentManagerProvider.handleMessage(msg),
          worktreeDirectories: () => agentManagerProvider.getWorktreeDirectories(),
        })
        agentManagerProvider.deserializePanel(ctx)
        return Promise.resolve()
      },
    }),
  )

  // Register serializer so ChipMateClaw panel restores when VS Code restarts
  context.subscriptions.push(
    vscode.window.registerWebviewPanelSerializer(ChipMateClawProvider.viewType, {
      deserializeWebviewPanel(panel: vscode.WebviewPanel) {
        if (internal) {
          panel.dispose()
          return Promise.resolve()
        }
        chipmateClawProvider.restorePanel(panel)
        return Promise.resolve()
      },
    }),
  )

  context.subscriptions.push(
    vscode.window.registerWebviewPanelSerializer(DesignDocPanelProvider.viewType, {
      deserializeWebviewPanel(panel: vscode.WebviewPanel) {
        designDocProvider.restorePanel(panel)
        return Promise.resolve()
      },
    }),
  )

  const diffSourceCatalog = new DiffSourceCatalog(connectionService)
  context.subscriptions.push(diffSourceCatalog)
  const diffViewers = new Map<string, DiffViewerProvider>()
  context.subscriptions.push({ dispose: () => {
    for (const viewer of diffViewers.values()) viewer.dispose()
    diffViewers.clear()
  } })

  // Create diff virtual provider (lightweight single-file diff for permission approval)
  const diffVirtualProvider = new DiffVirtualProvider(context.extensionUri)
  provider.setDiffVirtualProvider(diffVirtualProvider)
  agentManagerHost.setDiffVirtualProvider(diffVirtualProvider)
  context.subscriptions.push(diffVirtualProvider)

  // Register after all dependencies exist so serializer restoration cannot observe
  // a partially initialized extension host.
  context.subscriptions.push(
    vscode.window.registerWebviewPanelSerializer("chipmate.v2.TabPanel", {
      deserializeWebviewPanel(panel: vscode.WebviewPanel, state: unknown) {
        const saved = resolveMainEditorPanelState(state)
        restoreEditorPanel({
          panel,
          saved,
          login,
          openLogin: async () => {
            await vscode.commands.executeCommand("chipmate.v2.SidebarProvider.focus")
            await login.login()
          },
          attach: (scope) => attachMainEditorPanel({
            panel,
            key: saved.key,
            saved: { ...saved, enterpriseAccountScope: scope },
            context,
            connectionService,
            agentManagerProvider,
            tabPanels,
            diffVirtualProvider,
            remoteService,
            autoApprove,
            sessionSurfaces,
            sessionForks,
            sourceProvider: provider,
            restored: true,
          }).then(() => undefined),
        })
        return Promise.resolve()
      },
    }),
  )

  const openMainEditor = (key: SessionSurfaceKey, options?: Pick<MainEditorDependencies, "beside" | "selection" | "session" | "pendingSideChat" | "bindSide" | "directory">) =>
    openChipMateInMainEditor({
      ...options,
      key,
      context,
      connectionService,
      agentManagerProvider,
      tabPanels,
      diffVirtualProvider,
      remoteService,
      autoApprove,
      sessionSurfaces,
      sessionForks,
      sourceProvider: provider,
    })
  context.subscriptions.push(registerSideChatMenu(provider, tabPanels))
  context.subscriptions.push(vscode.commands.registerCommand(
    "chipmate.v2.openSideChatPanel",
    async (sessionID: string, directory: string, selection?: string) => {
      provider.setSessionDirectory(sessionID, directory)
      return openMainEditor({ kind: "session", id: sessionID }, { beside: true, selection })
    },
  ))
  context.subscriptions.push(vscode.commands.registerCommand(
    "chipmate.v2.openPendingSideChat",
    async (pendingSideChat: PendingSideChat) => {
      const { directory, operationID } = pendingSideChat
      const key = { kind: "draft", id: `${SIDE_PENDING_PREFIX}${operationID}` } as const
      const result: { side?: Awaited<ReturnType<PendingSideChat["prepare"]>> } = {}
      const opened = await openMainEditor(key, {
        beside: true, pendingSideChat, bindSide: (side) => { result.side = side },
        directory,
      })
      return opened ? result.side : undefined
    },
  ))
  const returnToSidebar = (key: SessionSurfaceKey) =>
    returnChipMateToSidebar({ key, provider, sessionSurfaces, tabPanels })
  sessionSurfaces.setHandlers({
    openMain: async (key) => { await openMainEditor(key) },
    returnToSidebar,
    focusOwner: async (key, ownerSurfaceId) => {
      const panel = sessionSurfaces.panel(key)
      if (ownerSurfaceId !== "sidebar" && panel) {
        panel.reveal(panel.viewColumn, false)
        return
      }
      await vscode.commands.executeCommand("chipmate.v2.SidebarProvider.focus")
      provider.postMessage({ type: "sessionSurface.select", key })
    },
  })

  // Create standalone editor providers (open in editor area, not sidebar)
  const settingsEditorProvider = new SettingsEditorProvider(context.extensionUri, connectionService, context)
  settingsEditorProvider.setRemoteService(remoteService)
  const marketplacePanelProvider = new MarketplacePanelProvider(context.extensionUri, connectionService, context)
  context.subscriptions.push(settingsEditorProvider, marketplacePanelProvider)

  const settingsReturnTarget = (origin = activeTabProvider() ?? provider): SettingsReturnTarget | undefined => {
    const sidebar = sessionSurfaces.stateForSurface(origin.getSurfaceId() ?? "sidebar")
    const ownerSurfaceId = sidebar?.ownerSurfaceId
    if (!sidebar || !ownerSurfaceId || ownerSurfaceId === "sidebar") return
    for (const [panel, tabProvider] of tabPanels) {
      if (tabProvider.getSurfaceId() !== ownerSurfaceId) continue
      const key = tabProvider.getPinnedSurfaceKey()
      if (!key || !sameSessionSurfaceKey(key, sidebar.key)) return
      return {
        id: `${ownerSurfaceId}:${sessionSurfaceKey(key)}`,
        restore: () =>
          restoreMainEditorAfterSettings({
            panel,
            provider: tabProvider,
            key,
            ownerSurfaceId,
            tabPanels,
            sessionSurfaces,
          }),
      }
    }
  }

  // Surface a discardable notification when a marketplace item matches the workspace.
  const marketplaceNotifier = new MarketplaceNotifier(connectionService, context, (item) =>
    marketplacePanelProvider.openInstall(item),
  )
  context.subscriptions.push(marketplaceNotifier)
  marketplaceNotifier.start()

  // Create sub-agent viewer provider (read-only editor panel for sub-agent sessions)
  const subAgentViewerProvider = new SubAgentViewerProvider(context.extensionUri, connectionService, context)
  context.subscriptions.push(subAgentViewerProvider)

  // Register serializers so standalone panels restore on restart
  const settingsViews = ["settingsPanel", "profilePanel"] as const
  for (const suffix of settingsViews) {
    context.subscriptions.push(
      vscode.window.registerWebviewPanelSerializer(`chipmate.v2.${suffix}`, {
        deserializeWebviewPanel(panel: vscode.WebviewPanel) {
          if (internal && suffix === "profilePanel") {
            panel.dispose()
            return Promise.resolve()
          }
          settingsEditorProvider.deserializePanel(panel)
          return Promise.resolve()
        },
      }),
    )
  }

  context.subscriptions.push(
    vscode.window.registerWebviewPanelSerializer(MarketplacePanelProvider.viewType, {
      deserializeWebviewPanel(panel: vscode.WebviewPanel) {
        marketplacePanelProvider.deserializePanel(panel)
        return Promise.resolve()
      },
    }),
  )

  context.subscriptions.push(
    vscode.window.registerWebviewPanelSerializer(DiffViewerProvider.viewType, {
      deserializeWebviewPanel(panel: vscode.WebviewPanel) {
        panel.dispose()
        return Promise.resolve()
      },
    }),
  )

  context.subscriptions.push(
    vscode.window.registerWebviewPanelSerializer("chipmate.v2.SubAgentViewerPanel", {
      deserializeWebviewPanel(panel: vscode.WebviewPanel) {
        // Sub-agent viewer requires a session ID that can't be recovered
        // after restart, so dispose the stale panel cleanly.
        panel.dispose()
        return Promise.resolve()
      },
    }),
  )

  // Sidebar menus use wrapper commands so this event measures real title button presses,
  // not programmatic opens, shortcuts, or editor title commands.
  const track = (button: string, command?: string) => {
    TelemetryProxy.capture(TelemetryEventName.TITLE_BUTTON_CLICKED, {
      button,
      surface: "sidebar_title",
    })
    if (command) return vscode.commands.executeCommand(command)
  }

  const recentChat = () => focusedChatSurface() ?? provider
  const registerChatCommand = chatCommand(recentChat)

  // Register toolbar button command handlers
  context.subscriptions.push(
    registerEnterpriseAccountCommand(() => provider.openEnterpriseAccount()),
    registerEnterpriseCommand("chipmate.v2.sidebarTitle.plusButtonClicked", () => {
      track("new_task")
      return openAppearanceSidebar(provider, "plusButtonClicked")
    }),
    ...registerColleagueToolbar(() => provider.openColleagueChat()),
    registerEnterpriseCommand("chipmate.v2.sidebarTitle.historyButtonClicked", () => {
      track("history")
      return openAppearanceSidebar(provider, "historyButtonClicked")
    }),
    registerEnterpriseCommand("chipmate.v2.sidebarTitle.agentManagerOpen", () => {
      track("agent_manager", "chipmate.v2.agentManagerOpen")
    }),
    registerEnterpriseCommand("chipmate.v2.sidebarTitle.chipmateClawOpen", () => {
      track("chipmateclaw", "chipmate.v2.chipmateClawOpen")
    }),
    registerEnterpriseCommand("chipmate.v2.sidebarTitle.marketplaceButtonClicked", () => {
      track("marketplace", "chipmate.v2.marketplaceButtonClicked")
    }),
    registerEnterpriseCommand("chipmate.v2.sidebarTitle.profileButtonClicked", () => {
      track("profile", "chipmate.v2.profileButtonClicked")
    }),
    registerEnterpriseCommand("chipmate.v2.sidebarTitle.settingsButtonClicked", () => {
      track("settings")
      settingsEditorProvider.openPanel("settings", undefined, settingsReturnTarget(provider))
    }),
    registerEnterpriseCommand("chipmate.v2.appearance.new", async (view?: string) => {
      if (view === "chipmate.v2.AgentManagerPanel") {
        await vscode.commands.executeCommand("chipmate.v2.agentManager.newTab")
        return
      }
      const tab = activeTabProvider()
      if (tab) {
        tab.postMessage({ type: "action", action: "plusButtonClicked" })
        return
      }
      await openAppearanceSidebar(provider, "plusButtonClicked")
    }),
    registerEnterpriseCommand("chipmate.v2.appearance.history", async (view?: string) => {
      if (view === "chipmate.v2.AgentManagerPanel") {
        agentManagerProvider.postMessage({ type: "navigate", view: "history" })
        return
      }
      const tab = activeTabProvider()
      if (tab) {
        tab.postMessage({ type: "action", action: "historyButtonClicked" })
        return
      }
      await openAppearanceSidebar(provider, "historyButtonClicked")
    }),
    registerEnterpriseCommand("chipmate.v2.editorTitle.plusButtonClicked", async () => {
      const tab = activeTabProvider()
      if (!tab) return
      await tab.waitForReady()
      tab.postMessage({ type: "action", action: "plusButtonClicked" })
    }),
    registerChatCommand("chipmate.v2.plusButtonClicked", async () => {
      const target = recentChat()
      if (target === agentManagerProvider) return agentManagerProvider.postMessage({ type: "action", action: "newTab" })
      if (target === provider) return openAppearanceSidebar(provider, "plusButtonClicked")
      await target.waitForReady()
      target.postMessage({ type: "action", action: "plusButtonClicked" })
    }),
    registerEnterpriseCommand("chipmate.v2.agentManagerOpen", () => {
      agentManagerProvider.openPanel()
    }),
    registerEnterpriseCommand("chipmate.v2.designDocOpen", () => {
      designDocProvider.openPanel()
    }),
    registerEnterpriseCommand("chipmate.v2.marketplaceButtonClicked", (directory?: string | null) => {
      marketplacePanelProvider.openPanel(directory)
    }),
    registerEnterpriseCommand("chipmate.v2.chipmateClawOpen", () => {
      if (internal) return
      chipmateClawProvider.openPanel()
    }),
    registerEnterpriseCommand("chipmate.v2.editorTitle.historyButtonClicked", async () => {
      const tab = activeTabProvider()
      if (!tab) return
      await tab.waitForReady()
      tab.postMessage({ type: "action", action: "historyButtonClicked" })
    }),
    registerChatCommand("chipmate.v2.historyButtonClicked", async () => {
      const target = recentChat()
      if (target === agentManagerProvider) return agentManagerProvider.postMessage({ type: "navigate", view: "history" })
      if (target === provider) return openAppearanceSidebar(provider, "historyButtonClicked")
      await target.waitForReady()
      target.postMessage({ type: "action", action: "historyButtonClicked" })
    }),
    registerChatCommand("chipmate.v2.cycleAgentMode", () => {
      const target = recentChat()
      target.postMessage({ type: "action", action: "cycleAgentMode" })
    }),
    registerChatCommand("chipmate.v2.cyclePreviousAgentMode", () => {
      const target = recentChat()
      target.postMessage({ type: "action", action: "cyclePreviousAgentMode" })
    }),
    registerEnterpriseCommand("chipmate.v2.profileButtonClicked", () => {
      if (internal) {
        settingsEditorProvider.openPanel("settings", "providers", settingsReturnTarget())
        return
      }
      settingsEditorProvider.openPanel("profile")
    }),
    registerEnterpriseCommand("chipmate.v2.settingsButtonClicked", (tab?: string) => {
      settingsEditorProvider.openPanel("settings", tab, settingsReturnTarget())
    }),
    registerEnterpriseCommand("chipmate.v2.openIndexingSettings", () => {
      settingsEditorProvider.openPanel("settings", "indexing", settingsReturnTarget())
    }),
    registerChatCommand("chipmate.v2.showMemory", async () => {
      const target = recentChat()
      const session = chatKey(target)
      if (target === provider) await vscode.commands.executeCommand("chipmate.v2.SidebarProvider.focus")
      await target.waitForReady()
      if (session === chatKey(target)) await target.showMemory()
    }),
    registerChatCommand("chipmate.v2.toggleMemory", async () => {
      const target = recentChat()
      const session = chatKey(target)
      if (target === provider) await vscode.commands.executeCommand("chipmate.v2.SidebarProvider.focus")
      await target.waitForReady()
      if (session === chatKey(target)) await target.toggleMemory()
    }),
    registerChatCommand("chipmate.v2.generateTerminalCommand", async () => {
      const target = focusedChatSurface() ?? provider
      const session = chatKey(target)
      const input = await vscode.window.showInputBox({
        prompt: "Describe the terminal command you want to generate",
        placeHolder: "e.g., find all .ts files modified in the last 24 hours",
      })
      if (!input) return
      if (target === provider) await vscode.commands.executeCommand("chipmate.v2.SidebarProvider.focus")
      if ((await target.waitForReady()) === false || session !== chatKey(target)) return
      target.postMessage({ type: "triggerTask", text: `Generate a terminal command: ${input}` })
    }),
    registerEnterpriseCommand("chipmate.v2.toggleRemote", () => {
      remoteService.toggle().catch((err) => console.error("[ChipMate New] toggleRemote command failed:", err))
    }),
    registerEnterpriseCommand("chipmate.v2.sidebarTitle.openInTab", () => vscode.commands.executeCommand("chipmate.v2.openInTab", { source: "sidebar" })),
    registerEnterpriseCommand("chipmate.v2.openInTab", (arg?: { sessionID?: string; draftID?: string; directory?: string; source?: string }) => {
      if (arg?.sessionID && arg.directory) provider.setSessionDirectory(arg.sessionID, arg.directory)
      const origin = arg?.source === "sidebar" ? provider : recentChat()
      const active = origin instanceof ChipMateProvider ? origin.getPinnedSurfaceKey() : undefined
      const selected = origin.getCurrentSessionId()
      const key = arg?.sessionID
        ? ({ kind: "session", id: arg.sessionID } as const)
        : arg?.draftID
          ? ({ kind: "draft", id: arg.draftID } as const)
          : (active ??
            (selected
              ? ({ kind: "session", id: selected } as const)
              : ({ kind: "draft", id: `main-pending:${randomUUID()}` } as const)))
      return openMainEditor(key)
    }),
    registerEnterpriseCommand("chipmate.v2.returnToSidebar", () => {
      const origin = focusedChatSurface() ?? activeTabProvider() ?? provider
      const key = origin instanceof ChipMateProvider ? origin.getPinnedSurfaceKey() : undefined
      return key ? returnToSidebar(key) : undefined
    }),
    registerEnterpriseCommand(
      "chipmate.v2.showChanges",
      (arg?: { sessionId?: string; turnId?: string; initialSourceId?: string; directory?: string; origin?: string }) => {
        const target = arg?.origin
          ? arg.origin === "sidebar" ? provider : [...tabPanels.values()].find((item) => item.getSurfaceId() === arg.origin)
          : focusedChatSurface() ?? provider
        if (!target) return
        const sessionId = arg?.sessionId ?? target.getCurrentSessionId()
        const directory = arg?.directory ?? (sessionId ? target.getSessionDirectories().get(sessionId) : undefined)
        const draftId = !sessionId ? chatKey(target) : undefined
        const origin = target instanceof ChipMateProvider ? target.getSurfaceId() : "agent-manager"
        const key = JSON.stringify([origin, sessionId, draftId, directory, arg?.turnId, arg?.initialSourceId])
        let viewer = diffViewers.get(key)
        if (!viewer) {
          viewer = new DiffViewerProvider(context.extensionUri, connectionService, diffSourceCatalog, {
            onClose: () => { diffViewers.delete(key); viewer?.dispose() },
          })
          viewer.setCommentHandler(async (comments, autoSend) => {
            const destination = sessionId ?? draftId
            if (!destination || chatKey(target) !== destination) return false
            if (target !== provider && target !== agentManagerProvider && ![...tabPanels.values()].some((item) => item === target)) return false
            return deliverReviewComments(target, destination, comments, autoSend)
          })
          diffViewers.set(key, viewer)
        }
        viewer.openFromCommand({ ...arg, directory, sessionId })
      },
    ),
    registerEnterpriseCommand("chipmate.v2.openSubAgentViewer", (sessionID: string, title?: string) => {
      subAgentViewerProvider.openPanel(sessionID, title)
    }),
    registerEnterpriseCommand("chipmate.v2.agentManager.previousSession", () => {
      agentManagerProvider.postMessage({ type: "action", action: "sessionPrevious" })
    }),
    registerEnterpriseCommand("chipmate.v2.agentManager.nextSession", () => {
      agentManagerProvider.postMessage({ type: "action", action: "sessionNext" })
    }),
    registerEnterpriseCommand("chipmate.v2.agentManager.previousTab", () => {
      agentManagerProvider.postMessage({ type: "action", action: "tabPrevious" })
    }),
    registerEnterpriseCommand("chipmate.v2.agentManager.nextTab", () => {
      agentManagerProvider.postMessage({ type: "action", action: "tabNext" })
    }),
    registerEnterpriseCommand("chipmate.v2.agentManager.search", () => {
      agentManagerProvider.postMessage({ type: "action", action: "search" })
    }),
    registerEnterpriseCommand("chipmate.v2.agentManager.showTerminal", () => {
      // Route through the webview so it can reach into the active session
      // state and open the VS Code integrated terminal for it.
      agentManagerProvider.postMessage({ type: "action", action: "showTerminal" })
    }),
    registerEnterpriseCommand("chipmate.v2.agentManager.runScript", () => {
      agentManagerProvider.postMessage({ type: "action", action: "runScript" })
    }),
    registerEnterpriseCommand("chipmate.v2.agentManager.toggleDiff", () => {
      agentManagerProvider.postMessage({ type: "action", action: "toggleDiff" })
    }),
    registerEnterpriseCommand("chipmate.v2.agentManager.showShortcuts", () => {
      agentManagerProvider.postMessage({ type: "action", action: "showShortcuts" })
    }),

    registerEnterpriseCommand("chipmate.v2.agentManager.newTab", () => {
      agentManagerProvider.postMessage({ type: "action", action: "newTab" })
    }),
    registerEnterpriseCommand("chipmate.v2.agentManager.newTerminal", () => {
      agentManagerProvider.postMessage({ type: "action", action: "newTerminal" })
    }),
    registerEnterpriseCommand("chipmate.v2.agentManager.closeTab", () => {
      agentManagerProvider.postMessage({ type: "action", action: "closeTab" })
    }),
    registerEnterpriseCommand("chipmate.v2.agentManager.newWorktree", () => {
      agentManagerProvider.postMessage({ type: "action", action: "newWorktree" })
    }),
    registerEnterpriseCommand("chipmate.v2.agentManager.quickWorktree", () => {
      agentManagerProvider.postMessage({ type: "action", action: "quickWorktree" })
    }),
    registerEnterpriseCommand("chipmate.v2.agentManager.openWorktree", () => {
      agentManagerProvider.postMessage({ type: "action", action: "openWorktree" })
    }),
    registerEnterpriseCommand("chipmate.v2.agentManager.openPR", () => {
      agentManagerProvider.postMessage({ type: "action", action: "openPR" })
    }),
    registerEnterpriseCommand("chipmate.v2.agentManager.closeWorktree", () => {
      agentManagerProvider.postMessage({ type: "action", action: "closeWorktree" })
    }),
    registerEnterpriseCommand("chipmate.v2.agentManager.advancedWorktree", () =>
      agentManagerProvider.openAdvancedWorktree(),
    ),
    ...Array.from({ length: 9 }, (_, i) =>
      registerEnterpriseCommand(`chipmate.v2.agentManager.jumpTo${i + 1}`, () => {
        agentManagerProvider.postMessage({ type: "action", action: `jumpTo${i + 1}` })
      }),
    ),
  )

  // Register URI handler for session imports and one-time Marketplace install intents.
  // Register URI handler for extension deep links (vscode://chipmate.chipmate/chipmate/...)
  context.subscriptions.push(
    vscode.window.registerUriHandler({
      async handleUri(uri: vscode.Uri) {
        if (uri.path === "/marketplace/install") {
          await marketplacePanelProvider.handleInstallUri(uri)
          return
        }
        if (uri.path === "/marketplace/repair") {
          await marketplacePanelProvider.handleRepairUri(uri)
          return
        }
        const sessionMatch = uri.path.match(/^\/chipmate\/s\/([a-zA-Z0-9_-]+)$/)
        const sessionId = sessionMatch?.[1]
        if (sessionId) {
          console.log("[ChipMate New] URI handler: opening cloud session:", sessionId)
          await vscode.commands.executeCommand(`${ChipMateProvider.viewType}.focus`)
          provider.openCloudSession(sessionId)
          return
        }

        if (uri.path !== "/chipmate/switch" && uri.path !== "/chipmate/model") return
        const params = new URLSearchParams(uri.query)
        const modelID = params.get("model") || undefined
        const agent = params.get("agent") || undefined
        if (!modelID && !agent) return
        console.log("[ChipMate New] URI handler: applying linked ChipMate selection:", { modelID, agent })
        await vscode.commands.executeCommand(`${ChipMateProvider.viewType}.focus`)
        provider.selectChipMateModel(modelID, agent)
      },
    }),
  )

  // Register the unified builtin and configured-Qwen autocomplete coordinator.
  registerAutocompleteProvider(context, connectionService, coexistence)
  registerMemoryDebug(context)
  registerDocumentArtifactCommands(context)

  // Register commit message generation
  registerCommitMessageService(context, connectionService)

  registerHeapSnapshot(context, connectionService)
  registerChatHistoryMigration(context, connectionService)
  registerStorageDiagnostics(context)
  registerPatentRadar(context, connectionService)
  registerScheduler(context, connectionService, login)
  registerPrAutopilot(context, connectionService, login)

  context.subscriptions.push(
    registerEnterpriseCommand("chipmate.v2.reload", () => {
      provider.reload().catch((e) => console.error("[ChipMate New] reload command failed:", e))
    }),
  )

  // Register code actions (editor context menus, terminal context menus, keyboard shortcuts)
  registerCodeActions(context, provider, agentManagerProvider)
  registerHighConfidenceCodeComments(context, connectionService)
  registerTerminalActions(context, provider)

  // Register CodeActionProvider (lightbulb quick fixes)
  context.subscriptions.push(
    vscode.languages.registerCodeActionsProvider(
      { scheme: "file" },
      new ChipMateActionProvider(),
      ChipMateActionProvider.metadata,
    ),
  )

  const updateCheckService = registerUpdateCheck(context, updateLog)
  await registerStorageRetry(context, async (prepared) => {
    if (!(await connectionService.pauseForStorageMigration(prepared))) return undefined
    return {
      release: async () => { await connectionService.resumeAfterStorageMigration() },
      confirm: async () => true,
    }
  }, () => connectionService.storageProcessIdentity(), () => sessionSurfaces.pauseForStorageMigration())
  void updateCheckService.checkOnStartup()

  // Dispose services when extension deactivates (kills the server)
  context.subscriptions.push({
    dispose: () => {
      shuttingDown = true
      unsubscribeStateChange()
      attention.dispose()
      browserAutomationService.dispose()
      provider.dispose()
      notebookBridge.dispose()
      skillMarketBridge.dispose()
      connectionService.dispose()
    },
  })

  if (context.extensionMode === vscode.ExtensionMode.Test) {
    return {
      __sessionSurfaceTest: {
        context,
        connectionService,
        provider,
        sessionSurfaces,
      },
    }
  }
}

export async function deactivate() {
  shuttingDown = true
  const presence = enterpriseLogin()?.shutdownPresence()
  try {
    await agentManager?.shutdown()
  } finally {
    // VS Code 只等待 deactivate 的 Promise；订阅中的异步注销可能被宿主退出打断。
    await Promise.all([connection?.dispose(), presence])
    connection = undefined
    TelemetryProxy.getInstance().shutdown()
  }
}

type MainEditorDependencies = {
  key: SessionSurfaceKey
  beside?: boolean
  selection?: string
  directory?: string
  pendingSideChat?: PendingSideChat
  bindSide?: (side: Awaited<ReturnType<PendingSideChat["prepare"]>>) => void
  context: vscode.ExtensionContext
  connectionService: ChipMateConnectionService
  agentManagerProvider: AgentManagerProvider
  tabPanels: Map<vscode.WebviewPanel, ChipMateProvider>
  diffVirtualProvider: DiffVirtualProvider
  remoteService: RemoteStatusService
  autoApprove: ReturnType<typeof registerToggleAutoApprove>
  sessionSurfaces: SessionSurfaceCoordinator
  sessionForks: SessionForkCoordinator
  sourceProvider: ChipMateProvider
  session?: Awaited<ReturnType<ChipMateProvider["getSessionInfo"]>>
}

type AttachMainEditorDependencies = MainEditorDependencies & {
  panel: vscode.WebviewPanel
  saved: MainEditorPanelStateV1
  restored: boolean
}

function trackMainEditorTitle(panel: vscode.WebviewPanel, initialTitle?: string) {
  const login = enterpriseLogin()
  const scope = login?.snapshot().accountScope
  const render = panelTitleHandler(panel, "ChipMate · ")
  let title = initialTitle
  const refresh = () => {
    const auth = login?.snapshot()
    if (auth && (!auth.authenticated || auth.accountScope !== scope)) {
      panel.title = "ChipMate · 恢复会话"
      return
    }
    if (title) render(title)
  }
  return {
    update(value: string) {
      title = value
      refresh()
    },
    subscribe() {
      refresh()
      const subscription = login?.onDidChange(refresh)
      return () => subscription?.dispose()
    },
  }
}

async function openChipMateInMainEditor(input: MainEditorDependencies): Promise<boolean> {
  const existing = input.sessionSurfaces.panel(input.key)
  if (existing) {
    existing.reveal(existing.viewColumn, false)
    return true
  }
  const generation = input.sessionSurfaces.generation
  if (!(await flushSessionSurfaceOwner(input.sessionSurfaces, input.key, "无法在主编辑区打开该会话"))) return false
  if (generation !== input.sessionSurfaces.generation) return false
  const sideColumn = input.beside
    ? [...input.tabPanels].find(([panel, provider]) => panel.viewColumn !== undefined && provider.isSideChat())?.[0].viewColumn
    : undefined
  const panel = vscode.window.createWebviewPanel(
    "chipmate.v2.TabPanel",
    input.beside ? "ChipMate · 侧边对话" : EXTENSION_DISPLAY_NAME,
    input.beside ? sideColumn ?? vscode.ViewColumn.Beside : vscode.ViewColumn.Active,
    {
      enableScripts: true,
      retainContextWhenHidden: true,
      localResourceRoots: [input.context.extensionUri],
    },
  )
  return attachMainEditorPanel({
    ...input,
    panel,
    saved: input.sessionSurfaces.panelState(input.key),
    restored: false,
  })
}

function seedSideChat(provider: ChipMateProvider, selection?: string) {
  if (!selection) return
  const quote = selection.split("\n").map((line) => `> ${line}`).join("\n")
  provider.postMessage({ type: "setChatBoxMessage", text: `${quote}\n\n` })
}

async function attachMainEditorPanel(input: AttachMainEditorDependencies): Promise<boolean> {
  const generation = input.sessionSurfaces.generation
  let closed = false
  const ownershipChanged = () => closed || input.sessionSurfaces.generation !== generation
  const prior = input.sessionSurfaces.panel(input.key)
  if (prior && prior !== input.panel) {
    prior.reveal(prior.viewColumn, false)
    input.panel.dispose()
    return true
  }
  const sidebar = input.sessionSurfaces.stateForSurface("sidebar")
  if (input.restored && !sameSessionSurfaceKey(sidebar?.key, input.key)) input.sessionSurfaces.prepareRestore(input.key)
  const panel = input.panel
  panel.iconPath = {
    light: vscode.Uri.joinPath(input.context.extensionUri, "assets", "icons", "chipmate-light.svg"),
    dark: vscode.Uri.joinPath(input.context.extensionUri, "assets", "icons", "chipmate-dark.svg"),
  }
  const surfaceId = `main:${randomUUID()}`
  const title = trackMainEditorTitle(panel, input.saved.title)
  let side = Boolean(input.pendingSideChat)
  const tabProvider = new ChipMateProvider(input.context.extensionUri, input.connectionService, input.context, {
    tabTitle: (value) => title.update(side ? "侧边对话" : value),
    projectDirectory: input.directory ?? input.saved.directory,
    pendingSideChat: input.pendingSideChat,
    surface: {
      id: surfaceId,
      kind: "main-editor",
      coordinator: input.sessionSurfaces,
      pinnedKey: input.key,
    },
    sessionForks: input.sessionForks,
    forkOwnerID: `main-editor:${sessionSurfaceKey(input.key)}`,
  })
  tabProvider.setRemoteService(input.remoteService)
  tabProvider.setAutoApproveController(input.autoApprove)
  tabProvider.setContinueInWorktreeHandler((sessionId, progress) =>
    input.agentManagerProvider.continueFromSidebar(sessionId, progress),
  )
  tabProvider.setCreateWorktreeHandler((baseBranch, branchName) =>
    input.agentManagerProvider.createFromSidebar(baseBranch, branchName),
  )
  tabProvider.setDiffVirtualProvider(input.diffVirtualProvider)
  const registered = input.sessionSurfaces.registerPanel(input.key, panel, surfaceId, {
    directory: input.saved.directory,
    title: input.saved.title,
  })
  if (!registered) {
    tabProvider.dispose()
    panel.dispose()
    return false
  }
  const stopTitle = title.subscribe()
  panel.onDidDispose(() => {
    closed = true
    stopTitle()
    input.sessionSurfaces.releasePanelFor(panel)
    input.tabPanels.delete(panel)
    tabProvider.finishSidePreparation()
    tabProvider.setSidePreparationRetry(undefined)
    tabProvider.dispose()
  })
  const mount = () => {
    tabProvider.resolveWebviewPanel(panel)
    input.tabPanels.set(panel, tabProvider)
  }
  if (input.pendingSideChat) {
    title.update("侧边对话")
    mount()
    const preparing = prepareSideChat(input.pendingSideChat, tabProvider)
    return activatePendingSideChat(input, tabProvider, surfaceId, input.key, preparing, ownershipChanged)
  }
  if (input.restored) mount()
  let session: Awaited<ReturnType<ChipMateProvider["getSessionInfo"]>>
  if (input.key.kind === "session") {
    const directory = input.saved.directory ?? input.sourceProvider.getSessionDirectories().get(input.key.id)
    if (directory) tabProvider.setSessionDirectory(input.key.id, directory)
    session = input.session ?? await input.sourceProvider.getSessionInfo(input.key.id)
    if (ownershipChanged()) return false
    if (!session && !input.restored) {
      input.sessionSurfaces.claimSidebar(input.key)
      panel.dispose()
      void vscode.window.showErrorMessage("无法在主编辑区打开该会话：会话不存在或当前不可访问。")
      return false
    }
    if (session) {
      side = !!sideChatMetadata(session.metadata)
      tabProvider.registerSession(session, true)
      if (side) title.update("侧边对话")
    }
  }
  if (!input.restored) mount()
  return finishMainEditorAttach(input, tabProvider, surfaceId, session, ownershipChanged)
}

async function finishMainEditorAttach(
  input: AttachMainEditorDependencies,
  tabProvider: ChipMateProvider,
  surfaceId: string,
  session: Awaited<ReturnType<ChipMateProvider["getSessionInfo"]>>,
  ownershipChanged: () => boolean,
) {
  const panel = input.panel
  let key = input.sessionSurfaces.resolveKey(input.key)
  try {
    const draftRevision = await input.sessionSurfaces.loadDraftRevision(key)
    if (key.kind === "session") await tabProvider.waitForReady()
    if (ownershipChanged()) return false
    key = input.sessionSurfaces.resolveKey(key)
    await input.sessionSurfaces.waitForSurfaceReady(surfaceId, key, draftRevision)
    if (session) {
      tabProvider.registerSession(session, true)
      await tabProvider.loadMessages(session.id)
    }
    if (ownershipChanged()) return false
    key = input.sessionSurfaces.resolveKey(key)
    input.sessionSurfaces.prepareMain(key)
    await input.sessionSurfaces.flushOwner(key)
    if (ownershipChanged()) return false
    key = input.sessionSurfaces.resolveKey(key)
    const latestDraftRevision = await input.sessionSurfaces.loadDraftRevision(key)
    await input.sessionSurfaces.waitForSurfaceReady(surfaceId, key, latestDraftRevision)
    if (ownershipChanged()) return false
    const claimed = input.sessionSurfaces.claimMain(key, surfaceId)
    await input.sessionSurfaces.waitForSurfaceReady(surfaceId, key, latestDraftRevision, claimed.token?.epoch)
    if (ownershipChanged()) return false
    seedSideChat(tabProvider, input.selection)
    panel.reveal(panel.viewColumn, false)
    return true
  } catch (error) {
    if (ownershipChanged()) return false
    console.error("[ChipMate New] 会话打开主编辑区失败", error)
    if (input.restored) {
      void vscode.window.showWarningMessage("会话恢复暂未完成，原标签和草稿已保留。")
      return false
    }
    input.sessionSurfaces.claimSidebar(key)
    input.sessionSurfaces.releasePanelFor(panel)
    panel.dispose()
    const detail = error instanceof Error ? error.message : String(error)
    void vscode.window.showErrorMessage(`无法在主编辑区打开该会话：${detail}`)
    return false
  }
}

type PreparedSideChat = { session: Awaited<ReturnType<PendingSideChat["prepare"]>> } | { error: unknown }

function prepareSideChat(pending: PendingSideChat, provider: ChipMateProvider): Promise<PreparedSideChat> {
  const preparing = pending.prepare().then(
    (session) => ({ session }),
    (error: unknown) => ({ error }),
  )
  provider.setPreparedSideBackend(preparing.then((result) => "session" in result ? result.session : undefined))
  return preparing
}

async function activatePendingSideChat(
  input: AttachMainEditorDependencies,
  provider: ChipMateProvider,
  surfaceId: string,
  key: SessionSurfaceKey,
  preparing: Promise<PreparedSideChat>,
  ownershipChanged: () => boolean,
) {
  // 新侧聊草稿没有其他面板持有，可在加载 Webview 前授予输入权限。
  input.sessionSurfaces.prepareMain(key)
  input.sessionSurfaces.claimMain(key, surfaceId)
  const closed = new Promise<false>((resolve) => input.panel.onDidDispose(() => resolve(false)))
  const bind = async () => {
    await provider.waitForReady()
    if (ownershipChanged() || input.sessionSurfaces.panel(key) !== input.panel) return false
    return bindPreparedSideChat(input, provider, key, preparing, ownershipChanged)
  }
  return Promise.race([closed, bind()])
}

async function bindPreparedSideChat(
  input: AttachMainEditorDependencies,
  provider: ChipMateProvider,
  key: SessionSurfaceKey,
  preparing: Promise<PreparedSideChat>,
  ownershipChanged: () => boolean,
): Promise<boolean> {
  const result = await preparing
  if (ownershipChanged() || input.sessionSurfaces.panel(key) !== input.panel) return false
  if ("error" in result) {
    provider.finishSidePreparation()
    provider.setSidePreparationRetry(async () => {
      provider.postMessage({ type: "sideChat.preparing", parent: input.pendingSideChat?.parent })
      const next = prepareSideChat(input.pendingSideChat!, provider)
      await bindPreparedSideChat(input, provider, key, next, ownershipChanged)
    })
    provider.postMessage({ type: "sideChat.preparing", parent: input.pendingSideChat?.parent,
      error: result.error instanceof Error ? result.error.message : String(result.error),
    })
    provider.postMessage({ type: "sideChat.composerReady" })
    return false
  }
  const session = result.session
  const bound = { kind: "session", id: session.id } as const
  provider.setSessionDirectory(session.id, session.directory)
  input.sessionSurfaces.promote(key, bound, { directory: session.directory })
  provider.registerSession(session, true, key.id)
  provider.postMessage({ type: "sideChat.preparing" })
  provider.finishSidePreparation(session)
  provider.postMessage({ type: "sideChat.composerReady", sessionID: session.id })
  input.pendingSideChat?.onBound()
  input.bindSide?.(session)
  return true
}

async function returnChipMateToSidebar(input: {
  key: SessionSurfaceKey
  provider: ChipMateProvider
  sessionSurfaces: SessionSurfaceCoordinator
  tabPanels: Map<vscode.WebviewPanel, ChipMateProvider>
}): Promise<void> {
  const panel = input.sessionSurfaces.panel(input.key)
  if (!panel) {
    input.sessionSurfaces.claimSidebar(input.key)
    return
  }
  if (!(await flushSessionSurfaceOwner(input.sessionSurfaces, input.key, "收回侧栏失败，主编辑区仍保持打开")))
    return
  let key = input.sessionSurfaces.resolveKey(input.key)
  input.sessionSurfaces.beginReturn(key)
  try {
    await vscode.commands.executeCommand("chipmate.v2.SidebarProvider.focus")
    await input.provider.waitForReady()
    key = input.sessionSurfaces.resolveKey(key)
    if (key.kind === "session") {
      const session = await input.provider.getSessionInfo(key.id)
      if (!session) throw new Error("会话不存在或当前不可访问")
      input.provider.registerSession(session, true)
      await input.provider.loadMessages(session.id)
    }
    key = input.sessionSurfaces.resolveKey(key)
    input.provider.postMessage({ type: "sessionSurface.select", key })
    input.sessionSurfaces.bindSurface("sidebar", key)
    const draftRevision = await input.sessionSurfaces.loadDraftRevision(key)
    await input.sessionSurfaces.waitForSurfaceReady("sidebar", key, draftRevision)
    const claimed = input.sessionSurfaces.claimSidebar(key)
    await input.sessionSurfaces.waitForSurfaceReady("sidebar", key, draftRevision, claimed.token?.epoch)
    input.sessionSurfaces.releasePanelFor(panel)
    panel.dispose()
  } catch (error) {
    console.error("[ChipMate New] 主编辑区会话收回侧栏失败", error)
    await restoreMainEditorAfterReturnFailure(input, panel, error)
  }
}

async function restoreMainEditorAfterReturnFailure(
  input: {
    key: SessionSurfaceKey
    sessionSurfaces: SessionSurfaceCoordinator
    tabPanels: Map<vscode.WebviewPanel, ChipMateProvider>
  },
  panel: vscode.WebviewPanel,
  error: unknown,
): Promise<void> {
  const detail = error instanceof Error ? error.message : String(error)
  void vscode.window.showErrorMessage(`收回侧栏失败，主编辑区仍保持打开：${detail}`)
  const surfaceId = input.tabPanels.get(panel)?.getSurfaceId()
  if (!surfaceId) return
  input.sessionSurfaces.claimMain(input.key, surfaceId)
}

async function flushSessionSurfaceOwner(
  sessionSurfaces: SessionSurfaceCoordinator,
  key: SessionSurfaceKey,
  errorPrefix: string,
): Promise<boolean> {
  try {
    await sessionSurfaces.flushOwner(key)
    return true
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    void vscode.window.showErrorMessage(`${errorPrefix}：${detail}`)
    return false
  }
}


/**
 * Add extension commands to terminal.integrated.commandsToSkipShell so they
 * work when a VS Code terminal has focus. The setting only ships with built-in
 * commands; extension commands must be added explicitly.
 */
function ensureCommandsSkipShell(commands: string[]): void {
  const config = vscode.workspace.getConfiguration("terminal.integrated")
  const info = config.inspect<string[]>("commandsToSkipShell")
  // Update whichever scope already carries an override so we don't
  // shadow workspace settings or leak workspace values into global.
  const [existing, target] = info?.workspaceFolderValue
    ? [info.workspaceFolderValue, vscode.ConfigurationTarget.WorkspaceFolder]
    : info?.workspaceValue
      ? [info.workspaceValue, vscode.ConfigurationTarget.Workspace]
      : [info?.globalValue ?? [], vscode.ConfigurationTarget.Global]
  const missing = commands.filter((cmd) => !existing.includes(cmd))
  if (missing.length === 0) return
  config.update("commandsToSkipShell", [...existing, ...missing], target)
}
