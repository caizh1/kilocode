import { LoginRecoveryError, pause } from "@opencode-ai/core/chipmate/login-recovery"
import { randomUUID, createHash } from "node:crypto"
import { mkdir, open, readFile, rename, writeFile, truncate, stat } from "node:fs/promises"
import path from "node:path"
import { Flock } from "@opencode-ai/core/util/flock"
import { daemonHealth } from "@opencode-ai/core/chipmate/daemon-health"
import { editorAccount, type EditorCredentials } from "@opencode-ai/core/chipmate/editor-service"
import { storageStartupReason } from "@opencode-ai/core/chipmate/storage-migration/startup-error"
import { spawn } from "../../util/process"
import { parseServerPort, ServerStartupError } from "./server-utils"
import { MarketplaceReauthenticationRequired } from "../marketplace/auth"

type State = {
  pid: number
  port: number
  password: string
  control: string
  scope: string
  runId: string
  processStart?: string
  startedAt?: number
}
const attachWait = 30_000
const startupBudget = 90_000
type Options = {
  signal?: AbortSignal
  cli: string
  hash: string
  storage: string
  env: NodeJS.ProcessEnv
  runId: string
  credentials(): Promise<EditorCredentials>
  onCredentialsChanged?(listener: () => void): { dispose(): void }
  onCredentialsAttached?(token: string): void
  lost(): void
}

const volatile = new Set([
  "PWD", "OLDPWD", "SHLVL", "_", "CHIPMATE_PARENT_PID", "CHIPMATE_SERVER_PASSWORD",
  "SSH_CLIENT", "SSH_CONNECTION", "SSH_TTY",
  "CHIPMATE_MACHINE_ID",
  "CHIPMATE_AI_RELAY_URL", "CHIPMATE_AI_RELAY_KEY", "CHIPMATE_DIAGNOSTICS_RUN_ID",
  "CHIPMATE_DIAGNOSTICS_WORKSPACE", "CHIPMATE_MEMORY_DEBUG_RUN_ID", "CHIPMATE_MEMORY_DEBUG_DIR", "CHIPMATE_VSCODE_EMPTY_WORKSPACE_DIR",
])
export function editorScope(hash: string, storage: string, account: string, env: NodeJS.ProcessEnv) {
  const settings = Object.entries(env).filter(([key, value]) => !volatile.has(key) && !key.startsWith("VSCODE_") && value !== undefined)
    .sort(([a], [b]) => a.localeCompare(b))
  return createHash("sha256").update(JSON.stringify([hash, path.resolve(storage), account, settings])).digest("hex")
}
function alive(pid: number) {
  try { process.kill(pid, 0); return true } catch (error) { return (error as NodeJS.ErrnoException).code === "EPERM" }
}
export function parseEditorProcessStat(record: string) {
  const end = record.lastIndexOf(")")
  if (end < 0) return
  const fields = record.slice(end + 1).trim().split(/\s+/)
  const state = fields[0]
  const ticks = fields[19]
  if (!/^[A-Za-z]$/.test(state ?? "") || !/^\d+$/.test(ticks ?? "")) return
  return { exited: state === "Z" || state === "X" || state === "x", ticks }
}

async function linuxProcess(pid: number): Promise<{ exited: boolean; start?: string } | undefined> {
  if (process.platform !== "linux") return
  try {
    const info = parseEditorProcessStat(await readFile(`/proc/${pid}/stat`, "utf8"))
    if (!info || info.exited) return info
    const boot = (await readFile("/proc/sys/kernel/random/boot_id", "utf8")).trim()
    return { ...info, start: `${boot}:${info.ticks}` }
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === "ENOENT" || code === "ESRCH") return { exited: !alive(pid) }
    if (code !== "EACCES" && code !== "EPERM") throw error
  }
}

async function registeredProcessAlive(state: State) {
  if (!alive(state.pid)) return false
  const process = await linuxProcess(state.pid)
  return !process?.exited && (!state.processStart || !process?.start || state.processStart === process.start)
}

async function atomic(file: string, value: State) {
  const temporary = `${file}.${process.pid}.tmp`
  await writeFile(temporary, JSON.stringify(value), { mode: 0o600 })
  await rename(temporary, file)
}

