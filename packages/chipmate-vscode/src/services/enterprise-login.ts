import { cancellable, pause, LOGIN_WAIT_MS, LoginRecoveryError } from "@opencode-ai/core/chipmate/login-recovery"
import { join } from "node:path"
import { AiStatistics } from "./ai-statistics"
import type { AiStatisticsState } from "@opencode-ai/core/chipmate/ai-record"
import * as vscode from "vscode"
import { MarketplaceLoginError, sharedMarketplaceAuth } from "./marketplace/auth"
import type { EnterpriseDeviceAuthorization } from "../shared/enterprise-auth"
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
  private state: LoginState = { authenticated: false }
  private readonly changed = new vscode.EventEmitter<LoginState>()
  readonly onDidChange = this.changed.event
  private readonly credentialsChanged = new vscode.EventEmitter<void>()
  readonly onCredentialsChanged = this.credentialsChanged.event
  private lifetime = new AbortController()
  private recovery?: Promise<NonNullable<EnterpriseLogin["verified"]>>
  readonly relay: AiRelay
  readonly statistics: AiStatistics
  private verified?: {
    token: string
    server: string
    userId: string
    name: string
    generation: number
    expiresAt: number
  }
  private renewal?: ReturnType<typeof setInterval>
  private actor: string | undefined
  private pending:
    | Promise<{ token: string; server: string; userId: string; name: string; generation: number; expiresAt: number }>
    | undefined
  private loggingOut = false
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
    this.renewal = setInterval(() => {
      if (this.loggingOut || this.loginRun || (this.verified && this.verified.expiresAt - Date.now() > 45000)) return
      void this.refresh().catch(() => undefined)
    }, 15000)
    this.renewal.unref()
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
        if (!event.key.startsWith("chipmate.v2.marketplace.ldap.") || (event.key.endsWith("active-origin") || event.key.endsWith("refresh-pending"))) return
        void this.auth
          .user()
          .then((user) => {
            if (this.disposed) return
            if (
              this.state.authenticated &&
              (!user || (user.id ? user.id !== this.actor : user.name !== this.state.name))
            ) {
              this.clear()
              return
            }
            // 其他窗口完成登录后，恢复本窗口的门禁和用户可见状态。
            if (user && !this.loggingOut && !this.loginRun)
              void this.refresh().catch(() => undefined)
          })
          .catch(() => this.clear())
      }),
    )
    void this.require().catch(() => undefined)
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
    try {
      secure(resolveChipmateServer().baseUrl)
      if (!(await this.auth.access(true))) {
        this.clear("已取消登录，可重新登录")
        return
      }
      await this.require()
    } catch (error) {
      diagnostic("LDAP 登录失败", {
        reason: error instanceof MarketplaceLoginError ? error.message : "服务连接或凭据存储失败",
        platform: process.platform,
        remoteName: vscode.env.remoteName ?? "local",
      }, "ERROR", "auth.ldap")
      this.clear(
        error instanceof MarketplaceLoginError ? error.message : "登录未完成，请检查服务连接和凭据存储，或导出诊断",
      )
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
    const actor = this.verified
    this.loggingOut = true
    this.clear()
    if (actor && actor.expiresAt > Date.now()) {
      const signal = AbortSignal.timeout(2000)
      const upload = async () => {
        await this.statistics.flush(true, signal, actor)
        if (!signal.aborted) await this.statistics.flush(true, signal, actor)
      }
      await Promise.race([
        upload(),
        new Promise<void>((resolve) => {
          signal.addEventListener("abort", () => resolve(), { once: true })
        }),
      ])
    }
    try {
      await this.auth.logout()
    } finally {
      this.loggingOut = false
    }
  }
  clear(error?: string) {
    this.auth.cancelDeviceLogin()
    this.lifetime.abort(new LoginRecoveryError("LDAP_REQUIRED", "登录上下文已结束"))
    this.lifetime = new AbortController()
    this.recovery = undefined
    this.epoch++
    this.actor = undefined
    this.verified = undefined
    this.pending = undefined
    this.relay.cancel()
    this.statistics.cancelUpload()
    this.state = { authenticated: false, ...(error ? { error } : {}) }
    this.status.text = "$(account) LDAP 登录"
    this.credentialsChanged.fire()
    this.changed.fire(this.snapshot())
  }
  require(signal?: AbortSignal) {
    if (this.disposed || this.loggingOut)
      return Promise.reject(new LoginRecoveryError("LDAP_REQUIRED", "登录上下文已结束"))
    if (this.verified && this.verified.expiresAt > Date.now()) return Promise.resolve(this.verified)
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
          this.state = { ...this.state, error: "正在恢复 LDAP 登录" }
          this.changed.fire(this.snapshot())
          await pause(1000, signal)
        }
      }
    } catch (error) {
      if (timeout.aborted && !lifetime.aborted) {
        if (!this.loginRun) {
          this.state = { authenticated: false, expired: true, error: "等待 LDAP 登录恢复超时，请稍后重试" }
          this.changed.fire(this.snapshot())
        }
        throw new LoginRecoveryError("LDAP_WAIT_TIMEOUT", "等待 LDAP 登录恢复超时，请稍后重试")
      }
      throw error
    }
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
      const token = await this.auth.access(false)
      if (!token) throw new LoginRecoveryError("LDAP_REQUIRED", "请先登录 LDAP")
      const saved = await this.auth.snapshot()
      // 设备授权和刷新响应中的身份已经由服务端验证，可从受保护存储恢复。
      const user =
        saved?.accessToken === token && saved.user.id
          ? { id: saved.user.id, displayName: saved.user.name }
          : await this.fetchUser(server, token, epoch)
      if (!user.id || !user.displayName || epoch !== this.epoch) throw new Error("登录上下文已改变")
      if (this.actor && this.actor !== user.id) {
        this.clear()
        throw new Error("登录账号已切换，请重新启动任务")
      }
      const stored = await this.auth.snapshot()
      if (!stored || stored.accessToken !== token || epoch !== this.epoch) throw new Error("登录上下文已改变")
      this.actor = user.id
      const credentialsChanged = this.verified?.token !== token
      this.verified = {
        token,
        server,
        userId: user.id,
        name: user.displayName,
        generation: epoch,
        expiresAt: stored.accessExpiresAt,
      }
      if (credentialsChanged) this.credentialsChanged.fire()
      const notify = this.state.error !== undefined || this.state.expired === true || !this.state.authenticated || this.state.name !== user.displayName
      this.state = { authenticated: true, name: user.displayName }
      this.status.text = `$(account) ${user.displayName}`
      if (notify) this.changed.fire(this.snapshot())
      void this.statistics.flush()
      return this.verified
    } catch (error) {
      this.failed(error, epoch)
      throw error
    }
  }
  private failed(error: unknown, epoch: number) {
    if (this.loginRun || epoch !== this.epoch || (this.verified && this.verified.expiresAt > Date.now())) return
    const retry = error instanceof LoginRecoveryError && error.code === "LDAP_RETRY"
    this.state = {
      authenticated: Boolean(this.verified && retry), expired: true,
      error: error instanceof LoginRecoveryError ? error.message : "登录已到期，请恢复连接并重新登录",
    }
    this.changed.fire(this.snapshot())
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
