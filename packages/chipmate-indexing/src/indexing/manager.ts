import path from "path"
import type { IVectorStore, VectorStoreSearchResult } from "./interfaces"
import type { IndexingState } from "./interfaces/manager"
import type {
  IndexingTelemetryEvent,
  IndexingTelemetryMeta,
  IndexingTelemetryPipeline,
  IndexingTelemetryTrigger,
} from "./interfaces/telemetry"
import type { CodeGraphEvidenceQueryOptions, QueryEvidenceResult } from "./analysis"
import type { CodeGraphSidecarStatus } from "./codegraph"
import type {
  DocumentDiagnosticReport,
  DocumentIndexStatus,
  DocumentSearchOptions,
  DocumentSearchResult,
} from "./documents"
import { DocumentIndexService } from "./documents"
import { CodeIndexConfigManager, type IndexingConfigInput } from "./config-manager"
import { DEFAULT_VECTOR_STORE, INITIAL_MANAGER_RECOVERY_DELAY_MS, MAX_MANAGER_RECOVERY_ATTEMPTS } from "./constants"
import { CodeIndexStateManager } from "./state-manager"
import { CodeIndexServiceFactory } from "./service-factory"
import { CodeIndexSearchService } from "./search-service"
import { ExactCodeSearch } from "./exact-code-search"
import { CodeIndexAnalysisService } from "./analysis"
import { disabledCodeGraphSidecarStatus } from "./codegraph"
import { CodeIndexOrchestrator, type IndexingRunOutcome } from "./orchestrator"
import { CacheManager } from "./cache-manager"
import { Emitter } from "./runtime"
import { Log } from "../util/log"
import { loadIgnoreWithFingerprint } from "./shared/load-ignore"
import { sanitizeErrorMessage } from "./shared/validation-helpers"
import type { IndexingDiagnostic, IndexingPipelineRecentErrors } from "../status"
import type { IndexingPressure } from "./memory"
import { WorktreeOverlay } from "./worktree-overlay"
import type { PreparedEmbeddingRuntime } from "./embedding-quality"

const log = Log.create({ service: "indexing-manager" })
const MAX_RECENT_ERRORS = 5
const MAX_DIAGNOSTIC_MESSAGE_LENGTH = 500
const MAX_DIAGNOSTIC_FILE_LENGTH = 300
const BASELINE_CHECK_INTERVAL = 1_000
const BASELINE_SIGNATURE_INTERVAL = 30_000
const BASELINE_PENDING = "Waiting for the primary worktree index to become available."

type Baseline = {
  store?: IVectorStore
  signature: string
  stamp?: string
  overlay?: WorktreeOverlay
}

/**
 * RATIONALE: Removed the static singleton Map and vscode.ExtensionContext.
 * The manager is now constructed directly with a workspace path and cache
 * directory. The host (CLI, extension) is responsible for managing instances
 * per workspace.
 */
export class CodeIndexManager {
  private _configManager: CodeIndexConfigManager | undefined
  private readonly _stateManager: CodeIndexStateManager
  private readonly _telemetry = new Emitter<IndexingTelemetryEvent>()
  private _serviceFactory: CodeIndexServiceFactory | undefined
  private _runtime: PreparedEmbeddingRuntime | undefined
  private _orchestrator: CodeIndexOrchestrator | undefined
  private _searchService: CodeIndexSearchService | undefined
  private _documentService: DocumentIndexService | undefined
  private _documentGate: DocumentIndexStatus | undefined
  private _documentStop: Promise<void> = Promise.resolve()
  private _batch?: { generation: number; code: boolean; task: Promise<void>; controller: AbortController }
  private _start?: Promise<void>
  private _documentsChanged = false
  private _cancellation = 0
  private _stopped = false
  private _generation = 0
  private _pressure: IndexingPressure = "normal"
  private _cacheManager: CacheManager | undefined
  private _baselineStore: IVectorStore | undefined
  private _fallbackStore: IVectorStore | undefined
  private _baselineSignature: string | undefined
  private _baselineStamp: string | undefined
  private _baselineChecked = 0
  private _baselineSigned = 0
  private _baselineRefresh: Promise<void> | undefined
  private _baselineTimer: ReturnType<typeof setTimeout> | undefined
  private _baselineInitialDelay = BASELINE_CHECK_INTERVAL
  private _baselineDelay = BASELINE_CHECK_INTERVAL
  private _overlay: WorktreeOverlay | undefined
  private _isRecoveringFromError = false
  private _retryTimer: ReturnType<typeof setTimeout> | undefined
  private _retryResolve: (() => void) | undefined
  private _retryTask: Promise<void> | undefined
  private _retryAttempt = 0
  private _retryMaxAttempts = MAX_MANAGER_RECOVERY_ATTEMPTS
  private _retryInitialDelayMs = INITIAL_MANAGER_RECOVERY_DELAY_MS
  private _flow: Promise<void> = Promise.resolve()
  private _disposed = false
  private readonly _recentErrors: IndexingPipelineRecentErrors = {}

  constructor(
    public readonly workspacePath: string,
    private readonly cacheDirectory: string,
    public readonly baselinePath?: string,
    private readonly admission?: { run(work: () => Promise<void>, signal: AbortSignal): Promise<void>; activity(busy: boolean): void },
    private readonly storage?: { compact?: boolean; baselineRoot?: string; runtime?: PreparedEmbeddingRuntime; identity?: string },
  ) {
    this._stateManager = new CodeIndexStateManager()
  }

  public get onProgressUpdate() {
    return this._stateManager.onProgressUpdate
  }

  public get onTelemetry() {
    return this._telemetry
  }

  private getTelemetryMeta(): IndexingTelemetryMeta | undefined {
    if (!this._configManager) {
      return undefined
    }
    const cfg = this._configManager.getConfig()
    return {
      provider: cfg.embedderProvider,
      vectorStore: cfg.vectorStoreProvider ?? DEFAULT_VECTOR_STORE,
      modelId: cfg.modelId,
    }
  }

  private emitStart(trigger: IndexingTelemetryTrigger): void {
    const meta = this.getTelemetryMeta()
    if (!meta) {
      return
    }
    this._telemetry.fire({
      ...meta,
      type: "started",
      source: "scan",
      trigger,
    })
  }

  private emitError(
    location: string,
    err: unknown,
    trigger?: IndexingTelemetryTrigger,
    pipeline?: IndexingTelemetryPipeline,
  ): void {
    const meta = this.getTelemetryMeta()
    if (!meta) {
      return
    }
    const msg = err instanceof Error ? err.message : String(err)
    this.handleTelemetry({
      ...meta,
      type: "error",
      source: "scan",
      location,
      trigger,
      pipeline,
      error: sanitizeErrorMessage(msg),
    })
  }

  private clearRetryTimer(): void {
    if (!this._retryTimer) {
      this._retryResolve = undefined
      return
    }
    clearTimeout(this._retryTimer)
    this._retryTimer = undefined
    this._retryResolve?.()
    this._retryResolve = undefined
  }

