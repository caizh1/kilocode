import { fingerprint, readCheckpoint, writeCheckpoint, type RefreshCheckpoint } from "@opencode-ai/core/chipmate/refresh-checkpoint"
import { pause, LOGIN_WAIT_MS, LoginRecoveryError } from "@opencode-ai/core/chipmate/login-recovery"
import { refreshLock } from "./refresh-lock"
import { createHash } from "node:crypto"
import * as vscode from "vscode"
import type { MarketplaceUser } from "./types"
import type { EnterpriseDeviceAuthorization } from "../../shared/enterprise-auth"
import { diagnostic } from "../diagnostics/record"

export class MarketplaceLoginError extends Error {}

interface StoredTokens {
  accessToken: string
  refreshToken: string
  renewalId: string
  accessExpiresAt: number
  refreshExpiresAt: number
  user: MarketplaceUser
}

interface TokenResponse {
  accessToken: string
  refreshToken: string
  expiresIn: number
  refreshExpiresIn: number
  user: { id?: string; displayName: string }
}

interface DeviceResponse {
  deviceCode: string
  userCode: string
  verificationUri: string
  verificationUriComplete: string
  expiresIn: number
  interval: number
}

export class MarketplaceAuth {
  private device?: EnterpriseDeviceAuthorization
  private controller?: AbortController
  private readonly deviceListeners = new Set<() => void>()
  onDeviceAuthorization(listener: () => void) {
    this.deviceListeners.add(listener)
    return {
      dispose: () => {
        this.deviceListeners.delete(listener)
      },
    }
  }
  deviceAuthorization() {
    return this.device && { ...this.device }
  }
  private publishDevice(device?: EnterpriseDeviceAuthorization) {
    this.device = device
    for (const listener of this.deviceListeners) listener()
  }
  cancelDeviceLogin() {
    this.controller?.abort()
    this.publishDevice()
  }
  async openDevicePage() {
    const device = this.device
    if (!device || device.browser === "opening") return
    device.browser = "opening"
    this.publishDevice(device)
    try {
      // VS Code 会把远程扩展的请求交给客户端浏览器，不在 SSH 主机执行系统命令。
      const opened = await vscode.env.openExternal(vscode.Uri.parse(device.url))
      if (this.device !== device) return
      device.browser = opened ? "requested" : "failed"
    } catch {
      if (this.device !== device) return
      device.browser = "failed"
    }
    diagnostic("LDAP 浏览器启动结果", { result: device.browser, remoteName: vscode.env.remoteName ?? "local" }, "INFO", "auth.ldap")
    this.publishDevice(device)
  }
  private run: { interactive: boolean; promise: Promise<StoredTokens | undefined> } | undefined
  private refreshScope?: string
  private checkpoint?: { key: string; value: RefreshCheckpoint }
  setRefreshScope(scope: string) {
    this.refreshScope = scope
  }
  private readonly invalidated = new Set<() => void>()
  onInvalidate(listener: () => void) {
    this.invalidated.add(listener)
    return {
      dispose: () => {
        this.invalidated.delete(listener)
      },
    }
  }
  private epoch = 0
  private assertContext(base: string, epoch: number) {
    if (this.base() !== base || this.epoch !== epoch) throw new Error("登录上下文已变化，请重新登录")
  }
  private readonly activeOriginKey = "chipmate.v2.marketplace.ldap.active-origin"

  constructor(
    private readonly secrets: vscode.SecretStorage,
    private readonly serverBaseUrl: () => string,
  ) {}

  async access(interactive = false, signal?: AbortSignal): Promise<string | undefined> {
    const tokens = await this.tokens(interactive, signal)
    return tokens?.accessToken
  }

  async snapshot() {
    return this.load()
  }

  async currentAccess(): Promise<string | undefined> {
    return (await this.load())?.accessToken
  }

  async user(): Promise<MarketplaceUser | undefined> {
    return (await this.load())?.user
  }

