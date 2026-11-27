import { fingerprint, readCheckpoint, writeCheckpoint, type RefreshCheckpoint } from "@opencode-ai/core/chipmate/refresh-checkpoint"
import { cancellable, pause, LoginRecoveryError } from "@opencode-ai/core/chipmate/login-recovery"
import { refreshLock } from "./refresh-lock"
import { LogoutJournal } from "./logout"
import { createHash, randomUUID } from "node:crypto"
import { hostname } from "node:os"
import * as vscode from "vscode"
import type { MarketplaceUser } from "./types"
import type { EnterpriseDeviceAuthorization } from "../../shared/enterprise-auth"
import { diagnostic } from "../diagnostics/record"

export class MarketplaceLoginError extends Error {}
export class MarketplaceReauthenticationRequired extends LoginRecoveryError {
  constructor(message = "续期结果未确认，请重新登录") {
    super("LDAP_REQUIRED", message)
  }
}

class RejectedHostLogin extends MarketplaceReauthenticationRequired {}

class MarketplaceCredentialSyncTimeout extends MarketplaceReauthenticationRequired {
  constructor(readonly family: string, readonly checkpoint: RefreshCheckpoint) {
    super("等待其他窗口同步 LDAP 新凭据超时，可重新登录")
  }
}

const CREDENTIAL_SYNC_WAIT_MS = 12_000

type LogoutActor = { server: string; renewalId: string; token: string }

interface StoredTokens {
  accessToken: string
  refreshToken: string
  renewalId: string
  accessExpiresAt: number
  refreshAfter?: number
  refreshExpiresAt: number
  user: MarketplaceUser
  host?: { familyId: string; generation: number }
}

type DeviceRecovery = { family: string; checkpoint?: RefreshCheckpoint; expiredUnknown?: true; rejected?: true }
type DeviceBaseline = { stored?: StoredTokens; checkpoint?: RefreshCheckpoint; family?: string; rejected?: true }

function verifies(stored: StoredTokens, checkpoint?: RefreshCheckpoint) {
  if (!checkpoint) return true
  if (checkpoint.pending) return stored.accessExpiresAt > checkpoint.expiresAt && fingerprint(stored.accessToken) !== checkpoint.access
  return fingerprint(stored.accessToken) === checkpoint.access && fingerprint(stored.refreshToken) === checkpoint.refresh
}

export function renewalAt(stored: Pick<StoredTokens, "accessExpiresAt" | "refreshAfter">) {
  return stored.refreshAfter ?? stored.accessExpiresAt - 30_000
}

type Phase = "read-credentials" | "lock" | "checkpoint" | "refresh-http" | "save-credentials" | "device"
type Attempt = { requestId: string; phase: Phase; started: number }

function startAttempt(): Attempt {
  return { requestId: randomUUID(), phase: "read-credentials", started: performance.now() }
}

function mark(attempt: Attempt, phase: Phase, fields: Record<string, unknown> = {}) {
  attempt.phase = phase
  diagnostic(phase === "refresh-http" ? "LDAP 续期开始" : "LDAP 凭据检查阶段", {
    requestId: attempt.requestId, phase, elapsed: Math.round(performance.now() - attempt.started), ...fields,
  }, "INFO", "auth.ldap")
}

interface TokenResponse {
  accessToken: string
  refreshToken: string
  expiresIn: number
  refreshExpiresIn: number
  user: { id?: string; displayName: string }
}

interface HostResponse extends TokenResponse {
  familyId: string
  generation: number
}

function digest(stored: StoredTokens): RefreshCheckpoint {
  return { access: fingerprint(stored.accessToken), refresh: fingerprint(stored.refreshToken), expiresAt: stored.accessExpiresAt }
}