  private resetRetryState(): void {
    this._retryAttempt = 0
    this.clearRetryTimer()
  }

  private enqueue<T>(run: () => Promise<T>): Promise<T> {
    const task = this._flow.then(run, run)
    this._flow = task.then(
      () => undefined,
      () => undefined,
    )
    return task
  }

  private stopDocuments(): Promise<void> {
    const service = this._documentService
    this._documentService = undefined
    this._documentGate = undefined
    if (!service) return this._documentStop
    const stop = service.dispose().catch((err) => {
      log.warn("failed while stopping Document RAG", { workspacePath: this.workspacePath, err })
    })
    const task = Promise.all([this._documentStop, stop]).then(() => {
      if (this._stateManager.getCurrentStatus().activePipeline === "documents") {
        this._stateManager.setActivePipeline(undefined)
        this._stateManager.notify()
      }
    })
    this._documentStop = task
    return task
  }

  private async nextGeneration(stopDocuments = true): Promise<number> {
    const batch = this._batch
    this._generation += 1
    const generation = this._generation
    if (batch) {
      batch.controller.abort(new Error("索引配置已更新"))
      this._orchestrator?.stopWatcher?.()
      this._orchestrator?.cancelIndexing?.()
    }
    if (stopDocuments) this._documentsChanged = false
    if (stopDocuments || batch) await this.stopDocuments()
    await batch?.task
    return generation
  }

  private current(generation: number): boolean {
    return !this._disposed && generation === this._generation
  }

  private waiting(): boolean {
    if (!this.baselinePath || this._baselineStore) return false
    this._stateManager.setSystemState("Standby", BASELINE_PENDING)
    this.scheduleBaselineRetry()
    return true
  }

  private async waitForBaseline(generation: number, trigger: IndexingTelemetryTrigger, reuse = false): Promise<void> {
    await this.resetCodeServices(generation)
    if (!this.current(generation)) return
    this.waiting()
    await this.configureDocuments(trigger, { generation, reuse })
  }

  private async restoreAfterConfigFailure(err: unknown, trigger: IndexingTelemetryTrigger): Promise<void> {
    const message = sanitizeErrorMessage(err instanceof Error ? err.message : String(err))
    const generation = await this.nextGeneration(false)
    if (!this.current(generation)) return
    await this.resetCodeServices(generation)
    if (!this.current(generation)) return
    await this.configureDocuments(trigger, {
      generation,
      reuse: !!this._documentService || !!this._documentGate,
      code: async () => {
        const fallback = await this._serviceFactory?.prepareLastKnownGoodRuntime().catch((cause) => {
          log.warn("last-known-good embedding runtime validation failed", {
            workspacePath: this.workspacePath,
            err: cause,
          })
          return undefined
        })
        const restored = fallback ? await this.restoreLastKnownGood(fallback, generation) : false
        if (!this.current(generation)) return
        const hint = this._configManager?.currentDimensionMode === "fixed" ? " 清空 embedding 维度可恢复自动探测。" : ""
        this._stateManager.upsertNotice({
          id: "embedding-config-unapplied",
          level: "warning",
          message: `Embedding 配置未应用：${message}.${hint}${
            restored ? " 已继续使用已验证的上一版向量索引。" : ""
          }`.replace("..", "."),
          action: "openIndexingOutput",
        })
        this._stateManager.setSystemState(
          restored ? "Indexed" : "Error",
          `Embedding 配置未应用：${message}.${hint}${restored ? " 正在使用已验证的上一版向量索引。" : ""}`.replace(
            "..",
            ".",
          ),
        )
        this._stateManager.setActivePipeline(restored ? undefined : "rag")
      },
    })
  }

  private async restoreLastKnownGood(runtime: PreparedEmbeddingRuntime, generation: number): Promise<boolean> {
    if (!this.current(generation) || !this._serviceFactory || !this._configManager) return false
    if (this.baselinePath) {
      log.info("last-known-good vector fallback skipped for a worktree overlay", {
        workspacePath: this.workspacePath,
        baselinePath: this.baselinePath,
      })
      return false
    }

    const store = this._serviceFactory.createVectorStore(this.workspacePath, runtime.profile)
    try {
      if (!store.openExisting) return false
      await store.openExisting()
      if (!(await store.hasIndexedData())) {
        await store.close?.()
        return false
      }
    } catch (cause) {
      await store.close?.()
      log.info("last-known-good code index is unavailable", {
        workspacePath: this.workspacePath,
        err: cause,
      })
      return false
    }
    if (!this.current(generation)) {
      await store.close?.()
      return false
    }

    this._fallbackStore = store
    this._runtime = runtime
    this._searchService = new CodeIndexSearchService(this._configManager, this._stateManager, runtime.embedder, store, undefined, new ExactCodeSearch(this.workspacePath))

    if (!this._configManager.currentDocuments.enabled || this._documentService) return true
    await (async () => {
      const loaded = await loadIgnoreWithFingerprint(this.workspacePath)
      const documents = this._serviceFactory!.createDocumentVectorStore(runtime.profile)
      try {
        if (!documents.openExisting) return
        await documents.openExisting()
        if (!(await documents.hasIndexedData())) {
          await documents.close?.()
          return
        }
        if (!this.current(generation)) {
          await documents.close?.()
          return
        }
        this._documentService = this._serviceFactory!.createDocumentService(
          loaded.ignore,
          () => this._stateManager.notify(),
          runtime,
          documents,
        )
        this._documentService.setMemoryPressure(this._pressure)
        this._documentGate = {
          ...this._documentService.getStatus(),
          state: "Complete",
          message: "Document RAG 正在使用上一版有效索引。",
          errorCount: this._recentErrors.documents?.length ?? 0,
        }
      } catch (cause) {
        await documents.close?.()
        throw cause
      }
    })().catch((cause) => {
      log.info("last-known-good document index is unavailable", {
        workspacePath: this.workspacePath,
        err: cause,
      })
    })
    return true
  }

  private scheduleBaselineRetry(): void {
    if (!this.baselinePath || this._baselineStore || this._baselineTimer || this._disposed || this._stopped) return
    const generation = this._generation
    this._baselineTimer = setTimeout(() => {
      this._baselineTimer = undefined
      void this.refreshBaseline(generation)
        .catch((err) => {
          log.warn("failed to refresh shared indexing baseline", { workspacePath: this.workspacePath, err })
        })
        .finally(() => {
          if (!this.current(generation) || this._baselineStore) return
          this._baselineDelay = Math.min(this._baselineDelay * 2, BASELINE_SIGNATURE_INTERVAL)
          this.scheduleBaselineRetry()
        })
    }, this._baselineDelay)
    this._baselineTimer.unref?.()
  }

  private clearBaselineRetry(): void {
    if (!this._baselineTimer) return
    clearTimeout(this._baselineTimer)
    this._baselineTimer = undefined
  }