  async logout() {
    this.epoch++
    this.cancelDeviceLogin()
    for (const listener of this.invalidated) listener()
    await this.switchOrigin()
    const stored = await this.load()
    if (stored?.accessToken) {
      await fetch(`${this.base()}/api/v1/auth/token/revoke`, {
        method: "POST",
        redirect: "error",
        signal: AbortSignal.timeout(15000),
        headers: { authorization: `Bearer ${stored.accessToken}` },
      }).catch(() => undefined)
    }
    await this.secrets.delete(this.key())
  }

  async authorized<T>(task: (accessToken: string) => Promise<T>, interactive = true): Promise<T> {
    const first = await this.access(interactive)
    if (!first) throw new Error("marketplace-login-required")
    try {
      return await task(first)
    } catch (err) {
      if (!isUnauthorized(err)) throw err
    }
    const next = await this.refresh(first, true)
    if (!next) throw new Error("marketplace-session-expired")
    return task(next.accessToken)
  }

  private async tokens(interactive: boolean, signal?: AbortSignal): Promise<StoredTokens | undefined> {
    const pending = this.run
    if (pending) {
      const base = this.base(),
        epoch = this.epoch
      const stored = await pending.promise
      if (stored || !interactive || pending.interactive) return stored
      // 静默检查没有凭据时，仍须兑现用户已经点击的交互登录。
      this.assertContext(base, epoch)
      return this.tokens(true, signal)
    }
    const run = this.resolve(interactive, signal).finally(() => {
      if (this.run?.promise === run) this.run = undefined
    })
    this.run = { interactive, promise: run }
    return run
  }

  private async resolve(interactive: boolean, signal?: AbortSignal) {
    const base = this.base(),
      epoch = this.epoch
    await this.switchOrigin()
    const stored = await this.load()
    this.assertContext(base, epoch)
    if (stored && stored.accessExpiresAt > Date.now() + 30_000) return stored
    const refreshed = stored ? await this.refresh(stored.accessToken, false).catch((error) => {
      if (interactive && error instanceof LoginRecoveryError && error.code === "LDAP_REQUIRED") return undefined
      throw error
    }) : undefined
    if (refreshed) return refreshed
    if (!interactive) return undefined
    if (!this.refreshScope) return this.deviceLogin(signal)
    // 同一远程宿主的窗口等待已有授权完成，再读取共享凭据。
    const controller = new AbortController()
    this.controller = controller
    const active = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal
    try {
      return await refreshLock(`${this.refreshScope}:${this.origin()}:device`, async () => {
        this.assertContext(base, epoch)
        active.throwIfAborted()
        const shared = await this.load()
        if (shared && shared.accessExpiresAt > Date.now() + 30_000) return shared
        return this.deviceLogin(active)
      }, 100, 660_000, active)
    } catch (error) {
      if (active.aborted) return undefined
      throw error
    } finally {
      if (this.controller === controller) this.controller = undefined
    }
  }

  private async refresh(previous: string, clearOnFailure: boolean) {
    const base = this.base(),
      epoch = this.epoch
    const run = async () => {
      this.assertContext(base, epoch)
      const current = await this.synchronized(await this.load(), base, epoch)
      if (current && current.accessToken !== previous && current.accessExpiresAt > Date.now() + 30_000)
        return current
      return this.rotate(clearOnFailure, current)
    }
    return this.refreshScope ? refreshLock(`${this.refreshScope}:${this.origin()}`, run) : run()
  }

  private readCheckpoint(renewalId: string) {
    const key = `${this.origin()}:${renewalId}`
    return this.refreshScope ? readCheckpoint(this.refreshScope, key) : Promise.resolve(this.checkpoint?.key === key ? this.checkpoint.value : undefined)
  }

  private async writeCheckpoint(renewalId: string, value: RefreshCheckpoint) {
    const key = `${this.origin()}:${renewalId}`
    if (this.refreshScope) await writeCheckpoint(this.refreshScope, key, value)
    else this.checkpoint = { key, value }
  }