/** 启动失败明确报错；只有用户显式选择 isolated 才允许启动独立实例。 */
async function reusableState(file: string, scope: string, signal?: AbortSignal): Promise<State | undefined> {
  let state: State
  try { state = JSON.parse(await readFile(file, "utf8")) as State } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return
    throw error
  }
  if (!Number.isSafeInteger(state.pid) || state.pid <= 0 || state.scope !== scope ||
    (state.startedAt !== undefined && (!Number.isSafeInteger(state.startedAt) || state.startedAt <= 0)))
    throw new Error("共享服务登记无效；未启动额外进程")
  if (!await registeredProcessAlive(state)) return
  if (!state.port) {
    // 启动宿主已退出时，接管仍存活进程的就绪登记。
    try {
      return await waitForReady(file, state, signal)
    } catch (error) {
      if (error instanceof SharedEditorStartupExpired && await retirePendingProcess(state)) return undefined
      throw error
    }
  }
  if (!(await daemonHealth(`http://127.0.0.1:${state.port}`, state.password))?.healthy)
    throw new Error("已有共享进程尚未就绪或失去响应；未启动重复后端，请稍后重试")
  await verifyControl(state)
  return state
}

async function verifyControl(state: State) {
  const url = controlURL(state.control)
  const response = await fetch(`${url.origin}/health`, { redirect: "error", signal: AbortSignal.timeout(2000), headers: { authorization: `Basic ${Buffer.from(`chipmate:${state.password}`).toString("base64")}` } })
  const health = await response.json() as { pid?: number; scope?: string }
  if (!response.ok || health.pid !== state.pid || health.scope !== state.scope) throw new Error("共享控制端身份不匹配，未启动备用进程")
}

function controlURL(value: string) {
  const url = new URL(value)
  if (url.protocol !== "http:" || url.hostname !== "127.0.0.1" || !url.port || url.username || url.password)
    throw new Error("共享控制端必须是本机回环地址")
  return url
}

async function waitForReady(file: string, state: State, signal?: AbortSignal, spawnError?: () => Error | undefined) {
  const started = state.startedAt
  const remaining = () => started === undefined ? attachWait : started + startupBudget - Date.now()
  const timeout = AbortSignal.timeout(Math.max(1, Math.min(attachWait, remaining())))
  const active = signal ? AbortSignal.any([signal, timeout]) : timeout
  const root = path.dirname(file)
  const logfile = path.join(root, "server.log")
  const buffer = Buffer.alloc(256 * 1024)
  await using log = await open(logfile, "r")
  while (!active.aborted) {
    const failure = spawnError?.()
    if (failure) throw failure
    if (!await registeredProcessAlive(state)) {
      const { bytesRead } = await log.read(buffer, 0, buffer.length, 0)
      const reason = storageStartupReason(buffer.toString("utf8", 0, bytesRead)) ?? "共享后端在启动期间退出"
      throw new ServerStartupError(reason, `${reason}\n后端日志：${logfile}`)
    }
    const { bytesRead } = await log.read(buffer, 0, buffer.length, 0)
    const port = parseServerPort(buffer.toString("utf8", 0, bytesRead))
    if (port !== null && (await daemonHealth(`http://127.0.0.1:${port}`, state.password))?.healthy) {
      const control = JSON.parse(await readFile(path.join(root, "control.json"), "utf8")) as
        { url: string; pid: number; scope: string }
      if (control.pid !== state.pid || control.scope !== state.scope) throw new Error("共享控制端身份不匹配")
      const ready = { ...state, port, control: control.url }
      await verifyControl(ready)
      signal?.throwIfAborted()
      await atomic(file, ready)
      return ready
    }
    await pause(100, active).catch((error) => { if (!timeout.aborted || signal?.aborted) throw error })
  }
  signal?.throwIfAborted()
  if (started !== undefined && remaining() > 0) {
    throw new SharedEditorStarting("共享后端仍在启动，下一次连接将继续等待同一个进程")
  }
  throw new SharedEditorStartupExpired("共享后端启动超时；未回退到独立进程")
}