  private resetBaselineRetry(): void {
    this.clearBaselineRetry()
    this._baselineDelay = this._baselineInitialDelay
  }

  private async waitForRetry(delay: number): Promise<void> {
    await new Promise<void>((resolve) => {
      this._retryResolve = resolve
      this._retryTimer = setTimeout(() => {
        this._retryTimer = undefined
        this._retryResolve = undefined
        resolve()
      }, delay)
    })
  }

  private handleTelemetry(event: IndexingTelemetryEvent): void {
    if (event.type === "error") this.recordError(event)
    this._telemetry.fire(event)

    if (event.type === "completed") {
      this.resetRetryState()
      return
    }

    if (event.type !== "error") return
    if (this._disposed || this._stopped) return
    if (event.location !== "orchestrator:startIndexing" && event.location !== "orchestrator:watcher") return
    if (!this.isFeatureEnabled || !this.isFeatureConfigured) return
    // 空间不足时重新初始化会释放仍可查询的旧索引。腾出空间后用户可从原入口重试。
    if (/\b(?:ENOSPC|EDQUOT)\b/.test(event.error)) return
    if (event.pipeline === "rag" && nonRetryableEmbeddingFailure(event.error)) {
      log.info("indexing recovery skipped for non-retryable embedding configuration failure", {
        workspacePath: this.workspacePath,
        location: event.location,
      })
      return
    }
    if (this._retryTask || this._isRecoveringFromError) return

    if (this._retryAttempt >= this._retryMaxAttempts) {
      log.warn("indexing recovery retries exhausted", {
        workspacePath: this.workspacePath,
        attempts: this._retryAttempt,
        maxAttempts: this._retryMaxAttempts,
      })
      return
    }

    void this.recoverFromError(event.trigger ?? "background")
  }

  private recordError(event: Extract<IndexingTelemetryEvent, { type: "error" }>): void {
    const item = {
      time: new Date().toISOString(),
      source: event.source,
      location: event.location,
      message: trimDiagnostic(sanitizeErrorMessage(event.error)),
      ...(event.file ? { file: trimDiagnostic(event.file, MAX_DIAGNOSTIC_FILE_LENGTH) } : {}),
    }
    for (const key of errorPipelines(event)) {
      const list = this._recentErrors[key] ?? []
      list.unshift(item)
      list.splice(MAX_RECENT_ERRORS)
      this._recentErrors[key] = list
    }
  }

  private clearErrors(pipeline: keyof IndexingPipelineRecentErrors): void {
    if (!this._recentErrors[pipeline]?.length) return
    delete this._recentErrors[pipeline]
    this._stateManager.notify()
  }

  private async runRecovery(trigger: IndexingTelemetryTrigger, attempt: number): Promise<void> {
    if (this._disposed) return

    this._isRecoveringFromError = true
    this._retryAttempt = attempt

    log.info("starting indexing error recovery attempt", {
      workspacePath: this.workspacePath,
      attempt,
      maxAttempts: this._retryMaxAttempts,
      trigger,
    })

    if (!this._configManager || !this._cacheManager) {
      log.warn("indexing recovery skipped: manager not initialized", {
        workspacePath: this.workspacePath,
      })
      this._isRecoveringFromError = false
      return
    }

    this._stateManager.setSystemState("Standby", "")

    let generation = this._generation
    try {
      await this._batch?.task
      if (!this.current(generation)) return
      generation = await this.nextGeneration(false)
      if (!this.current(generation)) {
        this._isRecoveringFromError = false
        return
      }
      await this._recreateServices(undefined, generation)
      if (!this.current(generation)) {
        this._isRecoveringFromError = false
        return
      }
      if (this.baselinePath && !this._baselineStore) {
        await this.waitForBaseline(generation, trigger, true)
        this.resetRetryState()
        this._isRecoveringFromError = false
        return
      }
      this.emitStart(trigger)
      const scan = () => this._orchestrator!.startIndexing(trigger)
      await this.configureDocuments(trigger, { code: scan, generation, wait: true, reuse: true })
      if (!this.current(generation)) return
    } catch (err) {
      if (!this.current(generation)) return
      log.error("indexing recovery attempt failed", {
        err,
        attempt,
      })
      this.emitError("manager:recoverFromError", err, trigger, "rag")
      this._stateManager.setSystemState(
        "Error",
        `Failed during recovery: ${err instanceof Error ? err.message : String(err)}`,
      )
    }

    const failed = this._orchestrator?.state === "Error" || this.getCurrentStatus().systemStatus === "Error"
    if (!failed) {
      this.resetRetryState()
      this._isRecoveringFromError = false
      log.info("completed indexing error recovery", {
        workspacePath: this.workspacePath,
        attempt,
      })
      return
    }

    if (attempt >= this._retryMaxAttempts) {
      this._isRecoveringFromError = false
      log.warn("indexing recovery reached max attempts", {
        workspacePath: this.workspacePath,
        attempts: attempt,
        maxAttempts: this._retryMaxAttempts,
      })
      return
    }

    const delay = this._retryInitialDelayMs * Math.pow(2, attempt - 1)
    await this.waitForRetry(delay)
    if (!this.current(generation)) return
    this._isRecoveringFromError = false
    return this.runRecovery(trigger, attempt + 1)
  }

  private assertInitialized() {
    if (!this._configManager || !this._orchestrator || !this._searchService || !this._cacheManager) {
      throw new Error("CodeIndexManager not initialized. Call initialize() first.")
    }
  }

  public get state(): IndexingState {
    if (!this.isFeatureEnabled) return "Standby"
    return this._orchestrator?.state ?? this._stateManager.state
  }

  public get isFeatureEnabled(): boolean {
    return this._configManager?.isFeatureEnabled ?? false
  }

  public get isFeatureConfigured(): boolean {
    return this._configManager?.isFeatureConfigured ?? false
  }

  public get isInitialized(): boolean {
    return !!this._configManager && !!this._orchestrator && !!this._cacheManager
  }

  public getRecentErrors(): IndexingPipelineRecentErrors {
    return {
      codeGraph: this._recentErrors.codeGraph?.slice(),
      rag: this._recentErrors.rag?.slice(),
      documents: this._recentErrors.documents?.slice(),
    }
  }

  public setMemoryPressure(pressure: IndexingPressure): void {
    this._pressure = pressure
    this._orchestrator?.setMemoryPressure(pressure)
    this._documentService?.setMemoryPressure(pressure)
  }

  private async ensureCache(): Promise<CacheManager | undefined> {
    if (this._cacheManager) return this._cacheManager
    log.info("initializing indexing cache", { cacheDirectory: this.cacheDirectory })
    this._cacheManager = new CacheManager(this.cacheDirectory, this.workspacePath)
    await this._cacheManager.initialize()
    if (this._disposed) return
    log.info("indexing cache initialized", { cacheDirectory: this.cacheDirectory })
    return this._cacheManager
  }