  private async synchronized(stored: StoredTokens | undefined, base: string, epoch: number): Promise<StoredTokens | undefined> {
    if (!stored) return undefined
    const renewalId = stored.renewalId
    const checkpoint = await this.readCheckpoint(renewalId)
    if (!checkpoint) return stored
    const signal = AbortSignal.timeout(LOGIN_WAIT_MS)
    while (stored) {
      this.assertContext(base, epoch)
      if (stored.renewalId !== renewalId) return this.synchronized(stored, base, epoch)
      if (fingerprint(stored.accessToken) === checkpoint.access) {
        if (checkpoint.pending) throw new LoginRecoveryError("LDAP_REQUIRED", "上次续期结果未确认，请重新登录")
        return stored
      }
      // 刷新已保存到 SecretStorage，但进程在发布完成摘要前退出。
      if (checkpoint.pending && stored.accessExpiresAt > checkpoint.expiresAt) return stored
      try { await pause(100, signal) }
      catch { throw new LoginRecoveryError("LDAP_RETRY", "等待其他窗口同步 LDAP 新凭据") }
      stored = await this.load()
    }
    return undefined
  }

  private async rotate(clearOnFailure: boolean, stored: StoredTokens | undefined) {
    const base = this.base(),
      epoch = this.epoch
    if (!stored || stored.refreshExpiresAt <= Date.now()) {
      // 自然过期保留身份，避免其他窗口把过期误认为显式退出并取消在途请求。
      if (clearOnFailure) await this.secrets.delete(this.key())
      return undefined
    }
    const checkpoint = { access: fingerprint(stored.accessToken), refresh: fingerprint(stored.refreshToken), expiresAt: stored.accessExpiresAt }
    await this.writeCheckpoint(stored.renewalId, { ...checkpoint, pending: true })
    const started = Date.now()
    diagnostic("LDAP 续期开始", { remainingMs: Math.max(0, stored.accessExpiresAt - started), phase: "refresh" }, "INFO", "auth.ldap")
    try {
      const response = await json<TokenResponse>(`${base}/api/v1/auth/token/refresh`, {
        method: "POST",
        redirect: "error",
        signal: AbortSignal.timeout(15000),
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ refreshToken: stored.refreshToken }),
      })
      this.assertContext(base, epoch)
      const saved = await this.save(response, base, epoch, stored.renewalId)
      diagnostic("LDAP 续期成功", { duration: Date.now() - started, remainingMs: saved.accessExpiresAt - Date.now() }, "INFO", "auth.ldap")
      return saved
    } catch (err) {
      this.assertContext(base, epoch)
      diagnostic("LDAP 续期失败", { duration: Date.now() - started, phase: "refresh", reason: err && typeof err === "object" && "refreshState" in err ? "未轮换" : "结果未确认" }, "WARN", "auth.ldap")
      if (isUnauthorized(err)) {
        // 迟到的失败不能删除其他窗口刚保存的新登录。
        const latest = await this.load()
        if (latest && latest.refreshToken !== stored.refreshToken) {
          if (latest.accessExpiresAt > Date.now() + 30_000) return latest
          throw new MarketplaceLoginError("其他窗口已更新 LDAP 凭据，请重试")
        }
        await this.secrets.delete(this.key())
        return undefined
      }
      if (err && typeof err === "object" && "refreshState" in err && err.refreshState === "unchanged") {
        await this.writeCheckpoint(stored.renewalId, checkpoint)
        throw new LoginRecoveryError("LDAP_RETRY", "LDAP 服务暂时不可用，正在等待恢复")
      }
      throw new LoginRecoveryError("LDAP_REQUIRED", "续期结果未确认，请重新登录")
    }
  }

  private async deviceLogin(signal?: AbortSignal) {
    const base = this.base(),
      epoch = this.epoch
    const controller = new AbortController()
    this.controller = controller
    const active = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal
    try {
      active.throwIfAborted()
      const device = await json<DeviceResponse>(`${base}/api/v1/auth/device/code`, {
        method: "POST",
        signal: AbortSignal.any([active, AbortSignal.timeout(15000)]),
      }).catch((error: unknown) => {
        if (active.aborted) throw error
        const status = (error as { status?: number })?.status
        throw new MarketplaceLoginError(
          status
            ? `获取 LDAP 授权失败（HTTP ${status}），请检查服务地址和 Server 状态`
            : "无法连接 LDAP 授权服务，请检查扩展所在机器的网络、服务地址和证书",
        )
      })
      active.throwIfAborted()
      this.assertContext(base, epoch)
      const url = new URL(device.verificationUriComplete)
      if (
        url.origin !== new URL(base).origin ||
        url.username ||
        url.password ||
        !["http:", "https:"].includes(url.protocol) ||
        !device.userCode ||
        !device.deviceCode ||
        !Number.isFinite(device.expiresIn) ||
        device.expiresIn <= 0 ||
        !Number.isFinite(device.interval)
      )
        throw new MarketplaceLoginError("LDAP 服务返回了无效的设备授权信息")
      this.publishDevice({ url: url.href, userCode: device.userCode, browser: "requested" })
      // 浏览器启动不决定授权生命周期；即使客户端未打开浏览器，用户仍可手动授权。
      void this.openDevicePage()
      return await vscode.window.withProgress(
        {
          location: vscode.ProgressLocation.Notification,
          title: `请在浏览器登录 LDAP，并确认设备码 ${device.userCode}`,
          cancellable: true,
        },
        async (_progress, token) => {
          const cancellation = token.onCancellationRequested(() => controller.abort())
          try {
            const expiresAt = Date.now() + device.expiresIn * 1_000
            const interval = { value: Math.max(5, device.interval) }
            while (!token.isCancellationRequested && Date.now() < expiresAt) {
              await wait(interval.value * 1_000, token, active)
              active.throwIfAborted()
              if (token.isCancellationRequested) return undefined
              const response = await fetch(`${base}/api/v1/auth/device/token`, {
                method: "POST",
                redirect: "error",
                signal: AbortSignal.any([active, AbortSignal.timeout(15000)]),
                headers: { "content-type": "application/json" },
                body: JSON.stringify({ deviceCode: device.deviceCode }),
              })
              const payload = (await response.json().catch(() => ({}))) as Record<string, unknown>
              active.throwIfAborted()
              this.assertContext(base, epoch)
              if (response.ok) return this.save(payload as unknown as TokenResponse, base, epoch)
              if (payload.code === "AUTHORIZATION_PENDING") continue
              if (payload.code === "SLOW_DOWN") {
                interval.value = Math.max(interval.value + 5, Number(response.headers.get("retry-after")) || 10)
                continue
              }
              throw new MarketplaceLoginError(
                payload.code === "ACCESS_DENIED"
                  ? "LDAP 授权已被拒绝，请重新登录"
                  : `设备登录失败（HTTP ${response.status}），请重新登录`,
              )
            }
            if (token.isCancellationRequested) return undefined
            throw new MarketplaceLoginError("设备码已过期，请重新登录。")
          } finally {
            cancellation.dispose()
          }
        },
      )
    } catch (error) {
      if (active.aborted) return undefined
      throw error
    } finally {
      if (this.controller === controller) {
        this.controller = undefined
        this.publishDevice()
      }
    }
  }

  private async save(response: TokenResponse, base: string, epoch: number, renewalId?: string) {
    this.assertContext(base, epoch)
    if (!response.accessToken || !response.refreshToken || !response.user?.displayName) {
      throw new Error("ChipMate Server 返回了无效的设备登录凭据。")
    }
    const stored: StoredTokens = {
      accessToken: response.accessToken,
      refreshToken: response.refreshToken,
      // 同一 SSH 主机上可能有不同 VS Code 客户端，各自持有独立的 SecretStorage。
      renewalId: renewalId ?? fingerprint(response.refreshToken),
      accessExpiresAt: Date.now() + response.expiresIn * 1_000,
      refreshExpiresAt: Date.now() + response.refreshExpiresIn * 1_000,
      user: { name: response.user.displayName, ...(response.user.id ? { id: response.user.id } : {}) },
    }
    const run = async () => {
      this.assertContext(base, epoch)
      const origin = new URL(base).origin.toLocaleLowerCase()
      await this.secrets.store(this.key(origin), JSON.stringify(stored))
      this.assertContext(base, epoch)
      await this.secrets.store(this.activeOriginKey, origin)
      await this.writeCheckpoint(stored.renewalId, { access: fingerprint(stored.accessToken), refresh: fingerprint(stored.refreshToken), expiresAt: stored.accessExpiresAt })
      return stored
    }
    return this.refreshScope && !renewalId ? refreshLock(`${this.refreshScope}:${this.origin()}`, run) : run()
  }

  private async load(): Promise<StoredTokens | undefined> {
    const raw = await this.secrets.get(this.key())
    if (!raw) {
      diagnostic("LDAP 共享凭据不可用", { remoteName: vscode.env.remoteName ?? "local", scope: createHash("sha256").update(this.origin()).digest("hex").slice(0, 12) }, "INFO", "auth.ldap")
      return undefined
    }
    try {
      const value = JSON.parse(raw) as StoredTokens
      if (!value.accessToken || !value.refreshToken || !value.user?.name) throw new Error("invalid")
      value.renewalId ??= fingerprint(value.refreshToken)
      return value
    } catch {
      await this.secrets.delete(this.key())
      return undefined
    }
  }

  private base() {
    return this.serverBaseUrl().replace(/\/+$/, "")
  }

  private origin() {
    return new URL(this.base()).origin.toLocaleLowerCase()
  }

  private key(origin = this.origin()) {
    return `chipmate.v2.marketplace.ldap.${createHash("sha256").update(origin).digest("hex")}`
  }

  private async switchOrigin() {
    const current = this.origin()
    const previous = (await this.secrets.get(this.activeOriginKey))?.trim().toLocaleLowerCase()
    if (!previous || previous === current) {
      await this.secrets.store(this.activeOriginKey, current)
      return
    }
    const raw = await this.secrets.get(this.key(previous))
    if (raw) {
      try {
        const stored = JSON.parse(raw) as StoredTokens
        if (stored.accessToken) {
          await fetch(`${previous}/api/v1/auth/token/revoke`, {
            method: "POST",
            redirect: "error",
            signal: AbortSignal.timeout(15000),
            headers: { authorization: `Bearer ${stored.accessToken}` },
          }).catch(() => undefined)
        }
      } catch {
        // 损坏的旧 Origin 凭据会在下面直接清除，不能阻断新 Server 登录。
      }
      await this.secrets.delete(this.key(previous))
    }
    await this.secrets.store(this.activeOriginKey, current)
  }
}

