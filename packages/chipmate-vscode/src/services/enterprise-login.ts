import { cancellable, pause, LOGIN_WAIT_MS, LoginRecoveryError } from "@opencode-ai/core/chipmate/login-recovery"
import { join } from "node:path"
import { EnterprisePresence } from "./enterprise-presence"
import { AiStatistics } from "./ai-statistics"
import type { AiStatisticsState } from "@opencode-ai/core/chipmate/ai-record"
import * as vscode from "vscode"
import { MarketplaceLoginError, MarketplaceReauthenticationRequired, renewalAt, sharedMarketplaceAuth } from "./marketplace/auth"
import type { EnterpriseDeviceAuthorization, EnterpriseLoginPhase } from "../shared/enterprise-auth"
import { editorAccount } from "@opencode-ai/core/chipmate/editor-service"
import { resolveChipmateServer } from "./chipmate-server"
import { AiRelay } from "./ai-relay"
import { relayFetch } from "@opencode-ai/core/chipmate/ai-relay"
import { diagnostic } from "./diagnostics/record"

export type LoginState = {
  authenticated: boolean
  authenticating?: boolean
  name?: string
  error?: string
  expired?: boolean
  phase?: EnterpriseLoginPhase
  accountScope?: string
  loggedOut?: boolean
  requestId?: string
  reauthenticate?: boolean
  device?: EnterpriseDeviceAuthorization
  statistics?: AiStatisticsState
}
let current: EnterpriseLogin | undefined
export function registerEnterpriseCommand<Args extends unknown[], Result>(
  name: string,
  callback: (...args: Args) => Result,
  receiver?: unknown,
) {
  return vscode.commands.registerCommand(name, async (...args: Args) => {
    if (
      !/(?:settings|Settings|openInTab|returnToSidebar|agentManagerOpen|plusButtonClicked|historyButtonClicked|profileButtonClicked|marketplaceButtonClicked|appearance\.)/u.test(
        name,
      )
    )
      await requireEnterpriseLogin()
    return callback.apply(receiver, args)
  })
}
export function enterpriseLogin() {
  return current
}
export async function requireEnterpriseLogin() {
  if (current) await current.require()
}
export function enterpriseFetch(input: RequestInfo | URL, init?: RequestInit) {
  if (!current) return fetch(input, init)
  const env = current.relay.environment()
  return relayFetch(fetch, { url: env.CHIPMATE_AI_RELAY_URL, key: env.CHIPMATE_AI_RELAY_KEY }, "extension")(input, init)
}
export async function initializeEnterpriseLogin(context: vscode.ExtensionContext) {
  current = new EnterpriseLogin(context)
  await current.start()
  context.subscriptions.push(current)
  return current
}
class EnterpriseLogin {
  private readonly auth
  private state: LoginState = { authenticated: false, phase: "checking" }
  private readonly changed = new vscode.EventEmitter<LoginState>()
  readonly onDidChange = this.changed.event
  private readonly credentialsChanged = new vscode.EventEmitter<void>()
  readonly onCredentialsChanged = this.credentialsChanged.event
  private lifetime = new AbortController()
  private recovery?: Promise<NonNullable<EnterpriseLogin["verified"]>>
  readonly relay: AiRelay
  readonly statistics: AiStatistics
  private readonly presence = new EnterprisePresence()
  private verified?: {
    token: string
    server: string
    userId: string
    name: string
    generation: number
    expiresAt: number
    renewAt: number
    renewalId: string
  }
  private renewal?: ReturnType<typeof setTimeout>
  private attached?: string
  private actor: string | undefined
  private pending?: Promise<NonNullable<EnterpriseLogin["verified"]>>
  private loggingOut = false
  private logoutPending = false
  private disposed = false
  private loginRun?: Promise<void>
  private epoch = 0
  private disposables: vscode.Disposable[] = []
  private readonly status = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 10)
  constructor(private readonly context: vscode.ExtensionContext) {
    this.auth = sharedMarketplaceAuth(context.secrets, () => resolveChipmateServer().baseUrl)
    this.auth.setRefreshScope(context.globalStorageUri.fsPath)
    this.statistics = new AiStatistics(
      join(context.globalStorageUri.fsPath, "ai-statistics", "v1"),
      () => {
        if (!this.verified || this.verified.expiresAt <= Date.now() || this.loggingOut)
          return Promise.reject(new Error("等待有效登录后同步"))
        return Promise.resolve(this.verified)
      },
      () => this.changed.fire(this.snapshot()),
    )
    this.relay = new AiRelay((signal) => this.require(signal), fetch, this.statistics)
  }
  snapshot() {
    return {
      ...this.state,
      authenticating: this.loginRun !== undefined,
      device: this.auth.deviceAuthorization(),
      statistics: { ...this.statistics.state },
    }
  }
  async start() {
    await this.relay.start()
    await this.statistics.start().catch(() => {
      this.statistics.state.error = "统计存储不可用，AI 调用继续"
    })
    this.schedule()
    this.status.command = "chipmate.v2.ldap.login"
    this.status.text = "$(account) LDAP 登录"
    this.status.show()
    this.disposables.push(
      this.auth.onDeviceAuthorization(() => this.changed.fire(this.snapshot())),
      this.auth.onInvalidate(() => this.clear()),
      vscode.commands.registerCommand("chipmate.v2.ldap.login", () => this.login()),
      vscode.commands.registerCommand("chipmate.v2.ldap.logout", () => this.logout()),
      vscode.commands.registerCommand("chipmate.v2.ldap.configure", async () => {
        const value = await vscode.window.showInputBox({
          title: "ChipMate Server 地址",
          value: resolveChipmateServer().baseUrl,
          prompt: "填写已部署的 ChipMate Server HTTP 或 HTTPS 地址",
        })
        if (!value) return
        secure(value)
        await this.logout()
        await vscode.workspace
          .getConfiguration("chipmate.v2.chipmateServer")
          .update("baseUrl", value, vscode.ConfigurationTarget.Global)
      }),
      vscode.workspace.onDidChangeConfiguration((event) => {
        if (event.affectsConfiguration("chipmate.v2.chipmateServer.baseUrl")) this.clear()
      }),
      this.context.secrets.onDidChange((event) => {
        if (!this.auth.matchesCredentialEvent(event.key) || this.loggingOut) return
        const epoch = this.epoch
        void this.auth
          .user()
          .then((user) => {
            if (this.disposed || epoch !== this.epoch) return
            if (
              this.actor &&
              (!user || (user.id && user.id !== this.actor))
            ) {
              this.clear()
              return
            }
            // 其他窗口完成登录后，恢复本窗口的门禁和用户可见状态。
            if (user && !this.loggingOut && !this.loginRun)
              void this.refresh().catch(() => undefined)
          })
          .catch(() => {
            if (epoch === this.epoch && !this.disposed) this.checkRenewal()
          })
      }),
    )
    this.checkRevocations()
    void this.require().catch(() => undefined)
  }

  private schedule() {
    clearTimeout(this.renewal)
    if (this.disposed) return
    // 重试用固定间隔。下一代的实际续期时点由签发有效期决定。
    const until = (this.verified?.renewAt ?? 0) - Date.now()
    this.renewal = setTimeout(() => {
      this.checkRenewal()
      this.schedule()
    }, until > 0 ? Math.min(until, 15_000) : this.state.phase === "required" ? 15_000 : 5_000)
    this.renewal.unref()
  }

  checkRenewal() {
    if (this.disposed || this.loggingOut || this.loginRun) return
    this.checkRevocations()
    if (this.verified && !this.retireLoggedOutCredentials() && this.verified.renewAt > Date.now()) return
    void this.require().catch(() => undefined)
  }

  confirmCliCredentials(token: string) {
    if (this.verified?.token !== token || this.loggingOut) return
    this.attached = token
    if (!this.state.authenticated || this.state.phase !== "recovering") return
    diagnostic("共享 CLI 已接收 LDAP 凭据", { requestId: this.state.requestId, phase: "cli-attached" }, "INFO", "auth.ldap")
    this.state = { ...this.state, phase: "ready", error: undefined }
    this.changed.fire(this.snapshot())
  }
  login() {
    if (this.loginRun) return this.loginRun
    // 先发布等待状态，再执行校验，避免同步失败的提示被初始化状态覆盖。
    const pending = Promise.resolve()
      .then(() => this.authenticate())
      .finally(() => {
        if (this.loginRun !== pending) return
        this.loginRun = undefined
        this.changed.fire(this.snapshot())
      })
    this.loginRun = pending
    this.state = { ...this.state, error: undefined, expired: undefined }
    this.changed.fire(this.snapshot())
    return pending
  }
  private async authenticate() {
    const epoch = this.epoch
    const controller = new AbortController()
    let deadline = performance.now() + LOGIN_WAIT_MS
    const timer = setInterval(() => {
      if (this.auth.deviceAuthorization()) deadline = performance.now() + LOGIN_WAIT_MS
      deadline = Math.max(deadline, this.auth.deviceCommitDeadline ?? 0)
      if (performance.now() >= deadline)
        controller.abort(new LoginRecoveryError("LDAP_WAIT_TIMEOUT", this.recoveryMessage()))
    }, 1_000)
    try {
      secure(resolveChipmateServer().baseUrl)
      const signal = AbortSignal.any([controller.signal, this.lifetime.signal])
      const verified = this.verified
      const token = await this.retryLogin(() => verified && verified.expiresAt <= Date.now()
        ? this.auth.reauthenticate(verified.renewalId, signal)
        : this.auth.access(true, signal), epoch, signal)
      if (epoch !== this.epoch) return
      if (!token) {
        if (this.actor) this.recovering("已取消登录，可重新登录", true)
        else this.clear("已取消登录，可重新登录")
        return
      }
      await this.retryLogin(() => this.refresh(), epoch, signal)
    } catch (error) {
      if (epoch !== this.epoch) return
      const message = error instanceof MarketplaceLoginError || error instanceof LoginRecoveryError
        ? error.message
        : "登录未完成，请检查服务连接和凭据存储，或导出诊断"
      diagnostic("LDAP 登录失败", {
        ...this.auth.recoveryStage,
        reason: message,
        platform: process.platform,
        remoteName: vscode.env.remoteName ?? "local",
      }, "ERROR", "auth.ldap")
      if (this.actor && (this.state.reauthenticate || error instanceof MarketplaceReauthenticationRequired ||
          error instanceof LoginRecoveryError && error.code !== "LDAP_REQUIRED")) this.recovering(message, true)
      else if (error instanceof LoginRecoveryError && error.code === "LDAP_WAIT_TIMEOUT") {
        this.state = { authenticated: false, phase: "recovering", error: message, reauthenticate: true }
        this.changed.fire(this.snapshot())
      } else this.clear(message)
    } finally {
      clearInterval(timer)
    }
  }
  private async retryLogin<T>(request: () => Promise<T>, epoch: number, signal: AbortSignal): Promise<T> {
    while (true) {
      signal.throwIfAborted()
      if (epoch !== this.epoch) throw new LoginRecoveryError("LDAP_REQUIRED", "登录上下文已改变")
      try {
        return await cancellable(request(), signal)
      } catch (error) {
        if (signal.aborted || !(error instanceof LoginRecoveryError) || error.code !== "LDAP_RETRY") throw error
        if (this.actor) this.recovering(error.message, true)
        await pause(1_000, signal)
      }
    }
  }
  openBrowser() {
    return this.auth.openDevicePage()
  }
  async copyLoginLink() {
    const device = this.auth.deviceAuthorization()
    if (!device) return
    try {
      await vscode.env.clipboard.writeText(device.url)
    } catch {
      this.state = { ...this.state, error: "复制失败，请选中页面上的授权链接手动复制" }
      this.changed.fire(this.snapshot())
    }
  }
  cancelLogin() {
    this.auth.cancelDeviceLogin()
  }
  async logout() {
    if (this.loggingOut) return
    const actor = this.verified
    this.loggingOut = true
    this.clear("正在退出 LDAP…", true)
    try {
      const complete = await this.auth.logout(actor)
      this.logoutPending = !complete
      this.clear(complete ? undefined : "本机已退出，服务端撤销待同步")
    } catch {
      this.clear("退出未完成，无法保存本机退出状态，请重试")
    } finally {
      this.loggingOut = false
    }
  }

  private checkRevocations() {
    void this.auth.flushLogout().then((complete) => {
      if (this.disposed || this.loggingOut || this.state.phase !== "required") return
      if (this.logoutPending === !complete) return
      this.logoutPending = !complete
      this.clear(complete ? undefined : "本机已退出，服务端撤销待同步")
    }).catch(() => {
      diagnostic("LDAP 服务端撤销待同步", { phase: "revoke" }, "WARN", "auth.ldap")
    })
  }

  private retireLoggedOutCredentials() {
    const verified = this.verified
    if (!verified || !this.auth.isLoggedOut(verified.server, verified.renewalId)) return false
    this.clear(undefined, true)
    return true
  }
  clear(error?: string, loggedOut = false) {
    void this.presence.close()
    this.auth.invalidate()
    this.lifetime.abort(new LoginRecoveryError("LDAP_REQUIRED", "登录上下文已结束"))
    this.lifetime = new AbortController()
    this.recovery = undefined
    this.epoch++
    this.actor = undefined
    this.attached = undefined
    this.verified = undefined
    this.pending = undefined
    this.relay.cancel()
    this.statistics.cancelUpload()
    this.state = { authenticated: false, phase: "required", ...(error ? { error } : {}), ...(loggedOut ? { loggedOut } : {}) }
    this.status.text = "$(account) LDAP 登录"
    this.credentialsChanged.fire()
    this.changed.fire(this.snapshot())
  }
  require(signal?: AbortSignal) {
    if (this.disposed || this.loggingOut)
      return Promise.reject(new LoginRecoveryError("LDAP_REQUIRED", "登录上下文已结束"))
    const verified = this.verified
    if (this.retireLoggedOutCredentials())
      return Promise.reject(new LoginRecoveryError("LDAP_REQUIRED", "LDAP 已退出"))
    if (verified && verified.expiresAt > Date.now()) {
      if (verified.renewAt <= Date.now() && !this.loginRun) void this.refresh().catch(() => undefined)
      return Promise.resolve(verified)
    }
    if (this.actor && this.state.phase === "ready") this.recovering("正在恢复 LDAP 登录")
    const pending = this.recovery ??= this.recover(this.lifetime.signal).finally(() => {
      if (this.recovery === pending) this.recovery = undefined
    })
    return signal ? cancellable(pending, signal) : pending
  }
  private async recover(lifetime: AbortSignal) {
    const timeout = AbortSignal.timeout(LOGIN_WAIT_MS)
    const signal = AbortSignal.any([lifetime, timeout])
    try {
      while (true) {
        try { return await cancellable(this.refresh(), signal) }
        catch (error) {
          if (!(error instanceof LoginRecoveryError) || error.code !== "LDAP_RETRY") throw error
          this.recovering(error.message)
          await pause(1000, signal)
        }
      }
    } catch (error) {
      if (timeout.aborted && !lifetime.aborted) {
        const message = this.recoveryMessage()
        diagnostic("LDAP 等待超时", { ...this.auth.recoveryStage, code: "LDAP_WAIT_TIMEOUT", duration: LOGIN_WAIT_MS }, "WARN", "auth.ldap")
        if (!this.loginRun) this.recovering(message)
        throw new LoginRecoveryError("LDAP_WAIT_TIMEOUT", message)
      }
      throw error
    }
  }

  private recoveryMessage() {
    const phase = this.auth.recoveryStage?.phase
    if (phase === "read-credentials") return "读取 LDAP 凭据超时，正在等待 VS Code 凭据存储恢复"
    if (phase === "save-credentials") return "保存 LDAP 凭据超时，正在等待 VS Code 凭据存储恢复"
    if (phase === "lock" || phase === "checkpoint") return "同步其他窗口的 LDAP 凭据超时，正在重试"
    if (phase === "refresh-http") return "等待 LDAP 认证服务响应超时"
    return "等待 LDAP 登录恢复超时，请稍后重试"
  }

  private recovering(error: string, reauthenticate = this.state.reauthenticate === true) {
    const requestId = this.auth.recoveryStage?.requestId ?? this.state.requestId
    this.state = {
      ...this.state, authenticated: false, expired: true, phase: "recovering",
      error, requestId, reauthenticate,
    }
    this.changed.fire(this.snapshot())
  }
  private refresh() {
    if (this.pending) return this.pending
    const epoch = this.epoch
    const pending = this.resolve(epoch).finally(() => {
      if (this.pending === pending) this.pending = undefined
    })
    this.pending = pending
    return pending
  }
  private async resolve(epoch: number) {
    try {
      const server = secure(resolveChipmateServer().baseUrl)
      const stored = await this.auth.credentials()
      if (!stored) throw new LoginRecoveryError("LDAP_REQUIRED", "请先登录 LDAP")
      const token = stored.accessToken
      // 设备授权和刷新响应中的身份已经由服务端验证，可从受保护存储恢复。
      const user =
        stored.user.id
          ? { id: stored.user.id, displayName: stored.user.name }
          : await this.fetchUser(server, token, epoch)
      this.assertIdentity(user, epoch, server, stored.renewalId)
      if (this.actor && this.actor !== user.id) {
        this.clear()
        throw new Error("登录账号已切换，请重新启动任务")
      }
      if (stored.accessExpiresAt <= Date.now()) throw new LoginRecoveryError("LDAP_RETRY", "正在等待可用的 LDAP 凭据")
      this.actor = user.id
      const credentialsChanged = this.verified?.token !== token
      this.verified = {
        token,
        server,
        userId: user.id,
        name: user.displayName,
        generation: epoch,
        expiresAt: stored.accessExpiresAt,
        renewAt: renewalAt(stored),
        renewalId: stored.renewalId,
      }
      const notify = this.state.error !== undefined || this.state.expired === true || !this.state.authenticated || this.state.name !== user.displayName
      const waiting = this.state.phase === "recovering" && !!this.attached && this.attached !== token
      this.state = {
        authenticated: true, name: user.displayName, phase: waiting ? "recovering" : "ready",
        accountScope: editorAccount(server, user.id), requestId: this.state.requestId,
        ...(waiting ? { error: "正在同步共享 CLI 凭据" } : {}),
      }
      this.status.text = `$(account) ${user.displayName}`
      this.schedule()
      if (credentialsChanged) this.credentialsChanged.fire()
      if (notify) this.changed.fire(this.snapshot())
      this.presence.update({ ...this.verified, familyId: stored.host?.familyId })
      void this.statistics.flush()
      return this.verified
    } catch (error) {
      await this.failed(error, epoch)
      throw error
    }
  }
  private assertIdentity(user: { id?: string; displayName?: string }, epoch: number, server: string, family: string): asserts user is { id: string; displayName: string } {
    if (!user.id || !user.displayName || epoch !== this.epoch) throw new Error("登录上下文已改变")
    if (this.auth.isLoggedOut(server, family)) throw new LoginRecoveryError("LDAP_REQUIRED", "LDAP 已退出")
  }

  private async failed(error: unknown, epoch: number) {
    if (this.loginRun || epoch !== this.epoch) return
    if (error instanceof MarketplaceReauthenticationRequired) {
      if (!this.verified || this.verified.expiresAt <= Date.now()) this.recovering(error.message, true)
      return
    }
    if (error instanceof LoginRecoveryError && error.code === "LDAP_REQUIRED") {
      if (this.state.phase !== "required" || this.actor) this.clear(error.message)
      return
    }
    if (this.verified && this.verified.expiresAt > Date.now()) return
    const recovery = this.verified && await this.auth.expiredRenewal(this.verified.renewalId).catch(() => undefined)
    if (this.loginRun || epoch !== this.epoch) return
    if (recovery) {
      this.recovering("续期结果未确认，请重新登录", true)
      return
    }
    this.recovering(error instanceof LoginRecoveryError ? error.message : "LDAP 登录暂时无法验证，正在恢复")
  }
  private async fetchUser(server: string, token: string, epoch: number) {
    const response = await fetch(`${server}/api/v1/auth/me`, {
      headers: { authorization: `Bearer ${token}` },
      redirect: "error",
      signal: AbortSignal.timeout(15000),
    })
    if (!response.ok) {
      if ([401, 403].includes(response.status) && epoch === this.epoch) this.clear("LDAP 凭据已失效，请重新登录")
      throw new Error("LDAP 登录验证失败")
    }
    return (await response.json()) as { id?: string; displayName?: string }
  }
  shutdownPresence() { return this.presence.dispose() }
  isDisposing() { return this.disposed }
  dispose() {
    this.disposed = true
    this.clear()
    void this.relay.dispose().then(() => this.statistics.dispose())
    clearInterval(this.renewal)
    this.status.dispose()
    this.changed.dispose()
    this.credentialsChanged.dispose()
    for (const disposable of this.disposables) disposable.dispose()
    if (current === this) current = undefined
  }
}
function secure(base: string) {
  let url: URL
  try {
    url = new URL(base)
  } catch {
    throw new MarketplaceLoginError("服务地址无效，请配置 ChipMate Server 的 HTTP 或 HTTPS 地址")
  }
  if (
    (url.protocol !== "https:" && url.protocol !== "http:") ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    url.pathname !== "/"
  )
    throw new MarketplaceLoginError("服务地址必须是 HTTP 或 HTTPS，且不能包含账号、密码、路径或查询参数")
  return url.origin
}