  public initialize(input: IndexingConfigInput): Promise<{ requiresRestart: boolean }> {
    const revision = this._cancellation
    return this.enqueue(() =>
      revision === this._cancellation ? this.init(input) : Promise.resolve({ requiresRestart: false }),
    )
  }

  private async init(input: IndexingConfigInput): Promise<{ requiresRestart: boolean }> {
    if (this._disposed) return { requiresRestart: false }
    this._stopped = false
    const revision = this._cancellation

    if (!this._configManager) {
      this._configManager = new CodeIndexConfigManager(input)
      log.info("created indexing config manager", { workspacePath: this.workspacePath })
    }

    const documents = JSON.stringify(this._configManager.currentDocuments)
    const { requiresRestart, requiresServiceRecreation, requiresIndexRebuild } =
      this._configManager.loadConfiguration(input)
    log.info("loaded indexing configuration", {
      workspacePath: this.workspacePath,
      featureEnabled: this.isFeatureEnabled,
      featureConfigured: this.isFeatureConfigured,
      requiresRestart,
      requiresServiceRecreation,
      requiresIndexRebuild,
      provider: this._configManager.currentEmbedderProvider,
      vectorStore: this._configManager.getConfig().vectorStoreProvider,
    })

    if (!this.workspacePath) {
      log.info("indexing unavailable: no workspace path")
      this._stateManager.setSystemState("Standby", "No workspace folder open")
      return { requiresRestart }
    }

    if (this._batch && this.current(this._batch.generation) && !requiresServiceRecreation) {
      if (documents !== JSON.stringify(this._configManager.currentDocuments)) this._documentsChanged = true
      return { requiresRestart }
    }
    await this.ensureCache()
    if (this._disposed || revision !== this._cancellation) return { requiresRestart }

    if (!this.isFeatureEnabled || !this.isFeatureConfigured) {
      const generation = await this.nextGeneration()
      if (!this.current(generation)) return { requiresRestart }
      await this.disableRag(generation)
      return { requiresRestart }
    }

    const needsServiceRecreation = !this._orchestrator || requiresServiceRecreation || Boolean(this._fallbackStore)
    log.info("evaluated indexing service lifecycle", {
      needsServiceRecreation,
      requiresRestart,
      requiresServiceRecreation,
      requiresIndexRebuild,
      hasServiceFactory: !!this._serviceFactory,
    })

    if (needsServiceRecreation) {
      const generation = await this.nextGeneration()
      if (!this.current(generation)) return { requiresRestart }
      try {
        log.info("recreating indexing services", { workspacePath: this.workspacePath })
        // 主项目尚未落盘时，等待共享索引，避免重复创建向量运行时。
        if (this.baselinePath && !(await new CacheManager(this.storage?.baselineRoot ?? this.cacheDirectory, this.baselinePath).stamp())) {
          await this.waitForBaseline(generation, "background")
          return { requiresRestart }
        }
        await this._recreateServices(undefined, generation)
        if (!this.current(generation)) {
          this._orchestrator?.cancelIndexing()
          return { requiresRestart }
        }
        log.info("indexing services recreated", { workspacePath: this.workspacePath })
        if (this.baselinePath && !this._baselineStore) {
          await this.waitForBaseline(generation, "background")
          return { requiresRestart }
        }
        this.emitStart("background")
        const scan = () => this._orchestrator?.startIndexing("background")
        await this.configureDocuments("background", { code: scan, generation })
        return { requiresRestart }
      } catch (err) {
        if (!this.current(generation)) return { requiresRestart }
        log.error("failed to recreate services", { err })
        this.emitError("manager:initialize", err, "background", "rag")
        await this.restoreAfterConfigFailure(err, "background")
        return { requiresRestart }
      }
    }

    if (this.waiting()) return { requiresRestart }

    const shouldStartOrRestart =
      requiresServiceRecreation ||
      this._orchestrator?.state === "Standby" ||
      this._orchestrator?.state === "Error" ||
      (needsServiceRecreation && (!this._orchestrator || this._orchestrator.state !== "Indexing"))

    if (shouldStartOrRestart && !this._disposed) {
      const generation = await this.nextGeneration()
      if (!this.current(generation)) return { requiresRestart }
      log.info("starting background indexing", {
        workspacePath: this.workspacePath,
        requiresRestart,
        orchestratorState: this._orchestrator?.state,
      })
      this.emitStart("background")
      // Fire and forget — indexing is a long-running background process
      const scan = () => this._orchestrator?.startIndexing("background") ?? Promise.resolve()
      await this.configureDocuments("background", { code: scan, generation })
      return { requiresRestart }
    }

    if (this._orchestrator?.state === "Indexing") {
      const generation = await this.nextGeneration()
      if (!this.current(generation)) return { requiresRestart }
      const scan = () => this._orchestrator?.startIndexing("background")
      await this.configureDocuments("background", { code: scan, generation })
      return { requiresRestart }
    }

    await this.configureDocuments("background")
    return { requiresRestart }
  }

  public startIndexing(): Promise<void> {
    if (this._start) return this._start
    if (this._batch && this.current(this._batch.generation)) return this._batch.task
    const revision = this._cancellation
    const task = this.enqueue(() => (revision === this._cancellation ? this.start() : Promise.resolve()))
      .then(() => this._retryTask ?? this._batch?.task)
      .finally(() => {
        if (this._start === task) this._start = undefined
      })
    this._start = task
    return task
  }

  private async start(): Promise<void> {
    if (this._disposed) return
    this._stopped = false
    const revision = this._cancellation

    if (!this.isFeatureEnabled || !this.isFeatureConfigured) return
    await this.refresh()
    if (this._disposed || revision !== this._cancellation) return
    if (this.waiting()) return

    log.info("manual indexing start requested", { workspacePath: this.workspacePath })

    const currentStatus = this.getCurrentStatus()
    if (currentStatus.systemStatus === "Error") {
      log.info("recovering from indexing error state before restart", {
        workspacePath: this.workspacePath,
        message: currentStatus.message,
      })
      this.resetRetryState()
      void this.recoverFromError("manual")
      return
    }

    if (!this._orchestrator) return

    this.assertInitialized()
    this.emitStart("manual")
    log.info("delegating manual indexing start to orchestrator", { workspacePath: this.workspacePath })
    const generation = await this.nextGeneration()
    if (!this.current(generation)) return
    const scan = () => this._orchestrator!.startIndexing("manual")
    await this.configureDocuments("manual", { code: scan, generation })
  }

  public stopWatcher(): void {
    this._orchestrator?.stopWatcher()
  }

  public cancelIndexing(): void {
    this._batch?.controller.abort(new Error("索引已取消"))
    this._stopped = true
    this._cancellation += 1
    this._start = undefined
    this._generation += 1
    this._documentsChanged = false
    this.clearRetryTimer()
    this.clearBaselineRetry()
    void this.stopDocuments()
    this._orchestrator?.stopWatcher()
    this._orchestrator?.cancelIndexing()
  }