async function json<T>(url: string, init: RequestInit) {
  const response = await fetch(url, { ...init, redirect: "error", signal: init.signal ?? AbortSignal.timeout(15000) })
  const payload = (await response.json().catch(() => ({}))) as Record<string, unknown>
  if (!response.ok) {
    const error = new Error(typeof payload.message === "string" ? payload.message : `HTTP ${response.status}`) as Error & {
      status?: number
      refreshState?: string
    }
    error.status = response.status
    if (payload.refreshState === "unchanged" && response.status >= 500) error.refreshState = "unchanged"
    throw error
  }
  return payload as T
}

function isUnauthorized(err: unknown) {
  return Boolean(err && typeof err === "object" && "status" in err && (err as { status?: unknown }).status === 401)
}

function wait(ms: number, token: vscode.CancellationToken, signal?: AbortSignal) {
  return new Promise<void>((resolve) => {
    let subscription: vscode.Disposable | undefined
    const finish = () => {
      subscription?.dispose()
      signal?.removeEventListener("abort", abort)
      resolve()
    }
    const abort = () => { clearTimeout(timer); finish() }
    const timer = setTimeout(finish, ms)
    signal?.addEventListener("abort", abort, { once: true })
    if (signal?.aborted) abort()
    subscription = token.onCancellationRequested(() => {
      clearTimeout(timer)
      finish()
    })
  })
}

const shared = new WeakMap<vscode.SecretStorage, MarketplaceAuth>()
export function sharedMarketplaceAuth(secrets: vscode.SecretStorage, base: () => string) {
  const current = shared.get(secrets)
  if (current) return current
  const auth = new MarketplaceAuth(secrets, base)
  shared.set(secrets, auth)
  return auth
}