type HostContext = {
  base: string
  origin: string
  family: string
  key: string
  readRoot(): Promise<StoredTokens>
}
type HostRequest = { input: StoredTokens; operationId: string; expected?: string }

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
  private grantDeadline = 0
  get deviceCommitDeadline() { return this.grantDeadline }

  deviceAuthorization() {
    return this.device && { ...this.device }
  }
  private publishDevice(device?: EnterpriseDeviceAuthorization) {
    this.device = device
    for (const listener of this.deviceListeners) listener()
  }
  cancelDeviceLogin() {
    this.grantDeadline = 0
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
      const opened = await cancellable(
        Promise.resolve(vscode.env.openExternal(vscode.Uri.parse(device.url))), AbortSignal.timeout(5_000),
      )
      if (this.device !== device) return
      device.browser = opened ? "requested" : "failed"
    } catch {
      if (this.device !== device) return
      device.browser = "failed"
    }
    diagnostic("LDAP 浏览器启动结果", { result: device.browser, remoteName: vscode.env.remoteName ?? "local" }, "INFO", "auth.ldap")
    this.publishDevice(device)
  }
  private run: { interactive: boolean; attempt: Attempt; promise: Promise<StoredTokens | undefined> } | undefined
  private lastAttempt?: Attempt
  private mutation?: Promise<unknown>
  private writeback?: { base: string; epoch: number; previous: string; stored: StoredTokens }
  private loggingOut?: Promise<boolean>
  private logoutJournal?: LogoutJournal
  private readonly signedOut = new Map<string, LogoutActor | undefined>()
  private refreshScope?: string
  private hostId?: string
  private capability?: { base: string; expires: number; enabled: boolean }
  private checkpoint?: { key: string; value: RefreshCheckpoint }
  setRefreshScope(scope: string) {
    if (this.refreshScope === scope) return
    this.refreshScope = scope
    this.hostId = fingerprint(JSON.stringify([process.platform, hostname(), process.platform === "win32" ? scope.toLowerCase() : scope]))
    this.logoutJournal = new LogoutJournal(scope, this.secrets)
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
  invalidate() {
    this.epoch++
    this.run = undefined
    this.lastAttempt = undefined
    this.writeback = undefined
    this.cancelDeviceLogin()
  }

  get recoveryStage() {
    const attempt = this.run?.attempt ?? this.lastAttempt
    return attempt && { requestId: attempt.requestId, phase: attempt.phase }
  }

  matchesCredentialEvent(key: string) {
    try {
      const expected = this.key()
      const host = this.hostKey()
      return [expected, host].some((value) => value === key || value?.slice("chipmate.v2.".length) === key)
    } catch {
      return false
    }
  }

  private assertContext(base: string, epoch: number) {
    if (this.base() !== base || this.epoch !== epoch) throw new Error("登录上下文已变化，请重新登录")
  }
  private readonly activeOriginKey = "chipmate.v2.marketplace.ldap.active-origin"

  constructor(
    private readonly secrets: vscode.SecretStorage,
    private readonly serverBaseUrl: () => string,
    private readonly negotiateHost = false,
  ) {}

  async access(interactive = false, signal?: AbortSignal): Promise<string | undefined> {
    const tokens = await this.credentials(interactive, signal)
    return tokens?.accessToken
  }

  async reauthenticate(family: string, signal?: AbortSignal) {
    const base = this.base()
    const epoch = this.epoch
    const recovery = await this.expiredRenewal(family)
    this.assertContext(base, epoch)
    if (!recovery || this.run?.interactive || this.loggingOut || this.signedOut.has(this.origin()))
      return this.access(true, signal)
    const stored = await this.startAccess(true, signal, recovery)
    return stored?.accessToken
  }

  async expiredRenewal(family: string): Promise<DeviceRecovery | undefined> {
    const checkpoint = await this.readCheckpoint(family)
    if (!checkpoint?.pending || checkpoint.expiresAt > Date.now() ||
        this.writeback?.stored.renewalId === family || this.isLoggedOut(this.origin(), family)) return
    return { family, checkpoint, expiredUnknown: true }
  }

  credentials(interactive = false, signal?: AbortSignal) {
    return this.tokens(interactive, signal)
  }

  async snapshot() {
    const root = await this.load()
    return root && (this.capability?.enabled === false ? root : await this.loadHost(root) ?? root)
  }

  async currentAccess(): Promise<string | undefined> {
    return (await this.snapshot())?.accessToken
  }

  async user(): Promise<MarketplaceUser | undefined> {
    return (await this.load())?.user
  }

  isLoggedOut(server: string, family: string) {
    return this.logoutJournal?.includes(server, family) ?? false
  }

  flushLogout() {
    return this.logoutJournal?.flush() ?? Promise.resolve(true)
  }

  logout(actor?: LogoutActor) {
    if (this.loggingOut) return this.loggingOut
    const origin = this.origin()
    const previous = this.signedOut.get(origin) ?? actor
    this.signedOut.set(origin, previous)
    this.invalidate()
    for (const listener of this.invalidated) listener()
    const journal = this.logoutJournal
    const pending = (async () => {
      if (!journal) {
        await this.lock(origin, () => this.remove(origin))
        this.signedOut.delete(origin)
        return true
      }
      const root = previous ? undefined : await this.load(true)
      const stored = root && (await this.loadHost(root) ?? root)
      const intent = previous ?? (stored && { server: origin, renewalId: stored.renewalId, token: stored.accessToken })
      if (intent) {
        this.signedOut.set(origin, intent)
        await journal.record({ origin: new URL(intent.server).origin, token: intent.token }, intent.renewalId)
      }
      this.signedOut.delete(origin)
      return cancellable(journal.flush(), AbortSignal.timeout(1_000)).catch(() => false)
    })().finally(() => {
      if (this.loggingOut === pending) this.loggingOut = undefined
    })
    this.loggingOut = pending
    return pending
  }

  async authorized<T>(task: (accessToken: string) => Promise<T>, interactive = true): Promise<T> {
    const first = await this.tokens(interactive)
    if (!first) throw new Error("marketplace-login-required")
    const epoch = this.epoch
    const base = this.base()
    try {
      return await task(first.accessToken)
    } catch (err) {
      if (!isUnauthorized(err)) throw err
    }
    this.assertContext(base, epoch)
    const attempt = startAttempt()
    const root = first.host ? await this.load() : undefined
    if (first.host && root?.renewalId !== first.renewalId) throw new Error("marketplace-session-expired")
    const next = root ? await this.hostAccess(root, attempt, first) : await this.refresh(first, true, attempt)
    if (!next || (first.user.id ?? first.user.name) !== (next.user.id ?? next.user.name))
      throw new Error("marketplace-session-expired")
    return task(next.accessToken)
  }

  private async tokens(interactive: boolean, signal?: AbortSignal): Promise<StoredTokens | undefined> {
    if (this.loggingOut) throw new LoginRecoveryError("LDAP_REQUIRED", "正在退出 LDAP")
    const origin = this.origin()
    if (this.signedOut.has(origin)) {
      if (!interactive) return undefined
      if (this.logoutJournal && !this.signedOut.get(origin))
        throw new MarketplaceLoginError("退出未完成，请先重试 LDAP 退出")
      await this.logout()
    }
    const pending = this.run
    if (pending) {
      const base = this.base(),
        epoch = this.epoch
      let stored: StoredTokens | undefined
      let syncTimeout: MarketplaceCredentialSyncTimeout | undefined
      try {
        stored = await cancellable(pending.promise, signal)
      } catch (error) {
        if (!interactive || pending.interactive || !(error instanceof LoginRecoveryError) || error.code !== "LDAP_REQUIRED")
          throw error
        if (error instanceof MarketplaceCredentialSyncTimeout) syncTimeout = error
      }
      this.assertContext(base, epoch)
      if (stored && this.isLoggedOut(base, stored.renewalId)) return undefined
      if (stored || !interactive || pending.interactive) return stored
      // 同步等待已到期，交互入口直接在设备锁下复核凭据。
      if (syncTimeout && !this.run) return this.startAccess(true, signal, syncTimeout)
      return this.tokens(true, signal)
    }
    return this.startAccess(interactive, signal)
  }

  private startAccess(interactive: boolean, signal?: AbortSignal, recovery?: DeviceRecovery) {
    signal?.throwIfAborted()
    const attempt = startAttempt()
    this.lastAttempt = attempt
    const run = this.resolve(interactive, attempt, signal, recovery).finally(() => {
      if (this.run?.promise === run) this.run = undefined
    })
    this.run = { interactive, attempt, promise: run }
    return run
  }

  private async resolve(interactive: boolean, attempt: Attempt, signal?: AbortSignal, recovery?: DeviceRecovery) {
    const base = this.base(),
      epoch = this.epoch
    if (recovery?.expiredUnknown && !await this.supportsHosts(base)) return this.authorizeDevice(base, epoch, attempt, signal, recovery)
    if (recovery?.expiredUnknown) recovery = undefined
    mark(attempt, "read-credentials")
    await this.switchOrigin(base, epoch, attempt)
    mark(attempt, "read-credentials")
    const stored = await this.load()
    this.assertContext(base, epoch)
    if (!recovery && stored) {
      try {
        const refreshed = await this.resolveStored(stored, base, epoch, attempt)
        if (refreshed) return refreshed
      } catch (error) {
        if (!interactive || !(error instanceof LoginRecoveryError) || error.code !== "LDAP_REQUIRED") throw error
        if (error instanceof MarketplaceCredentialSyncTimeout) recovery = error
        if (error instanceof RejectedHostLogin) recovery = { family: stored.renewalId, rejected: true }
      }
    }
    if (!interactive) return undefined
    signal?.throwIfAborted()
    const root = await this.authorizeDevice(base, epoch, attempt, signal, recovery)
    return root && await this.supportsHosts(base) ? this.hostAccess(root, attempt) : root
  }

  private async resolveStored(stored: StoredTokens, base: string, epoch: number, attempt: Attempt) {
    if (await this.supportsHosts(base)) return this.hostAccess(stored, attempt)
    this.assertContext(base, epoch)
    if (!this.writeback && renewalAt(stored) > Date.now() && await this.checkpointMatches(stored)) return stored
    return this.refresh(stored, false, attempt)
  }

  private async assertNoRecentDevice(stored?: StoredTokens) {
    if (!this.refreshScope) return
    const recent = await readCheckpoint(this.refreshScope, `${this.origin()}:device-issued`)
    if (recent && recent.expiresAt > Date.now() && recent.refresh !== stored?.renewalId &&
        !this.isLoggedOut(this.origin(), recent.refresh))
      throw new LoginRecoveryError("LDAP_RETRY", "其他窗口已完成 LDAP 授权，正在等待新凭据")
  }

  private async recordDevice(stored: StoredTokens) {
    if (!this.refreshScope) return
    // 新凭据族在 SecretStorage 缓存更新前也对共享同一设备锁的窗口可见。
    await writeCheckpoint(this.refreshScope, `${this.origin()}:device-issued`, {
      access: fingerprint(stored.accessToken), refresh: stored.renewalId, expiresAt: Date.now() + CREDENTIAL_SYNC_WAIT_MS,
    })
  }

  private async authorizeDevice(
    base: string, epoch: number, attempt: Attempt, signal?: AbortSignal, recovery?: DeviceRecovery,
  ) {
    const controller = new AbortController()
    this.controller = controller
    const active = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal
    const authorize = async () => {
      mark(attempt, "lock")
      const baseline = await this.lock(this.origin(), async () => {
        active.throwIfAborted()
        mark(attempt, "read-credentials")
        const observed = await this.deviceBaseline(recovery)
        if (!this.reusable(observed)) {
          await this.assertNoRecentDevice(observed.stored)
          if (recovery && !recovery.rejected) await this.assertCheckpointStable(recovery.family, recovery.checkpoint)
        }
        return observed
      })
      this.assertContext(base, epoch)
      active.throwIfAborted()
      const existing = this.reusable(baseline)
      if (existing) return existing
      mark(attempt, "device")
      return this.deviceLogin(active, attempt, baseline, recovery?.expiredUnknown === true)
    }
    try {
      // 设备锁覆盖申请到持久化，续期锁只覆盖快速的凭据复核。
      mark(attempt, "lock")
      return this.refreshScope
        ? await refreshLock(`${this.refreshScope}:${this.origin()}:device`, authorize, 100, 660_000, active)
        : await authorize()
    } catch (error) {
      if (active.aborted) return undefined
      throw error
    } finally {
      if (this.controller === controller) this.controller = undefined
    }
  }

  private async deviceBaseline(recovery?: DeviceRecovery, signal?: AbortSignal): Promise<DeviceBaseline> {
    try {
      const stored = await this.load(false, signal)
      const rejected = recovery?.rejected && recovery.family === stored?.renewalId ? true : undefined
      return { stored, rejected, family: stored?.renewalId, checkpoint: stored ? await this.readCheckpoint(stored.renewalId) : undefined }
    } catch (error) {
      if (!recovery?.expiredUnknown || !(error instanceof LoginRecoveryError) || error.code !== "LDAP_RETRY") throw error
      // 已过期且结果未知的摘要可以用于开始授权；写入前仍必须成功读取并复核当前凭据。
      return { family: recovery.family, checkpoint: recovery.checkpoint }
    }
  }

  private async checkpointMatches(stored: StoredTokens) {
    return verifies(stored, await this.readCheckpoint(stored.renewalId))
  }

  private reusable({ stored, checkpoint, rejected }: DeviceBaseline) {
    if (!rejected && stored && stored.accessExpiresAt > Date.now() && verifies(stored, checkpoint)) return stored
    return undefined
  }

  private async assertCheckpointStable(family: string, expected?: RefreshCheckpoint) {
    // SecretStorage 可能暂时读不到另一窗口写入的内容。摘要变更时保留那次写入。
    const current = await this.readCheckpoint(family)
    if (JSON.stringify(current) !== JSON.stringify(expected))
      throw new LoginRecoveryError("LDAP_RETRY", "其他窗口已更新 LDAP 凭据，请等待同步后重试")
  }

  private async newerDeviceCredential(baseline: DeviceBaseline, signal?: AbortSignal) {
    const observed = await this.deviceBaseline(undefined, signal)
    const current = this.reusable(observed)
    if (baseline.rejected && current?.renewalId === baseline.family) return undefined
    if (!current && baseline.family)
      await this.assertCheckpointStable(baseline.family, baseline.checkpoint)
    return current
  }

  private async verifyDeviceGrant(baseline: DeviceBaseline, signal: AbortSignal) {
    while (!signal.aborted) {
      try {
        return await cancellable(this.newerDeviceCredential(baseline, signal), signal)
      } catch (error) {
        if (signal.aborted) break
        if (!(error instanceof LoginRecoveryError) || error.code !== "LDAP_RETRY") throw error
        await pause(250, signal).catch((error) => { if (!signal.aborted) throw error })
      }
    }
    if (signal.reason?.name !== "TimeoutError") signal.throwIfAborted()
    // 设备授权已完成。储存暂时不可读时只能等待同一次核对，不能自动再申请设备码。
    throw new MarketplaceLoginError("LDAP 授权已确认，但暂时无法读取凭据存储。请在存储恢复后重新登录")
  }

  private async supportsHosts(base: string) {
    if (!this.negotiateHost || !this.hostId) return false
    if (this.capability?.base === base && this.capability.expires > Date.now()) return this.capability.enabled
    const response = await json<{ features?: { ldapHostCredentials?: boolean } }>(`${base}/api/v1/capabilities`, {
      method: "GET", signal: AbortSignal.timeout(5_000),
    }).catch((error) => {
      if (error.status === 404) return undefined
      throw new LoginRecoveryError("LDAP_RETRY", "暂时无法读取 LDAP 服务能力")
    })
    const enabled = response?.features?.ldapHostCredentials === true
    this.capability = { base, enabled, expires: Date.now() + 60_000 }
    return enabled
  }

  private hostKey() {
    return this.negotiateHost && this.hostId ? `${this.key()}.host.${this.hostId}` : undefined
  }

  private async loadHost(root: StoredTokens) {
    const key = this.hostKey()
    if (!key) return
    const stored = await this.read(key)
    if (!stored) return
    try {
      const value = JSON.parse(stored) as StoredTokens
      if (value.renewalId === root.renewalId && value.host?.familyId && (!root.user.id || value.user.id === root.user.id)) return value
    } catch {
      diagnostic("LDAP 宿主凭据格式无效", {}, "WARN", "auth.ldap")
    }
  }

  private async hostAccess(root: StoredTokens, attempt: Attempt, previous?: StoredTokens, exchange = false): Promise<StoredTokens> {
    const base = this.base(), epoch = this.epoch, origin = this.origin()
    const key = this.hostKey()
    if (!key || !this.hostId) throw new Error("LDAP 宿主未初始化")
    const family = `host:${root.renewalId}`
    const readRoot = async () => {
      this.assertContext(base, epoch)
      const current = await this.load()
      this.assertContext(base, epoch)
      if (!current || current.renewalId !== root.renewalId || this.isLoggedOut(origin, root.renewalId))
        throw new LoginRecoveryError("LDAP_RETRY", "LDAP 登录状态已变化")
      return current
    }
    const context = { base, origin, key, family, readRoot }
    const deadline = AbortSignal.timeout(CREDENTIAL_SYNC_WAIT_MS)
    for (;;) {
      mark(attempt, "lock")
      const plan = await this.planHost(context, exchange, previous)
      if (plan.ready) return plan.ready
      if (plan.wait) {
        mark(attempt, "checkpoint")
        if (await this.repairHostCheckpoint(context, plan.wait)) continue
        if (deadline.aborted) return this.hostAccess(root, attempt, previous, true)
        await pause(100, deadline).catch(() => undefined)
        continue
      }
      mark(attempt, "refresh-http")
      const action = plan.input.host ? "refresh" : "exchange"
      const response = await json<HostResponse>(`${base}/api/v1/auth/token/${action}`, {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({
          host: this.hostId, operationId: plan.operationId,
          ...(action === "exchange" ? { accessToken: plan.input.accessToken } : {}), refreshToken: plan.input.refreshToken,
        }),
      }).catch(async (error: unknown) => {
        const latest = await this.hostFailure(context, plan, error)
        return { latest } as const
      })
      if ("latest" in response)
        return response.latest ?? this.hostAccess(root, attempt, previous, true)
      return this.commitHost(context, root, plan, response, action, attempt)
    }
  }

  private planHost(context: HostContext, exchange: boolean, previous?: StoredTokens) {
    return this.lock(context.origin, async () => {
      const root = await context.readRoot()
      const child = await this.loadHost(root)
      const checkpoint = await this.readCheckpoint(context.family)
      if (!exchange && checkpoint && !checkpoint.pending && (!child || !verifies(child, checkpoint)))
        return { wait: { child, checkpoint } } as const
      if (child && !exchange && (previous ? previous.refreshToken !== child.refreshToken : renewalAt(child) > Date.now()) &&
        child.accessExpiresAt > Date.now()) return { ready: child } as const
      const input = exchange ? root : child ?? root
      const renewal = digest(input)
      const operation = checkpoint?.pending && checkpoint.refresh === renewal.refresh ? checkpoint.operationId : undefined
      const operationId = operation ?? randomUUID()
      if (!operation) await this.writeCheckpoint(context.family, { ...renewal, pending: true, operationId })
      return { input, operationId, expected: child?.refreshToken } as const
    })
  }

  private async repairHostCheckpoint(context: HostContext, { child, checkpoint }: { child?: StoredTokens; checkpoint: RefreshCheckpoint }) {
    if (!child?.host || child.accessExpiresAt <= Date.now() || !await this.hostStatus(context.base, child)) return false
    await this.lock(context.origin, async () => {
      const current = await this.loadHost(await context.readRoot())
      if (current?.refreshToken !== child.refreshToken) return
      await this.assertCheckpointStable(context.family, checkpoint)
      await this.writeCheckpoint(context.family, digest(current))
    })
    return true
  }

  private async hostFailure(context: HostContext, plan: HostRequest, error: unknown) {
    const latest = await this.lock(context.origin, async () => this.loadHost(await context.readRoot()))
    if (latest && latest.refreshToken !== plan.expected && latest.accessExpiresAt > Date.now()) return latest
    const { status, code } = (error ?? {}) as { status?: number; code?: string }
    if ((status === 401 || status === 409) && plan.input.host) return
    if (status === 401) throw new RejectedHostLogin("LDAP 登录已失效，请重新登录")
    if (code === "HOST_CREDENTIAL_LIMIT") throw new MarketplaceLoginError("当前 LDAP 登录已达到宿主数量上限")
    if (code === "HOST_CREDENTIAL_CHANGED" && await this.hostStatus(context.base, plan.input)) {
      await this.lock(context.origin, async () => {
        await context.readRoot()
        const marker = await this.readCheckpoint(context.family)
        if (marker?.operationId === plan.operationId)
          await this.writeCheckpoint(context.family, { ...marker, operationId: randomUUID() })
      })
    }
    throw new LoginRecoveryError("LDAP_RETRY", status === 409 ? "正在等待 LDAP 凭据同步" : "LDAP 续期暂未确认，正在重试")
  }

  private async commitHost(context: HostContext, root: StoredTokens, plan: HostRequest, response: HostResponse, action: string, attempt: Attempt) {
    const updated = this.fromResponse(response, root.renewalId)
    if (!response.familyId || !Number.isSafeInteger(response.generation) || response.generation < 1 ||
      (root.user.id && updated.user.id !== root.user.id) || (plan.input.host && (
        response.familyId !== plan.input.host.familyId || response.generation <= plan.input.host.generation
      ))) throw new MarketplaceLoginError("LDAP 宿主凭据与当前账号不一致")
    updated.host = { familyId: response.familyId, generation: response.generation }
    mark(attempt, "lock")
    return this.lock(context.origin, async () => {
      const current = await context.readRoot()
      const latest = await this.loadHost(current)
      if (latest?.host?.familyId === response.familyId && latest.host.generation >= response.generation) return latest
      const checkpoint = await this.readCheckpoint(context.family)
      if (checkpoint?.operationId !== plan.operationId ||
        (latest && latest.refreshToken !== plan.expected) || this.isLoggedOut(context.origin, root.renewalId))
        throw new LoginRecoveryError("LDAP_RETRY", "其他窗口已更新 LDAP 登录")
      mark(attempt, "save-credentials")
      await this.secrets.store(context.key, JSON.stringify(updated))
      await context.readRoot()
      await this.writeCheckpoint(context.family, digest(updated))
      diagnostic("LDAP 宿主凭据已更新", { requestId: attempt.requestId, action, generation: response.generation,
        duration: Math.round(performance.now() - attempt.started) }, "INFO", "auth.ldap")
      return updated
    })
  }

  private async hostStatus(base: string, stored: StoredTokens) {
    const current = await json<{ familyId: string; userId: string; generation: number }>(`${base}/api/v1/auth/token/status`, {
      method: "POST", headers: { "content-type": "application/json" }, signal: AbortSignal.timeout(3_000),
      body: JSON.stringify({ accessToken: stored.accessToken, refreshToken: stored.refreshToken, host: stored.host ? this.hostId : undefined }),
    }).catch(() => undefined)
    return !!current && (!stored.user.id || current.userId === stored.user.id) &&
      (!stored.host || current.familyId === stored.host.familyId && current.generation === stored.host.generation)
  }

  private async refresh(previous: StoredTokens, clearOnFailure: boolean, attempt: Attempt) {
    const base = this.base(), epoch = this.epoch, origin = this.origin()
    const signal = AbortSignal.timeout(CREDENTIAL_SYNC_WAIT_MS)
    for (;;) {
      mark(attempt, "lock")
      const step = await this.lock(origin, async () => {
        this.assertContext(base, epoch)
        mark(attempt, "read-credentials")
        const stored = await this.load()
        this.assertContext(base, epoch)
        const writeback = this.writeback
        if (writeback?.base === base && writeback.epoch === epoch) {
          if (stored?.refreshToken === writeback.previous || stored?.refreshToken === writeback.stored.refreshToken)
            return { ready: await this.commitRotation(writeback.stored, base, epoch, attempt, stored.refreshToken === writeback.stored.refreshToken) } as const
          this.writeback = undefined
        }
        if (!stored) return { ready: undefined } as const
        mark(attempt, "checkpoint")
        const checkpoint = await this.readCheckpoint(stored.renewalId)
        if (checkpoint && !verifies(stored, checkpoint)) {
          if (checkpoint.pending && fingerprint(stored.accessToken) === checkpoint.access &&
            (checkpoint.pendingUntil ?? 0) <= Date.now()) throw new MarketplaceReauthenticationRequired()
          return { waiting: { stored, checkpoint } } as const
        }
        if (stored.accessToken !== previous.accessToken) {
          if (stored.accessExpiresAt > Date.now()) return { ready: stored } as const
          throw new LoginRecoveryError("LDAP_RETRY", "正在同步 LDAP 凭据")
        }
        if (stored.refreshExpiresAt <= Date.now()) {
          if (!clearOnFailure) throw new MarketplaceReauthenticationRequired("LDAP 登录已到期，请重新登录")
          await this.secrets.delete(this.key())
          return { ready: undefined } as const
        }
        const pending = { ...digest(stored), pending: true, pendingUntil: Date.now() + 15_000, operationId: randomUUID() }
        await this.writeCheckpoint(stored.renewalId, pending)
        return { stored, pending } as const
      })
      if ("ready" in step) return step.ready
      if (step.stored) return this.rotate(step.stored, step.pending, base, epoch, origin, attempt)
      const { stored, checkpoint } = step.waiting
      mark(attempt, "checkpoint")
      try {
        await pause(100, signal)
      } catch {
        diagnostic("LDAP 凭据同步超时", {
          ...this.recoveryStage, phase: "checkpoint", code: "LDAP_CREDENTIAL_SYNC_TIMEOUT", timeoutMs: CREDENTIAL_SYNC_WAIT_MS,
        }, "WARN", "auth.ldap")
        throw new MarketplaceCredentialSyncTimeout(stored.renewalId, checkpoint)
      }
    }
  }

  private lock<T>(origin: string, task: () => Promise<T>): Promise<T> {
    const acquire = () => this.sharedLock(origin, task)
    const run = this.mutation ? this.mutation.then(acquire, acquire) : acquire()
    this.mutation = run
    const finish = () => { if (this.mutation === run) this.mutation = undefined }
    void run.then(finish, finish)
    return run
  }

  private sharedLock<T>(origin: string, task: () => Promise<T>): Promise<T> {
    return this.refreshScope
      ? refreshLock(`${this.refreshScope}:${origin}`, task, 100, 8_000).catch((error) => {
        if (error instanceof Error && error.message === "等待其他窗口刷新 LDAP 登录超时，请稍后重试")
          throw new LoginRecoveryError("LDAP_RETRY", error.message)
        throw error
      })
      : task()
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

  private async rotate(stored: StoredTokens, pending: RefreshCheckpoint, base: string, epoch: number, origin: string, attempt: Attempt) {
    this.assertContext(base, epoch)
    const started = Date.now()
    mark(attempt, "refresh-http", { remainingMs: stored.accessExpiresAt - started })
    let response: TokenResponse
    try {
      response = await json<TokenResponse>(`${base}/api/v1/auth/token/refresh`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ refreshToken: stored.refreshToken }),
      })
    } catch (error) {
      diagnostic("LDAP 续期失败", { requestId: attempt.requestId, duration: Date.now() - started, phase: attempt.phase }, "WARN", "auth.ldap")
      return this.lock(origin, async () => {
        this.assertContext(base, epoch)
        const latest = await this.load()
        if (!latest) return
        if (latest.refreshToken !== stored.refreshToken) {
          if (latest.accessExpiresAt > Date.now()) return latest
          throw new LoginRecoveryError("LDAP_RETRY", "其他窗口已更新 LDAP 凭据，请重试")
        }
        await this.assertCheckpointStable(stored.renewalId, pending)
        if (isUnauthorized(error)) {
          await this.secrets.delete(this.key())
          return
        }
        if (error && typeof error === "object" && "refreshState" in error && error.refreshState === "unchanged") {
          await this.writeCheckpoint(stored.renewalId, digest(stored))
          throw new LoginRecoveryError("LDAP_RETRY", "LDAP 服务暂时不可用，正在等待恢复")
        }
        await this.writeCheckpoint(stored.renewalId, { ...digest(stored), pending: true })
        throw new MarketplaceReauthenticationRequired()
      })
    }
    this.assertContext(base, epoch)
    const updated = this.fromResponse(response, stored.renewalId)
    return this.lock(origin, async () => {
      this.assertContext(base, epoch)
      const latest = await this.load()
      this.assertContext(base, epoch)
      if (!latest) return
      if (latest.refreshToken !== stored.refreshToken) {
        if (latest.accessExpiresAt > Date.now()) return latest
        throw new LoginRecoveryError("LDAP_RETRY", "其他窗口已更新 LDAP 凭据，请重试")
      }
      await this.assertCheckpointStable(stored.renewalId, pending)
      this.writeback = { base, epoch, previous: stored.refreshToken, stored: updated }
      return this.commitRotation(updated, base, epoch, attempt)
    })
  }

  private async commitRotation(stored: StoredTokens, base: string, epoch: number, attempt: Attempt, persisted = false) {
    mark(attempt, "save-credentials", { httpStatus: 200 })
    try {
      await this.persist(stored, base, epoch, persisted)
    } catch {
      this.assertContext(base, epoch)
      throw new LoginRecoveryError("LDAP_RETRY", "保存 LDAP 续期凭据失败，正在重试")
    }
    this.writeback = undefined
    diagnostic("LDAP 续期成功", {
      requestId: attempt.requestId, phase: attempt.phase, duration: Math.round(performance.now() - attempt.started),
      remainingMs: stored.accessExpiresAt - Date.now(),
    }, "INFO", "auth.ldap")
    return stored
  }

  private async deviceLogin(signal: AbortSignal, attempt: Attempt, baseline: DeviceBaseline, waitForReadback: boolean) {
    const base = this.base(),
      epoch = this.epoch
    const controller = new AbortController()
    this.controller = controller
    const active = AbortSignal.any([signal, controller.signal])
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
              if (response.ok) {
                this.publishDevice()
                mark(attempt, "save-credentials", { httpStatus: response.status })
                const stored = this.fromResponse(payload as unknown as TokenResponse)
                // 同一次系统读取可能与其他工作台 RPC 一起迟到。签发后继续等待尚未完成的读取，
                // 不按后台读取的五秒预算丢弃结果。注销、切换服务与新凭据到期均会结束本次提交。
                const budget = Math.min(120_000, Math.max(0, stored.accessExpiresAt - Date.now()))
                const commit = waitForReadback ? AbortSignal.any([active, AbortSignal.timeout(budget)]) : active
                if (waitForReadback) this.grantDeadline = performance.now() + budget
                if (waitForReadback) await this.verifyDeviceGrant(baseline, commit)
                return await this.lock(this.origin(), async () => {
                  commit.throwIfAborted()
                  this.assertContext(base, epoch)
                  const newer = await this.newerDeviceCredential(baseline, commit)
                  this.assertContext(base, epoch)
                  commit.throwIfAborted()
                  if (newer) return newer
                  try {
                    await this.persist(stored, base, epoch, false, waitForReadback ? commit : undefined)
                    await this.recordDevice(stored)
                  } catch {
                    throw new MarketplaceLoginError("无法保存 LDAP 登录凭据，请检查 VS Code 凭据存储")
                  }
                  return stored
                })
              }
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
        this.grantDeadline = 0
        this.controller = undefined
        this.publishDevice()
      }
    }
  }

  private fromResponse(response: TokenResponse, renewalId?: string): StoredTokens {
    if (!response.accessToken || !response.refreshToken || !response.user?.displayName ||
        !Number.isFinite(response.expiresIn) || response.expiresIn <= 0 ||
        !Number.isFinite(response.refreshExpiresIn) || response.refreshExpiresIn <= 0) {
      throw new Error("ChipMate Server 返回了无效的设备登录凭据。")
    }
    const now = Date.now()
    const ttl = response.expiresIn * 1000
    return {
      accessToken: response.accessToken,
      refreshToken: response.refreshToken,
      // 同一 SSH 主机上可能有不同 VS Code 客户端，各自持有独立的 SecretStorage。
      renewalId: renewalId ?? fingerprint(response.refreshToken),
      accessExpiresAt: now + ttl,
      refreshAfter: now + ttl - Math.min(120_000, ttl / 4),
      refreshExpiresAt: now + response.refreshExpiresIn * 1_000,
      user: { name: response.user.displayName, ...(response.user.id ? { id: response.user.id } : {}) },
    }
  }

  // 调用方持有该服务的跨窗口锁，进行中的系统写入不能被另一次写入越过。
  private async persist(stored: StoredTokens, base: string, epoch: number, persisted = false, signal?: AbortSignal) {
    const origin = new URL(base).origin.toLocaleLowerCase()
    const active = await this.read(this.activeOriginKey, signal)
    signal?.throwIfAborted()
    this.assertContext(base, epoch)
    if (active && active !== origin) throw new LoginRecoveryError("LDAP_RETRY", "LDAP 服务已切换，等待重新验证")
    if (this.isLoggedOut(origin, stored.renewalId)) throw new LoginRecoveryError("LDAP_REQUIRED", "LDAP 已退出")
    if (!persisted) await this.secrets.store(this.key(origin), JSON.stringify(stored))
    this.assertContext(base, epoch)
    if (this.isLoggedOut(origin, stored.renewalId)) throw new LoginRecoveryError("LDAP_REQUIRED", "LDAP 已退出")
    await this.writeCheckpoint(stored.renewalId, { access: fingerprint(stored.accessToken), refresh: fingerprint(stored.refreshToken), expiresAt: stored.accessExpiresAt })
    this.assertContext(base, epoch)
  }

  private async read(key: string, signal?: AbortSignal) {
    const timeout = signal ?? AbortSignal.timeout(5_000)
    try {
      return await cancellable(Promise.resolve(this.secrets.get(key)), timeout)
    } catch (error) {
      diagnostic("LDAP 凭据存储读取未完成", {
        phase: "read-credentials", reason: timeout.aborted ? "等待超时" : "存储拒绝",
        stage: key === this.activeOriginKey ? "服务归属" : "账号凭据",
        type: error instanceof TypeError ? "TypeError" : "其他",
      }, "WARN", "auth.ldap")
      throw new LoginRecoveryError("LDAP_RETRY", "读取 LDAP 凭据存储失败，请检查 VS Code 凭据存储")
    }
  }

  private async load(includeLoggedOut = false, signal?: AbortSignal): Promise<StoredTokens | undefined> {
    const raw = await this.read(this.key(), signal)
    if (!raw) {
      diagnostic("LDAP 共享凭据不可用", { remoteName: vscode.env.remoteName ?? "local", scope: createHash("sha256").update(this.origin()).digest("hex").slice(0, 12) }, "INFO", "auth.ldap")
      return undefined
    }
    try {
      const value = JSON.parse(raw) as StoredTokens
      if (!value.accessToken || !value.refreshToken || !value.user?.name) throw new Error("invalid")
      value.renewalId ??= fingerprint(value.refreshToken)
      return includeLoggedOut || !this.isLoggedOut(this.origin(), value.renewalId) ? value : undefined
    } catch {
      diagnostic("LDAP 凭据格式无效", {}, "WARN", "auth.ldap")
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

  private async switchOrigin(base: string, epoch: number, attempt: Attempt) {
    const current = this.origin()
    const active = async () => (await this.read(this.activeOriginKey))?.trim().toLocaleLowerCase()
    const previous = await active()
    this.assertContext(base, epoch)
    if (previous === current) return
    mark(attempt, "lock")
    await this.lock("active-origin", async () => {
      const old = await active()
      this.assertContext(base, epoch)
      if (old === current) return
      if (old) {
        mark(attempt, "lock")
        await this.sharedLock(old, () => this.remove(old))
      }
      this.assertContext(base, epoch)
      mark(attempt, "save-credentials")
      await this.secrets.store(this.activeOriginKey, current)
    })
  }

  private async remove(origin: string) {
    const key = this.key(origin)
    const raw = await this.read(key)
    if (raw) {
      try {
        const stored = JSON.parse(raw) as StoredTokens
        if (stored.accessToken) {
          await fetch(`${origin}/api/v1/auth/token/revoke`, {
            method: "POST",
            redirect: "error",
            signal: AbortSignal.timeout(15000),
            headers: { authorization: `Bearer ${stored.accessToken}` },
          }).catch(() => undefined)
        }
      } catch {
        // 损坏的旧 Origin 凭据会在下面直接清除，不能阻断新 Server 登录。
      }
    }
    await this.secrets.delete(key)
  }
}

async function json<T>(url: string, init: RequestInit) {
  const response = await fetch(url, { ...init, redirect: "error", signal: init.signal ?? AbortSignal.timeout(15000) })
  const payload = (await response.json().catch(() => ({}))) as Record<string, unknown>
  if (!response.ok) {
    const error = new Error(typeof payload.message === "string" ? payload.message : `HTTP ${response.status}`) as Error & {
      status?: number
      code?: string
      refreshState?: string
    }
    error.status = response.status
    if (typeof payload.code === "string") error.code = payload.code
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
  const auth = new MarketplaceAuth(secrets, base, true)
  shared.set(secrets, auth)
  return auth
}