  public updateBatchSegmentThreshold(newThreshold: number): void {
    this._orchestrator?.updateBatchSegmentThreshold(newThreshold)
  }

  public async recoverFromError(trigger: IndexingTelemetryTrigger = "background"): Promise<void> {
    if (this._disposed) return
    if (this._stopped && trigger !== "manual") return
    if (trigger === "manual") this._stopped = false
    if (this._retryTask) {
      await this._retryTask
      return
    }

    const generation = this._generation
    const task = this._flow
      .then(() => (this.current(generation) ? this.recover(trigger) : Promise.resolve()))
      .finally(() => {
        this._retryTask = undefined
        this._isRecoveringFromError = false
        this.clearRetryTimer()
      })
    this._retryTask = task
    await task
  }

  private async recover(trigger: IndexingTelemetryTrigger): Promise<void> {
    const attempt = this._retryAttempt + 1
    if (attempt > this._retryMaxAttempts) {
      log.warn("indexing recovery skipped: retry budget exhausted", {
        workspacePath: this.workspacePath,
        attempts: this._retryAttempt,
        maxAttempts: this._retryMaxAttempts,
      })
      return
    }
    await this.runRecovery(trigger, attempt)
  }

  public async dispose(): Promise<void> {
    if (this._disposed) return
    this._disposed = true
    this._batch?.controller.abort(new Error("索引实例正在退出"))
    this._cancellation += 1
    this._generation += 1
    this.clearRetryTimer()
    this.clearBaselineRetry()
    this._retryTask = undefined
    const results = await Promise.allSettled([
      this._batch?.task,
      this._orchestrator?.shutdown?.(),
      this._baselineStore?.close?.(),
      this._fallbackStore?.close?.(),
      this.stopDocuments(),
    ])
    this._stateManager.dispose()
    this._telemetry.dispose()
    const errors = results.filter((result): result is PromiseRejectedResult => result.status === "rejected").map((result) => result.reason)
    if (errors.length) throw new AggregateError(errors, "索引资源释放失败")
  }

  /** 固定已提交的数据供迁移期间的查询使用。 */
  public async freezeStorage(): Promise<PreparedEmbeddingRuntime | undefined> {
    this._stopped = true
    this.clearRetryTimer()
    this.clearBaselineRetry()
    await this._flow
    await this._batch?.task
    await this._baselineRefresh
    await this._orchestrator?.freezeStorage()
    await this._documentService?.freezeStorage()
    await this.checkpoint()
    return this._runtime
  }

  public async verifyRelocation(previous: CodeIndexManager): Promise<void> {
    await this._batch?.task
    const current = this.getCurrentStatus()
    const original = previous.getCurrentStatus()
    if (current.systemStatus === "Error" || (original.systemStatus === "Indexed" && current.systemStatus !== "Indexed")) {
      throw new Error(current.message || "目标索引尚未就绪")
    }
    if (previous.getDocumentStatus().state === "Complete" && this.getDocumentStatus().state !== "Complete") {
      throw new Error("目标文档索引尚未就绪")
    }
  }

  public checkpoint(): Promise<void> {
    return this._cacheManager?.checkpoint(true) ?? Promise.resolve()
  }

  public clearIndexData(): Promise<void> {
    const revision = this._cancellation
    return this.enqueue(() => (revision === this._cancellation ? this.clear() : Promise.resolve())).then(
      () => this._batch?.task,
    )
  }

  private async clear(): Promise<void> {
    if (!this._orchestrator || !this._cacheManager) return
    this._stopped = false
    const generation = await this.nextGeneration()
    if (!this.current(generation)) return
    await this._orchestrator!.clearIndexData()
    await this._cacheManager!.clearCacheFile()
    if (!this.current(generation)) return
    const scan = () => this._orchestrator?.startIndexing("manual")
    await this.configureDocuments("manual", { code: scan, force: true, generation })
  }

  public clearErrorState(): void {
    this._stateManager.setSystemState("Standby", "")
  }

  public getCurrentStatus() {
    const status = this._stateManager.getCurrentStatus()
    return { ...status, workspacePath: this.workspacePath, codePending: this._batch?.code === true }
  }

  public getCodeGraphStatus(): CodeGraphSidecarStatus {
    return disabledCodeGraphSidecarStatus({
      workspacePath: this.workspacePath,
      reason: "code-graph-retired",
    })
  }

  public getDocumentStatus(): DocumentIndexStatus {
    if (this._documentGate) return this._documentGate
    if (this._documentService) return this._documentService.getStatus()
    if (!this._configManager) return documentDisabled("Document RAG is not initialized.")
    const cfg = this._configManager.currentDocuments
    if (!cfg.enabled) return documentDisabled("Document RAG disabled.")
    if (!this.isFeatureEnabled) return documentDisabled("Document RAG disabled because Code RAG is disabled.")
    if (!this.isFeatureConfigured) return documentStandby("Document RAG blocked: embeddings are not configured.")
    return documentStandby("Document RAG starting.")
  }

  public getDocumentDiagnosticReport(runId?: string): Promise<DocumentDiagnosticReport | undefined> {
    return this._documentService?.getDiagnosticReport(runId) ?? Promise.resolve(undefined)
  }

  public async searchIndex(query: string, directoryPrefix?: string): Promise<VectorStoreSearchResult[]> {
    if (!this.isFeatureEnabled || !this.isFeatureConfigured) return []
    await this.refreshBaseline()
    if (this.waiting()) return []
    if (!this._searchService) return []
    return this._searchService.searchIndex(query, directoryPrefix)
  }

  public async searchDocuments(query: string, options: DocumentSearchOptions = {}): Promise<DocumentSearchResult[]> {
    if (!this._documentService) return []
    return this._documentService.search(query, options)
  }

  public rebuildDocuments(): Promise<void> {
    const revision = this._cancellation
    return this.enqueue(() => (revision === this._cancellation ? this.rebuild() : Promise.resolve())).then(
      () => this._batch?.task,
    )
  }

  private async rebuild(): Promise<void> {
    this._stopped = false
    if (this._batch && this.current(this._batch.generation)) {
      this._documentsChanged = true
      return
    }
    const generation = await this.nextGeneration()
    if (!this.current(generation)) return
    await this.configureDocuments("manual", { force: true, generation })
  }

  public async queryEvidence(query: string, options: CodeGraphEvidenceQueryOptions = {}): Promise<QueryEvidenceResult> {
    return CodeIndexAnalysisService.createStub(query, options, "code-graph-retired")
  }

  private async disableRag(generation: number): Promise<void> {
    await this.resetCodeServices(generation)
    if (!this.current(generation)) return
    this._stateManager.setSystemState(
      "Standby",
      this.isFeatureEnabled ? "RAG indexing not configured." : "RAG indexing disabled.",
    )
    await this.configureDocuments("background", { generation })
  }