async function retirePendingProcess(state: State) {
  if (!state.processStart || state.startedAt === undefined || state.port) return false
  const processInfo = await linuxProcess(state.pid)
  if (processInfo?.start !== state.processStart || processInfo.exited) return false
  // 仅回收带有本次启动登记、且仍是同一个 Linux 进程的失败实例。
  try {
    process.kill(state.pid, "SIGTERM")
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error
    return true
  }
  const deadline = Date.now() + 5_000
  while (Date.now() < deadline && await registeredProcessAlive(state)) {
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
  return !await registeredProcessAlive(state)
}

class SharedEditorStarting extends Error {}
class SharedEditorStartupExpired extends Error {}

export class SharedEditor {
  readonly id = randomUUID()
  private timer?: ReturnType<typeof setInterval>
  private heartbeat?: ReturnType<typeof setInterval>
  private lastHeartbeat = performance.now()
  private subscription?: { dispose(): void }
  private stopped = false
  private closed = false
  private closing?: Promise<void>
  private refreshTask?: Promise<void>
  private dirty = false
  private constructor(readonly state: State, private readonly options: Options, private readonly log: string) {}

  static async connect(options: Options) {
    options.signal?.throwIfAborted()
    const credentials = await options.credentials()
    const account = editorAccount(credentials.server, credentials.userId)
    const scope = editorScope(options.hash, options.storage, account, options.env)
    const root = path.join(options.storage, "shared-servers", scope)
    await mkdir(root, { recursive: true, mode: 0o700 })
    return Flock.withLock("chipmate-daemon", async () => {
      options.signal?.throwIfAborted()
      const file = path.join(root, "server.json")
      const log = path.join(root, "server.log")
      const reused = await reusableState(file, scope, options.signal)
      const launched = reused ? undefined : await this.launch(options, scope, account, root)
      const state = reused ?? launched!.state
      const connection = new SharedEditor(state, options, log)
      try {
        const credentials = await options.credentials()
        options.signal?.throwIfAborted()
        await connection.send("attach", { credentials, pid: process.pid })
        options.onCredentialsAttached?.(credentials.token)
      } catch (error) {
        if (launched?.child.pid) {
          launched.child.kill("SIGTERM")
          const deadline = Date.now() + 5_000
          while (Date.now() < deadline && await registeredProcessAlive(launched.state)) await new Promise((resolve) => setTimeout(resolve, 100))
          if (await registeredProcessAlive(launched.state)) launched.child.kill("SIGKILL")
        }
        throw error
      }
      connection.subscription = options.onCredentialsChanged?.(() => { connection.dirty = true; void connection.refresh() })
      connection.heartbeat = setInterval(() => {
        if (!connection.stopped) void connection.send("heartbeat").then(
          () => { connection.lastHeartbeat = performance.now() },
          (error: unknown) => {
            if (error instanceof SharedEditorClientMissing) {
              void connection.refresh()
              return
            }
            if (performance.now() - connection.lastHeartbeat >= 60_000) void connection.lost()
          },
        )
      }, 10_000)
      connection.heartbeat.unref()
      connection.timer = setInterval(() => { void connection.refresh() }, 10_000)
      connection.timer.unref()
      return connection
    }, { dir: root, timeoutMs: 45_000 })
  }

  private static async launch(options: Options, scope: string, account: string, root: string) {
    const file = path.join(root, "server.json")
    const log = path.join(root, "server.log")
    const password = randomUUID()
    await writeFile(log, "", { mode: 0o600 })
    const descriptor = await open(log, "a", 0o600)
    const child = (() => {
      try { return spawn(options.cli, ["serve", "--port", "0", "--hostname", "127.0.0.1"], {
      cwd: options.storage,
      env: { ...options.env, CHIPMATE_SERVER_PASSWORD: password, CHIPMATE_PARENT_PID: "",
        CHIPMATE_SHARED_EDITOR: "1", CHIPMATE_SHARED_EDITOR_DIRECTORY: root,
        CHIPMATE_SHARED_EDITOR_SCOPE: scope, CHIPMATE_SHARED_EDITOR_ACCOUNT: account,
        // 共享 CLI 使用自身持久化的机器标识，避免依附首个 VS Code 窗口。
        CHIPMATE_MACHINE_ID: "",
        CHIPMATE_VSCODE_EMPTY_WORKSPACE_DIR: options.storage,
        CHIPMATE_AI_RELAY_URL: "", CHIPMATE_AI_RELAY_KEY: "", CHIPMATE_DIAGNOSTICS_WORKSPACE: "" },
      stdio: ["ignore", descriptor.fd, descriptor.fd], detached: true,
      }) } catch (error) {
        void descriptor.close().catch((failure) => console.warn("[ChipMate New] 关闭共享日志句柄失败", failure))
        throw error
      }
    })()
    let failure: Error | undefined
    child.once("error", (error) => { failure = error })
    try { await descriptor.close() } catch (error) { child.kill("SIGTERM"); throw error }
    if (!child.pid) throw new Error("共享后端创建失败")
    child.unref()
    const state: State = { pid: child.pid, port: 0, password, control: "", scope, runId: options.runId, startedAt: Date.now() }
    // 启动期间也登记 PID；宿主崩溃后其他窗口不能把仍存活的进程当作不存在。
    try {
      const process = await linuxProcess(child.pid)
      if (process?.start) state.processStart = process.start
      await atomic(file, state)
      return { state: await waitForReady(file, state, options.signal, () => failure), child }
    } catch (error) {
      if (error instanceof SharedEditorStarting || options.signal?.aborted) throw error
      child.kill("SIGTERM")
      const deadline = Date.now() + 5_000
      while (Date.now() < deadline && await registeredProcessAlive(state)) await new Promise((resolve) => setTimeout(resolve, 100))
      if (await registeredProcessAlive(state)) child.kill("SIGKILL")
      throw error
    }
  }

  private async send(action: string, body: object = {}) {
    const endpoint = new URL(this.state.control)
    if (endpoint.protocol !== "http:" || endpoint.hostname !== "127.0.0.1" || !endpoint.port || endpoint.username || endpoint.password)
      throw new Error("共享控制端必须是本机回环地址")
    const response = await fetch(`${this.state.control}/${action}`, {
      method: "POST", redirect: "error",
      headers: { authorization: `Basic ${Buffer.from(`chipmate:${this.state.password}`).toString("base64")}`, "content-type": "application/json" },
      body: JSON.stringify({ id: this.id, ...body }), signal: AbortSignal.timeout(5_000),
    })
    if (action === "heartbeat" && response.status === 404) throw new SharedEditorClientMissing()
    if (!response.ok) throw new Error(action === "maintenance" && response.status === 409
      ? "其他窗口仍在使用共享后端，不能进行聊天历史维护"
      : `共享连接${action}失败（${response.status}），未启动备用进程`)
  }

  private refresh(): Promise<void> {
    if (this.refreshTask) return this.refreshTask
    if (this.stopped) return Promise.resolve()
    this.dirty = false
    const task = this.renew().finally(() => {
      if (this.refreshTask !== task) return
      this.refreshTask = undefined
      if (this.dirty && !this.stopped) void this.refresh()
    })
    this.refreshTask = task
    return task
  }

  private async renew() {
    try {
      const credentials = await this.options.credentials()
      if (this.stopped) return
      await this.send("attach", { credentials, pid: process.pid })
      this.lastHeartbeat = performance.now()
      this.options.onCredentialsAttached?.(credentials.token)
      if ((await stat(this.log)).size > 64 * 1024 * 1024) await truncate(this.log, 0)
    } catch (error) {
      if (this.stopped) return
      if (error instanceof LoginRecoveryError && error.code === "LDAP_REQUIRED" && !(error instanceof MarketplaceReauthenticationRequired)) {
        await this.lost()
        return
      }
      console.warn("[ChipMate New] 共享凭据登记暂未完成", { reason: error instanceof Error ? error.name : "未知错误" })
    }
  }

  private async lost() {
    if (this.stopped) return
    this.stopped = true
    clearInterval(this.timer)
    clearInterval(this.heartbeat)
    this.subscription?.dispose()
    try { await this.send("detach") } catch { console.warn("[ChipMate New] 失效共享连接等待后端回收") }
    this.options.lost()
  }

  close(action: "detach" | "revoke" | "maintenance" = "detach") {
    if (this.closed) return Promise.resolve()
    return this.closing ??= this.finishClose(action).then(() => { this.closed = true }).finally(() => { this.closing = undefined })
  }

  private async finishClose(action: "detach" | "revoke" | "maintenance") {
    // 维护失败时保持原连接可用，不能先注销自己再发现还有其他窗口。
    this.stopped = true
    await this.refreshTask
    try { await this.send(action) } catch (error) {
      if (action === "maintenance") this.stopped = false
      else if (this.timer) clearInterval(this.timer)
      throw error
    }
    if (this.timer) clearInterval(this.timer)
    clearInterval(this.heartbeat)
    this.subscription?.dispose()
    if (action !== "maintenance") return
    const deadline = Date.now() + 8_000
    while (Date.now() < deadline && await registeredProcessAlive(this.state)) await new Promise((resolve) => setTimeout(resolve, 100))
    if (await registeredProcessAlive(this.state)) throw new Error("共享后端未在宽限期内结束，已取消历史维护")
  }
}

class SharedEditorClientMissing extends Error {}