  private async resetCodeServices(generation: number): Promise<void> {
    const previous = this._orchestrator
    previous?.stopWatcher()
    await Promise.all([
      previous?.shutdown?.(),
      this._baselineStore?.close?.(),
      this._fallbackStore?.close?.(),
    ])
    if (!this.current(generation)) return

    this._serviceFactory = undefined
    this._runtime = undefined
    this._orchestrator = undefined
    this._searchService = undefined
    this._baselineStore = undefined
    this._fallbackStore = undefined
    this._baselineSignature = undefined
    this._baselineStamp = undefined
    this._overlay = undefined
    this._stateManager.setActivePipeline(undefined)
    this._stateManager.setSystemState("Standby", "")

    if (!this.isFeatureEnabled || !this.isFeatureConfigured) return
    const loaded = await loadIgnoreWithFingerprint(this.workspacePath)
    if (!this.current(generation)) return
    this._serviceFactory = new CodeIndexServiceFactory(
      this._configManager!,
      this.workspacePath,
      this._cacheManager!,
      this.cacheDirectory,
      loaded.fingerprint,
      (event) => this.handleTelemetry(event),
      undefined,
      undefined,
      this.storage?.identity,
    )
  }

  private refreshBaseline(generation = this._generation): Promise<void> {
    return this.enqueue(() => (this.current(generation) ? this.refresh() : Promise.resolve()))
  }

  private async refresh(): Promise<void> {
    if (!this.baselinePath || this._disposed || this._stopped || !this.isFeatureEnabled || !this.isFeatureConfigured) return
    const revision = this._cancellation
    if (this._batch && this.current(this._batch.generation)) return
    if (this._baselineRefresh) return this._baselineRefresh
    const now = Date.now()
    if (now - this._baselineChecked < BASELINE_CHECK_INTERVAL) return
    this._baselineChecked = now
    const baselinePath = this.baselinePath

    const task = (async () => {
      const cache = new CacheManager(this.storage?.baselineRoot ?? this.cacheDirectory, baselinePath)
      const stamp = await cache.stamp()
      if (!stamp) { this.waiting(); return }
      const force = now - this._baselineSigned >= BASELINE_SIGNATURE_INTERVAL
      if (!force && stamp === this._baselineStamp) return

      await cache.initialize()
      const signature = cache.signature()
      this._baselineStamp = stamp
      this._baselineSigned = now
      if (signature + ":current" === this._baselineSignature && this._baselineStore) return

      const runtime = this._runtime ?? (this._serviceFactory!.usesAdaptiveEmbedding() ? await this._serviceFactory!.prepareEmbeddingRuntime() : undefined)
      const baseline = await this.createBaseline(this._serviceFactory!, runtime)
      if (this._disposed || revision !== this._cancellation) {
        await baseline?.store?.close?.()
        return
      }
      this._baselineStamp = baseline?.stamp ?? stamp
      this._baselineSigned = now
      if (!baseline?.store) {
        if (!this._baselineStore) this._baselineSignature = signature
        this.waiting()
        return
      }
      if (baseline.signature === this._baselineSignature && this._baselineStore) return

      this.resetBaselineRetry()
      log.info("shared indexing baseline changed; rebuilding worktree delta", {
        workspacePath: this.workspacePath,
        baselinePath,
      })
      const generation = await this.nextGeneration(false)
      if (!this.current(generation)) return
      await this._recreateServices(baseline, generation, runtime)
      if (!this.current(generation)) return
      this.emitStart("background")
      const scan = () => this._orchestrator?.startIndexing("background")
      await this.configureDocuments("background", { code: scan, generation, reuse: true })
    })().finally(() => {
      this._baselineRefresh = undefined
    })
    this._baselineRefresh = task
    return task
  }

  private async createBaseline(
    factory: CodeIndexServiceFactory,
    runtime?: PreparedEmbeddingRuntime,
  ): Promise<Baseline | undefined> {
    if (!this.baselinePath) return

    const cache = new CacheManager(this.storage?.baselineRoot ?? this.cacheDirectory, this.baselinePath)
    await cache.initialize()
    const signature = cache.signature()
    const stamp = await cache.stamp()
    const hashes = new Map<string, string>()
    const current = cache.hasCurrentChunks()
    for (const [filePath, hash] of Object.entries(current ? cache.getAllHashes() : {})) {
      const rel = path.relative(this.baselinePath, filePath)
      if (!rel || rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) continue
      hashes.set(rel.replaceAll("\\", "/"), hash)
    }

    const store = factory.createVectorStore(this.baselinePath, runtime?.profile, this.storage?.baselineRoot)
    try {
      if (!store.openExisting) throw new Error("The configured vector store cannot open a shared baseline")
      // Validate compatibility without keeping every worktree baseline connection open.
      await store.openExisting()
      const reusable = current && store.isContentCurrent?.() !== false
      if (!reusable) hashes.clear()
      await store.close?.()
      return {
        store,
        signature: signature + (reusable ? ":current" : ":legacy"),
        stamp,
        overlay: new WorktreeOverlay(this.workspacePath, this.baselinePath, hashes),
      }
    } catch (err) {
      await store.close?.()
      log.info("shared indexing baseline is unavailable; waiting for the primary worktree index", {
        workspacePath: this.workspacePath,
        baselinePath: this.baselinePath,
        err,
      })
      return { signature, stamp }
    }
  }

  private async _recreateServices(prepared?: Baseline, generation = this._generation, preparedRuntime?: PreparedEmbeddingRuntime): Promise<void> {
    log.info("starting indexing service recreation", { workspacePath: this.workspacePath })
    const previous = this._orchestrator
    const store = this._baselineStore
    const fallback = this._fallbackStore

    const loaded = await loadIgnoreWithFingerprint(this.workspacePath)
    const ignoreInstance = loaded.ignore
    const factory = new CodeIndexServiceFactory(
      this._configManager!,
      this.workspacePath,
      this._cacheManager!,
      this.cacheDirectory,
      loaded.fingerprint,
      (event) => this.handleTelemetry(event),
      undefined,
      undefined,
      this.storage?.identity,
    )
    const config = this._configManager!.getConfig()
    const runtime = preparedRuntime ?? this.storage?.runtime ?? (factory.usesAdaptiveEmbedding() ? await factory.prepareEmbeddingRuntime() : undefined)
    if (this.storage) this.storage.runtime = undefined
    const baseline = prepared ?? (await this.createBaseline(factory, runtime))
    const { embedder, vectorStore, parser, scanner, fileWatcher, ragMeta } = factory.createServices(
      this._cacheManager!,
      ignoreInstance,
      runtime,
    )
    fileWatcher.setOverlay?.(baseline?.overlay)
    log.info("created indexing services", {
      workspacePath: this.workspacePath,
      provider: embedder.embedderInfo.name,
      vectorStore: config.vectorStoreProvider,
      model: config.modelId ?? "default",
    })

    let validated = runtime !== undefined
    try {
      if (previous && !validated) {
        log.info("validating replacement embedder before service swap", {
          workspacePath: this.workspacePath,
          provider: embedder.embedderInfo.name,
        })
        const result = await factory.validateEmbedder(embedder)
        if (!result.valid) {
          const model = config.modelId ?? "default"
          const dimension = config.modelDimension ?? "default"
          throw new Error(
            `Embedder validation failed (provider=${embedder.embedderInfo.name}, model=${model}, dimensions=${dimension}): ${
              result.error || "configuration validation returned no error message"
            }`,
          )
        }
        validated = true
        this.clearErrors("rag")
      }
    } catch (error) {
      await parser.dispose?.()
      await vectorStore.close?.()
      await baseline?.store?.close?.()
      throw error
    }

    const orchestrator = new CodeIndexOrchestrator(
      this._configManager!,
      this._stateManager,
      this.workspacePath,
      this._cacheManager!,
      vectorStore,
      scanner,
      fileWatcher,
      this.cacheDirectory,
      ragMeta,
      (event) => this.handleTelemetry(event),
      baseline?.overlay,
      async () => {
        if (validated) return
        log.info("validating embedder configuration at RAG boundary", {
          workspacePath: this.workspacePath,
          provider: embedder.embedderInfo.name,
        })
        const result = await factory.validateEmbedder(embedder)
        if (!result.valid) {
          const model = config.modelId ?? "default"
          const dimension = config.modelDimension ?? "default"
          throw new Error(
            `Embedder validation failed (provider=${embedder.embedderInfo.name}, model=${model}, dimensions=${dimension}): ${
              result.error || "configuration validation returned no error message"
            }`,
          )
        }
        validated = true
        this.clearErrors("rag")
      },
      parser,
      async () => {
        await this._batch?.task
        if (this._disposed || this._orchestrator !== orchestrator) return
        await this.startIndexing()
      },
    )
    const search = new CodeIndexSearchService(
      this._configManager!,
      this._stateManager,
      embedder,
      vectorStore,
      baseline?.store && baseline.overlay ? { store: baseline.store, overlay: baseline.overlay } : undefined,
      new ExactCodeSearch(this.workspacePath, ignoreInstance),
    )
    orchestrator.setMemoryPressure(this._pressure)

    previous?.stopWatcher()
    try {
      await previous?.shutdown?.()
      await store?.close?.()
      await fallback?.close?.()
    } catch (err) {
      await orchestrator.shutdown()
      await baseline?.store?.close?.()
      throw err
    }
    if (!this.current(generation)) {
      await orchestrator.shutdown()
      await baseline?.store?.close?.()
      if (this._orchestrator === previous) this._orchestrator = undefined
      this._serviceFactory = undefined
      this._searchService = undefined
      if (this._baselineStore === store) this._baselineStore = undefined
      if (this._fallbackStore === fallback) this._fallbackStore = undefined
      return
    }

    this._serviceFactory = factory
    this._runtime = runtime
    if (runtime) this.clearErrors("rag")
    this._orchestrator = orchestrator
    this._searchService = search
    this._baselineStore = baseline?.store
    this._fallbackStore = undefined
    this._baselineSignature = baseline?.signature
    this._baselineStamp = baseline?.stamp
    this._baselineSigned = Date.now()
    this._overlay = baseline?.overlay
    this._stateManager.setSystemState("Standby", "")
    log.info("indexing services are ready", { workspacePath: this.workspacePath })
  }

  private async configureDocuments(
    trigger: IndexingTelemetryTrigger,
    opts: {
      start?: boolean
      force?: boolean
      code?: () => Promise<IndexingRunOutcome | void> | undefined
      generation?: number
      wait?: boolean
      reuse?: boolean
    } = {},
  ): Promise<void> {
    const generation = opts.generation ?? (await this.nextGeneration())
    if (!this.current(generation)) return
    const run = async () => {
      if (!this.current(generation)) return
      const resume = opts.code ? this._orchestrator?.deferForDocuments?.(trigger) : undefined
      if (opts.reuse) this._documentService?.setRefreshPaused(true)
      const active = this._stateManager.getCurrentStatus()
      const owns = !!opts.code || active.systemStatus !== "Indexing"
      if (owns && !opts.reuse) this._stateManager.setActivePipeline("documents")
      try {
        if (!opts.reuse) {
          try {
            await this.prepareDocuments(trigger, generation, opts)
          } catch (err) {
            if (!this.current(generation)) return
            log.error("文档索引失败，继续后续代码阶段", { err })
            const message = sanitizeErrorMessage(err instanceof Error ? err.message : String(err))
            const meta = this.getTelemetryMeta()
            if (meta)
              this.handleTelemetry({
                ...meta,
                type: "error",
                source: "scan",
                location: "documents:start",
                error: message,
                trigger,
                pipeline: "documents",
              })
            this._documentGate = documentError(message)
          }
        }
        if (!this.current(generation)) return
        if (owns) this._stateManager.setActivePipeline(undefined)
        this._stateManager.notify()
        await opts.code?.()
        if (this.current(generation) && this._batch?.generation === generation) this._batch.code = false
        while (this.current(generation) && this._documentsChanged) {
          this._documentsChanged = false
          try {
            await this.prepareDocuments(trigger, generation, { force: true })
          } catch (err) {
            if (!this.current(generation)) return
            log.error("延后应用文档配置失败", { err })
            this._documentGate = documentError(sanitizeErrorMessage(err instanceof Error ? err.message : String(err)))
          }
        }
      } finally {
        if (this.current(generation)) {
          resume?.()
          this._documentService?.setRefreshPaused(false)
          if (this._stateManager.getCurrentStatus().activePipeline === "documents") {
            this._stateManager.setActivePipeline(undefined)
          }
          this._stateManager.notify()
        }
      }
    }
    const controller = new AbortController()
    this.admission?.activity(true)
    const task = (this.admission ? this.admission.run(run, controller.signal) : run())
      .catch((err) => {
        if (!this.current(generation)) return
        log.error("代码索引调度失败", { err })
        this.emitError("manager:sequence", err, trigger, "rag")
        this._stateManager.setSystemState(
          "Error",
          sanitizeErrorMessage(err instanceof Error ? err.message : String(err)),
        )
        this._stateManager.setActivePipeline("rag")
      })
      .finally(() => {
        if (this._batch?.task === task) this._batch = undefined
        this.admission?.activity(!!this._batch)
      })
    this._batch = { generation, code: !!opts.code, task, controller }
    if (opts.wait) await task
  }

  private async prepareDocuments(
    trigger: IndexingTelemetryTrigger,
    generation: number,
    opts: { start?: boolean; force?: boolean; code?: unknown },
  ): Promise<void> {
    if (!this._configManager) return
    const cfg = this._configManager.currentDocuments
    if (!cfg) return
    if (!cfg.enabled || !this.isFeatureEnabled) {
      await this.stopDocuments()
      if (!this.current(generation)) return
      this._documentGate = cfg.enabled
        ? documentDisabled("Document RAG disabled because Code RAG is disabled.")
        : undefined
      this._stateManager.notify()
      return
    }

    await this.ensureCache()
    if (!this.current(generation)) return
    if (!this.isFeatureConfigured) {
      await this.stopDocuments()
      if (!this.current(generation)) return
      this._documentGate = documentStandby("Document RAG blocked: embeddings are not configured.")
      this._stateManager.notify()
      return
    }

    const loaded = await loadIgnoreWithFingerprint(this.workspacePath)
    if (!this.current(generation)) return
    const factory = new CodeIndexServiceFactory(
      this._configManager,
      this.workspacePath,
      this._cacheManager!,
      this.cacheDirectory,
      loaded.fingerprint,
      (event) => this.handleTelemetry(event),
      undefined,
      undefined,
      this.storage?.identity,
    )
    const runtime =
      this._runtime ?? (factory.usesAdaptiveEmbedding() ? await factory.prepareEmbeddingRuntime() : undefined)
    if (!this.current(generation)) return
    const next = factory.createDocumentService(loaded.ignore, () => this._stateManager.notify(), runtime)
    next.setMemoryPressure(this._pressure)
    next.setRefreshPaused(!!opts.code)
    await this.stopDocuments()
    if (!this.current(generation)) {
      await next.dispose()
      return
    }
    this._documentService = next
    this._documentGate = undefined
    this._stateManager.notify()
    if (opts.start === false) return
    if (opts.code || this._stateManager.getCurrentStatus().systemStatus !== "Indexing") {
      this._stateManager.setActivePipeline("documents")
    }
    await next.start(trigger, opts.force === true)
  }

  public handleSettingsChange(input: IndexingConfigInput): Promise<void> {
    const revision = this._cancellation
    void this.enqueue(() => (revision === this._cancellation ? this.settings(input) : Promise.resolve())).catch(
      (err) => {
        log.error("后台应用索引配置失败", { err })
      },
    )
    return Promise.resolve()
  }

  private async settings(input: IndexingConfigInput): Promise<void> {
    if (!this._configManager) return
    this._stopped = false

    this.resetBaselineRetry()
    const documents = JSON.stringify(this._configManager.currentDocuments)
    const { requiresRestart, requiresServiceRecreation, requiresIndexRebuild } =
      this._configManager.loadConfiguration(input)
    const documentsChanged = documents !== JSON.stringify(this._configManager.currentDocuments)
    log.info("processed indexing settings change", {
      workspacePath: this.workspacePath,
      featureEnabled: this.isFeatureEnabled,
      featureConfigured: this.isFeatureConfigured,
      requiresRestart,
      requiresServiceRecreation,
      requiresIndexRebuild,
      documentsChanged,
    })

    if (!requiresServiceRecreation && !documentsChanged) {
      log.info("indexing settings change does not require a lifecycle update", {
        workspacePath: this.workspacePath,
      })
      return
    }

    if (!requiresServiceRecreation && documentsChanged) {
      if (this._batch && this.current(this._batch.generation)) {
        this._documentsChanged = true
        if (!this._configManager.currentDocuments.enabled) await this.stopDocuments()
        return
      }
      const generation = await this.nextGeneration()
      if (!this.current(generation)) return
      await this.configureDocuments("background", { force: true, generation })
      return
    }

    if (!this.isFeatureEnabled || !this.isFeatureConfigured) {
      const generation = await this.nextGeneration()
      if (!this.current(generation)) return
      await this.ensureCache()
      if (!this.current(generation)) return
      await this.disableRag(generation)
      return
    }

    if (requiresServiceRecreation && this.isFeatureEnabled && this.isFeatureConfigured) {
      const generation = await this.nextGeneration(false)
      if (!this.current(generation)) return
      try {
        if (!this._cacheManager) {
          this._cacheManager = new CacheManager(this.cacheDirectory, this.workspacePath)
          await this._cacheManager.initialize()
        }
        log.info("recreating RAG services for indexing settings change", { workspacePath: this.workspacePath })
        await this._recreateServices(undefined, generation)
        if (!this.current(generation)) return
        if (this.baselinePath && !this._baselineStore) {
          await this.waitForBaseline(generation, "background")
          return
        }
        this.emitStart("background")
        const scan = () => this._orchestrator?.startIndexing("background")
        await this.configureDocuments("background", {
          force: requiresIndexRebuild || documentsChanged,
          code: scan,
          generation,
        })
      } catch (err) {
        if (!this.current(generation)) return
        log.error("failed to recreate services on settings change", { err })
        this.emitError("manager:settings", err, "background", "rag")
        if (this._orchestrator && this._searchService) {
          const message = sanitizeErrorMessage(err instanceof Error ? err.message : String(err))
          this._stateManager.upsertNotice({
            id: "embedding-config-unapplied",
            level: "warning",
            message: `Embedding 配置未应用：${message}。已继续使用上一版有效索引。`,
            action: "openIndexingOutput",
          })
          this._stateManager.setSystemState(
            "Indexed",
            `Embedding 配置未应用：${message}。正在使用已验证的上一版向量索引。`,
          )
          this._stateManager.setActivePipeline(undefined)
          return
        }
        await this.restoreAfterConfigFailure(err, "background")
      }
      return
    }
  }
}

function trimDiagnostic(message: string, max = MAX_DIAGNOSTIC_MESSAGE_LENGTH): string {
  const text = message.replace(/\s+/g, " ").trim()
  if (text.length <= max) return text
  return `${text.slice(0, max - 3)}...`
}

function nonRetryableEmbeddingFailure(message: string): boolean {
  return (
    /authentication failed/i.test(message) ||
    /HTTP 40[134]\b/i.test(message) ||
    /embedding service rejected the request \(HTTP 40[134]\)/i.test(message)
  )
}

function errorPipelines(
  event: Extract<IndexingTelemetryEvent, { type: "error" }>,
): Array<keyof IndexingPipelineRecentErrors> {
  if (event.pipeline) return [event.pipeline]
  const location = event.location.toLowerCase()
  if (location.includes("document")) return ["documents"]
  if (location.includes("graph") || location.includes("posting")) return ["codeGraph"]
  if (
    location.includes("batch") ||
    location.includes("upsert") ||
    location.includes("vector") ||
    location.includes("lancedb")
  ) {
    return ["rag"]
  }
  return ["codeGraph", "rag"]
}

function documentDisabled(message: string): DocumentIndexStatus {
  return {
    state: "Disabled",
    message,
    processedFiles: 0,
    totalFiles: 0,
    percent: 0,
    detail: message,
    errorCount: 0,
    staleCount: 0,
    skippedCount: 0,
  }
}

function documentStandby(message: string): DocumentIndexStatus {
  return {
    ...documentDisabled(message),
    state: "Standby",
  }
}

function documentError(message: string): DocumentIndexStatus {
  return {
    ...documentDisabled(message),
    state: "Error",
    errorCount: 1,
  }
}
