import { SharedEditor } from "./shared-editor"
import { enterpriseLogin } from "../enterprise-login"
import { DiagnosticStderr } from "../diagnostics/stderr"
import { diagnosticsEnvironment } from "../diagnostics/record"
import { type ChildProcess } from "child_process"
import { spawn } from "../../util/process"
import * as crypto from "crypto"
import * as fs from "fs"
import * as path from "path"
import * as vscode from "vscode"
import { PRODUCT } from "../../chipmate/identity"
import { originalStorage } from "../../chipmate/storage"
import { resolveLanceDBEnv, resolveLocalBwrapEnv, resolveTreeSitterEnv } from "./cli-resources"
import { t } from "./i18n"
import { parseServerPort, ServerStartupError } from "./server-utils"
import { storageStartupReason } from "@opencode-ai/core/chipmate/storage-migration/startup-error"
import { internalOfflineEnv } from "../../shared/internal-offline"
import { appendIndexingStderr, indexingOutput } from "../indexing-output"
import * as MemoryDebug from "../memory-debug"
import { chipmateServerEndpoints } from "../chipmate-server"
export { isIndexingDiagnosticLine } from "../indexing-output"
export { ServerStartupError } from "./server-utils"

export interface ServerInstance {
  clientId?: string
  port: number
  password: string
  process?: ChildProcess
  runId: string
}

const STARTUP_TIMEOUT_SECONDS = 30

type WorkspaceFolderLike = { uri: { fsPath: string } }
export type ServerExitInfo = {
  code: number | null
  signal: NodeJS.Signals | null
  stderr: string[]
  cliPath: string
  pid?: number
  runId: string
  expected: boolean
  phase: "starting" | "running"
  arch: string
  cliHash: string
  crash?: "access-violation"
}
type ServerExitListener = (info: ServerExitInfo) => void

export function serverDetached(platform: NodeJS.Platform = process.platform): boolean {
  return platform !== "win32"
}

export function isAccessViolation(code: number | null): boolean {
  return code !== null && code >>> 0 === 0xc0000005
}

export function isWindowsArm(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (platform !== "win32") return false
  return [env.PROCESSOR_ARCHITECTURE, env.PROCESSOR_ARCHITEW6432, env.PROCESSOR_IDENTIFIER].some((value) =>
    /arm64|armv8/i.test(value ?? ""),
  )
}

export function resolveCliPath(
  root: string,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  exists: (file: string) => boolean = fs.existsSync,
): string {
  const paths = platform === "win32" ? path.win32 : path
  const bin = paths.join(root, "bin")
  const arm = paths.join(bin, "chipmate-arm64.exe")
  if (isWindowsArm(env, platform) && exists(arm)) return arm
  return paths.join(bin, platform === "win32" ? "chipmate.exe" : "chipmate")
}

export function cliRuntimeEnv(file: string): Record<string, string> {
  const paths = /^[a-z]:[\\/]/i.test(file) || file.includes("\\") ? path.win32 : path
  if (paths.basename(file).toLowerCase() !== "chipmate-arm64.exe") return {}
  return { CHIPMATE_INDEXING_PROCESS_PATH: paths.join(paths.dirname(file), "chipmate-indexer-arm64.exe") }
}

export function taskkillArgs(pid: number, force: boolean): string[] {
  return ["/PID", String(pid), "/T", ...(force ? ["/F"] : [])]
}

export function resolveServerCwd(folders: readonly WorkspaceFolderLike[] | undefined, storage: string): string {
  return folders?.[0]?.uri.fsPath ?? storage
}

export function emptyWorkspaceEnv(
  folders: readonly WorkspaceFolderLike[] | undefined,
  cwd: string,
): Record<string, string> {
  if (folders?.length) return {}
  return { CHIPMATE_VSCODE_EMPTY_WORKSPACE_DIR: path.resolve(cwd) }
}

export function buildBundledToolEnv(root: string, base: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const key = pathKey(base)
  const bin = path.join(root, "bin")
  const poppler = path.join(bin, "poppler")
  const rg = path.join(bin, process.platform === "win32" ? "rg.exe" : "rg")
  const value = base[key]
  const prefix = `${poppler}${path.delimiter}${bin}`
  return {
    [key]: value ? `${prefix}${path.delimiter}${value}` : prefix,
    CHIPMATE_VSCODE_BUNDLED_BIN: bin,
    ...(base.CHIPMATE_RIPGREP_PATH ? {} : { CHIPMATE_RIPGREP_PATH: rg }),
  }
}

function pathKey(base: NodeJS.ProcessEnv): string {
  if (process.platform !== "win32") return "PATH"
  return Object.keys(base).find((key) => key.toLowerCase() === "path") ?? "Path"
}

export function resolveManagedServerEnv(env: NodeJS.ProcessEnv, storage: string, source = storage): NodeJS.ProcessEnv {
  const blocked = new Set([
    "CHIPMATE_ACP_PROFILE",
    "CHIPMATE_AUTH_CONTENT",
    "CHIPMATE_CONFIG",
    "CHIPMATE_CONFIG_CONTENT",
    "CHIPMATE_CONFIG_DIR",
    "CHIPMATE_INTERNAL_PROVIDER_DEFAULTS",
    "CHIPMATE_DB",
    "CHIPMATE_DEV_CWD",
    "CHIPMATE_DEV_REPO",
    "CHIPMATE_MEMORY_DEBUG_DIR",
    "CHIPMATE_INDEXING_PROCESS_PATH",
    "CHIPMATE_PLUGIN_META_FILE",
    "CHIPMATE_TUI_CONFIG",
    "CHIPMATE_ZED_DB",
  ])
  const clean = Object.fromEntries(
    Object.entries(env).filter(([key]) => !blocked.has(key) && !key.startsWith("CHIPMATE_TEST_")),
  )
  return {
    ...clean,
    CHIPMATE_DISABLE_CHANNEL_DB: "true",
    CHIPMATE_PRODUCT_PROFILE: PRODUCT,
    CHIPMATE_STORAGE_ROOT: storage,
    CHIPMATE_VSCODE_GLOBAL_STORAGE: storage,
    CHIPMATE_STORAGE_SOURCE: source,
    CHIPMATE_STORAGE_GENERATION: "1",
  }
}

export class ServerManager {
  private instance: ServerInstance | null = null
  private starting: ChildProcess | null = null
  private startupPromise: Promise<ServerInstance> | null = null
  private lastExitInfo: ServerExitInfo | null = null
  private readonly expected = new Set<ChildProcess>()
  private shared?: SharedEditor
  private disposed = false
  private closing?: Promise<void>
  private readonly startupAbort = new AbortController()

  constructor(
    private readonly context: vscode.ExtensionContext,
    private readonly onExit?: ServerExitListener,
  ) {
    indexingOutput(context)
    MemoryDebug.initialize(context)
  }

  /**
   * Get or start the server instance
   */
  async getServer(): Promise<ServerInstance> {
    if (this.disposed) throw new Error("CLI server manager has been disposed")
    console.log("[ChipMate New] ServerManager: 🔍 getServer called")
    if (this.instance) {
      console.log("[ChipMate New] ServerManager: ♻️ Returning existing instance:", { port: this.instance.port })
      return this.instance
    }

    if (this.startupPromise) {
      console.log("[ChipMate New] ServerManager: ⏳ Startup already in progress, waiting...")
      return this.startupPromise
    }

    console.log("[ChipMate New] ServerManager: 🚀 Starting new server instance...")
    const start = this.startServer()
      .then(async (instance) => {
        if (this.disposed) {
          if (this.shared) await this.shared.close()
          if (instance.process) {
            this.expected.add(instance.process)
            ServerManager.killProcess(instance.process, "SIGKILL")
          }
          throw new Error("CLI server manager was disposed during startup")
        }
        this.instance = instance
        if (this.starting === instance.process) this.starting = null
        console.log("[ChipMate New] ServerManager: ✅ Server started successfully:", { port: instance.port })
        return instance
      })
      .finally(() => {
        this.startupPromise = null
      })
    this.startupPromise = start
    return start
  }

  private async startShared(cli: string, hash: string, env: NodeJS.ProcessEnv, runId: string): Promise<ServerInstance> {
    const connection = await SharedEditor.connect({
      cli, hash, env, runId, storage: this.context.globalStorageUri.fsPath, signal: this.startupAbort.signal,
      credentials: async () => {
        const login = enterpriseLogin()
        if (!login) throw new Error("请先登录后连接共享服务")
        return login.require()
      },
      onCredentialsChanged: (listener) => enterpriseLogin()!.onCredentialsChanged(listener),
      onCredentialsAttached: (token) => enterpriseLogin()?.confirmCliCredentials(token),
      lost: () => {
        if (this.shared !== connection || this.disposed) return
        this.shared = undefined
        this.instance = null
        this.onExit?.({ code: null, signal: null, stderr: ["共享服务连接失效"], cliPath: cli,
          pid: connection.state.pid, runId: connection.state.runId, expected: false,
          phase: "running", arch: process.arch, cliHash: hash })
      },
    })
    this.shared = connection
    return { port: connection.state.port, password: connection.state.password, runId: connection.state.runId, clientId: connection.id }
  }

  private async startServer(): Promise<ServerInstance> {
    const password = crypto.randomBytes(32).toString("hex")
    const runId = MemoryDebug.runId()
    const cliPath = this.getCliPath()
    console.log("[ChipMate New] ServerManager: 📍 CLI path:", cliPath)
    console.log("[ChipMate New] ServerManager: 🔐 Generated password (length):", password.length)

    // Verify the CLI binary exists
    if (!fs.existsSync(cliPath)) {
      throw new Error(
        `CLI binary not found at expected path: ${cliPath}. Please ensure the CLI is built and bundled with the extension.`,
      )
    }

    const cliHash = await hashFile(cliPath)
    this.startupAbort.signal.throwIfAborted()
    const cliArch = path.basename(cliPath).toLowerCase() === "chipmate-arm64.exe" ? "arm64" : process.arch
    console.log("[ChipMate New] ServerManager: 🔎 CLI SHA-256:", cliHash)
    console.log("[ChipMate New] ServerManager: 🧭 Runtime architecture:", {
      extensionHost: process.arch,
      windowsArmHost: isWindowsArm(),
      cli: cliArch,
    })

    const stat = fs.statSync(cliPath)
    console.log("[ChipMate New] ServerManager: 📄 CLI isFile:", stat.isFile())
    console.log("[ChipMate New] ServerManager: 📄 CLI mode (octal):", (stat.mode & 0o777).toString(8))

    return new Promise((resolve, reject) => {
      console.log("[ChipMate New] ServerManager: 🎬 Spawning CLI process:", cliPath, ["serve", "--port", "0"])
      const cfg = vscode.workspace.getConfiguration("chipmate.v2")
      const render = renderEnv()
      console.log("[ChipMate New] ServerManager: 🖼️ Mermaid render endpoint:", mermaidEndpoint(render))
      console.log("[ChipMate New] ServerManager: 🖼️ PlantUML render endpoint:", plantumlEndpoint(render))
      const internal = internalOfflineEnv()
      const indexingControl = indexingControlEnv(internal)
      const claudeCompat = cfg.get<boolean>("claudeCodeCompat", false)
      // Pin cwd so the CLI doesn't inherit the extension host's cwd ("/" under F5 debug)
      // or "$HOME" in empty VS Code windows.
      const folders = vscode.workspace.workspaceFolders
      const spawnCwd = resolveServerCwd(folders, this.context.globalStorageUri.fsPath)
      const empty = emptyWorkspaceEnv(folders, spawnCwd)
      fs.mkdirSync(spawnCwd, { recursive: true })
      const localCli =
        this.context.extensionMode === vscode.ExtensionMode.Development ||
        fs.existsSync(path.join(this.context.extensionPath, "bin", ".cli-version"))
      const bwrapEnv = process.env.CHIPMATE_BWRAP_PATH ? {} : resolveLocalBwrapEnv(this.context.extensionPath, localCli)
      // TLS / corporate-proxy support:
      //   - Default NODE_USE_SYSTEM_CA=1 so the bundled Bun CLI trusts the OS
      //     trust store (Windows cert store, macOS keychain, Linux /etc/ssl).
      //     Mirrors VS Code's `http.systemCertificates` default (true).
      //   - Allow users behind MITM proxies to point at a custom CA bundle via
      //     `chipmate.v2.extraCaCerts` (NODE_EXTRA_CA_CERTS).
      //   - Honor VS Code's `http.proxyStrictSSL=false` as an explicit opt-out
      //     from verification, matching what VS Code already does for its own
      //     requests. Users explicitly set that; we don't flip it ourselves.
      // All three are overridable by the user's environment.
      const extraCaCerts = cfg.get<string>("extraCaCerts", "").trim()
      const proxyStrictSSL = vscode.workspace.getConfiguration("http").get<boolean>("proxyStrictSSL", true)
      const environment: NodeJS.ProcessEnv = {
          NODE_USE_SYSTEM_CA: "1",
          ...(extraCaCerts && { NODE_EXTRA_CA_CERTS: extraCaCerts }),
          ...(!proxyStrictSSL && { NODE_TLS_REJECT_UNAUTHORIZED: "0" }),
          ...resolveManagedServerEnv(process.env, this.context.globalStorageUri.fsPath, vscode.Uri.joinPath(originalStorage(this.context), "v2").fsPath),
          ...diagnosticsEnvironment(),
          CHIPMATE_DIAGNOSTICS_RUN_ID: runId,
          ...cliRuntimeEnv(cliPath),
          ...render,
          // VS Code's http.proxy / http.noProxy settings are not reflected in
          // process.env, so spawned children bypass the user's configured proxy
          // and fail behind corporate firewalls. Forward them as the standard
          // HTTP_PROXY / HTTPS_PROXY / NO_PROXY env vars that Bun's fetch and
          // most HTTP clients already respect.
          ...buildProxyEnv(),
          // Force mimalloc (the allocator Bun ships with) to return freed pages
          // to the OS immediately instead of retaining them in its arenas.
          // Without this, Bun.spawn's piped stdio accumulates ~2 MB of native
          // RSS per call on Windows, causing the Agent Manager (which polls git
          // once per second per worktree) to reach multi-GB RSS in minutes.
          // See oven-sh/bun#18265 and Jarred's workaround note in #21560.
          MIMALLOC_PURGE_DELAY: "0",
          CHIPMATE_MEMORY_DEBUG: "1",
          CHIPMATE_MEMORY_DEBUG_DIR: MemoryDebug.directory(),
          CHIPMATE_MEMORY_DEBUG_RUN_ID: runId,
          CHIPMATE_SERVER_PASSWORD: password,
          // The CLI watches this PID and exits if the extension host is hard-killed without a
          // chance to run dispose(), so it is never orphaned. See parent-watchdog.ts.
          CHIPMATE_PARENT_PID: String(process.pid),
          CHIPMATE_CLIENT: "vscode",
          CHIPMATE_ENABLE_QUESTION_TOOL: "true",
          CHIPMATE_FEATURE: "vscode-extension",
          ...internal,
          ...indexingControl,
          ...empty,
          CHIPMATE_TELEMETRY_LEVEL: vscode.env.isTelemetryEnabled ? "all" : "off",
          CHIPMATE_APP_NAME: "chipmate",
          CHIPMATE_EDITOR_NAME: vscode.env.appName,
          CHIPMATE_PLATFORM: "vscode",
          ...enterpriseLogin()?.relay.environment(),
          CHIPMATE_MACHINE_ID: vscode.env.machineId,
          CHIPMATE_APP_VERSION: this.context.extension.packageJSON.version,
          CHIPMATE_VSCODE_VERSION: vscode.version,
          CHIPMATE_VERSION: this.context.extension.packageJSON.version,
          ...(!claudeCompat && { CHIPMATE_DISABLE_CLAUDE_CODE: "true" }),
          ...buildBundledToolEnv(this.context.extensionPath),
          ...resolveLanceDBEnv(this.context.extensionPath),
          ...resolveTreeSitterEnv(this.context.extensionPath),
          ...bwrapEnv,
        }
      if (cfg.get<"shared" | "isolated">("backendMode", "shared") === "shared") {
        void this.startShared(cliPath, cliHash, environment, runId).then(resolve, reject)
        return
      }
      const serverProcess = spawn(cliPath, ["serve", "--port", "0"], {
        cwd: spawnCwd,
        env: environment,
        stdio: ["ignore", "pipe", "pipe"],
        detached: serverDetached(),
      })
      this.starting = serverProcess
      console.log("[ChipMate New] ServerManager: 📦 Process spawned with PID:", serverProcess.pid)
      void MemoryDebug.append({
        event: "cli.spawned",
        runId,
        data: {
          pid: serverProcess.pid,
          cli: path.basename(cliPath),
          cliHash,
          arch: process.arch,
          cliArch,
          windowsArmHost: isWindowsArm(),
          phase: "starting",
        },
      })

      let resolved = false
      let reported = false
      let timeout = ""
      const stderrLines: string[] = []
      const diagnosticStderr = new DiagnosticStderr(runId)

      const finish = (code: number | null, signal: NodeJS.Signals | null) => {
        if (reported) return
        reported = true
        clearTimeout(timer)
        if (this.starting === serverProcess) this.starting = null
        console.log("[ChipMate New] ServerManager: 🛑 Process exited:", { code, signal })
        this.lastExitInfo = {
          code,
          signal,
          stderr: [...stderrLines],
          cliPath,
          pid: serverProcess.pid,
          runId,
          expected: this.expected.delete(serverProcess),
          phase: resolved ? "running" : "starting",
          arch: process.arch,
          cliHash,
          crash: isAccessViolation(code) ? "access-violation" : undefined,
        }
        this.appendIndexingOutput(formatServerExitInfo(this.lastExitInfo))
        void MemoryDebug.append({
          event: "cli.exited",
          runId,
          data: {
            code,
            signal,
            expected: this.lastExitInfo.expected,
            pid: serverProcess.pid,
            phase: this.lastExitInfo.phase,
            arch: process.arch,
            cliArch,
            windowsArmHost: isWindowsArm(),
            cliHash,
            crash: MemoryDebug.parseCrash(stderrLines),
            stderr: stderrLines.join("\n"),
          },
        })
        if (this.instance?.process === serverProcess) {
          this.instance = null
        }
        this.onExit?.(this.lastExitInfo)
        if (resolved) return
        const { userMessage, userDetails } = toErrorMessage(
          timeout || processExitMessage(code, signal),
          stderrLines,
          cliPath,
        )
        reject(new ServerStartupError(userMessage, userDetails))
      }

      const timer = setTimeout(() => {
        if (resolved) return
        console.error(`[ChipMate New] ServerManager: ⏰ Server startup timeout (${STARTUP_TIMEOUT_SECONDS}s)`)
        timeout = t("server.startupTimeout", { seconds: STARTUP_TIMEOUT_SECONDS })
        ServerManager.killProcess(serverProcess, "SIGKILL")
      }, STARTUP_TIMEOUT_SECONDS * 1000)
      timer.unref()

      serverProcess.stdout?.on("data", (data: Buffer) => {
        const output = data.toString()
        console.log("[ChipMate New] ServerManager: 📥 CLI Server stdout:", output)
        void MemoryDebug.append({ event: "cli.stdout", runId, data: { output } })

        const port = parseServerPort(output)
        if (port !== null && !resolved) {
          resolved = true
          clearTimeout(timer)
          console.log("[ChipMate New] ServerManager: 🎯 Port detected:", port)
          void MemoryDebug.append({
            event: "cli.ready",
            runId,
            data: { pid: serverProcess.pid, port, phase: "running" },
          })
          resolve({ port, password, process: serverProcess, runId })
        }
      })

      serverProcess.stderr?.once("end", () => diagnosticStderr.finish())
      serverProcess.stderr?.on("data", (data: Buffer) => {
        diagnosticStderr.append(data)
        const errorOutput = data.toString()
        console.error("[ChipMate New] ServerManager: ⚠️ CLI Server stderr:", errorOutput)
        this.appendIndexingOutput(errorOutput)
        rememberStderr(stderrLines, errorOutput)
        void MemoryDebug.append({ event: "cli.stderr", runId, data: { output: errorOutput } })
      })

      serverProcess.on("error", (error) => {
        console.error("[ChipMate New] ServerManager: ❌ Process error:", error)
        stderrLines.push(error.message)
        void MemoryDebug.append({ event: "cli.process.error", runId, data: { error: error.message } })
        finish(null, null)
      })

      serverProcess.on("exit", (code, signal) => {
        finish(code, signal)
      })
    })
  }

  getLastExitInfo(): ServerExitInfo | null {
    return this.lastExitInfo
  }

  storageProcessIdentity() {
    const pid = this.shared?.state.pid ?? this.instance?.process?.pid
    const run = this.shared?.state.runId ?? this.instance?.runId
    return pid && run ? `${pid}:${run}` : undefined
  }

  async stopForMaintenance(reason: "maintenance" | "logout" | "storage" = "maintenance"): Promise<void> {
    if (this.startupPromise) await this.startupPromise.catch(() => undefined)
    if (this.shared) {
      const action = reason === "maintenance" ? "maintenance" : "detach"
      await this.shared.close(action)
      this.shared = undefined
      this.instance = null
      return
    }
    const proc = this.instance?.process ?? this.starting
    if (!proc) return
    if (proc.exitCode !== null) {
      if (this.instance?.process === proc) this.instance = null
      if (this.starting === proc) this.starting = null
      return
    }
    this.expected.add(proc)
    ServerManager.killProcess(proc, "SIGTERM")
    await new Promise<void>((resolve, reject) => {
      const force = setTimeout(() => {
        if (proc.exitCode === null) ServerManager.killProcess(proc, "SIGKILL")
      }, 5000)
      const timeout = setTimeout(() => {
        reject(new Error("ChipMate Server 未能在维护超时内完全停止，已取消聊天历史迁移"))
      }, 8000)
      force.unref()
      timeout.unref()
      proc.once("exit", () => {
        clearTimeout(force)
        clearTimeout(timeout)
        if (this.instance?.process === proc) this.instance = null
        if (this.starting === proc) this.starting = null
        resolve()
      })
    })
  }

  async runMaintenance(args: string[], onLine: (line: string) => void): Promise<number> {
    if (this.instance || this.starting || this.startupPromise)
      throw new Error("CLI server must be stopped before maintenance")
    const cliPath = this.getCliPath()
    const storage = this.context.globalStorageUri.fsPath
    fs.mkdirSync(storage, { recursive: true })
    return new Promise<number>((resolve, reject) => {
      const child = spawn(cliPath, args, {
        cwd: storage,
        env: {
          ...resolveManagedServerEnv(process.env, storage, vscode.Uri.joinPath(originalStorage(this.context), "v2").fsPath),
          ...cliRuntimeEnv(cliPath),
          ...buildBundledToolEnv(this.context.extensionPath),
          CHIPMATE_PARENT_PID: String(process.pid),
          CHIPMATE_CLIENT: "vscode-maintenance",
          CHIPMATE_TELEMETRY_LEVEL: "off",
        },
        stdio: ["ignore", "pipe", "pipe"],
        detached: false,
      })
      let pending = ""
      child.stdout?.on("data", (data: Buffer) => {
        pending += data.toString()
        const lines = pending.split(/\r?\n/)
        pending = lines.pop() ?? ""
        for (const line of lines) if (line.trim()) onLine(line)
      })
      child.stderr?.on("data", (data: Buffer) => {
        console.error("[ChipMate New] 聊天历史维护进程输出了诊断信息（内容已隐藏）", data.byteLength)
      })
      child.once("error", reject)
      child.once("exit", (code) => {
        if (pending.trim()) onLine(pending)
        if (code === 0 || code === 2) {
          resolve(code)
          return
        }
        reject(new Error(`聊天历史维护进程异常退出（${code ?? "unknown"}），请查看 ChipMate 本地日志`))
      })
    })
  }

  private getCliPath(): string {
    // Always use the bundled binary from the extension directory
    const cliPath = resolveCliPath(this.context.extensionPath)
    console.log("[ChipMate New] ServerManager: 📦 Using CLI path:", cliPath)
    return cliPath
  }

  private appendIndexingOutput(output: string): void {
    appendIndexingStderr(this.context, output)
  }

  /**
   * Kill a process and its entire process group.
   * On Unix, we send the signal to -pid (negative) to reach the whole group.
   * On Windows, taskkill targets the exact PID and its descendants.
   */
  private static killProcess(proc: ChildProcess, signal: NodeJS.Signals = "SIGTERM"): void {
    if (proc.pid === undefined) {
      return
    }
    if (process.platform === "win32") {
      if (signal !== "SIGKILL") {
        proc.kill("SIGTERM")
        return
      }
      const killer = spawn("taskkill.exe", taskkillArgs(proc.pid, signal === "SIGKILL"), {
        stdio: "ignore",
        detached: false,
      })
      killer.on("error", (err) => {
        console.warn("[ChipMate New] ServerManager: taskkill failed:", { pid: proc.pid, error: err.message })
      })
      return
    }
    try {
      // Negative PID targets the entire process group.
      process.kill(-proc.pid, signal)
    } catch (err) {
      console.debug("[ChipMate New] ServerManager: process group already exited:", {
        pid: proc.pid,
        error: err instanceof Error ? err.message : String(err),
      })
    }
  }

  dispose(): Promise<void> {
    return this.closing ??= this.finishDispose()
  }

  private async finishDispose(): Promise<void> {
    this.disposed = true
    this.startupAbort.abort(new Error("扩展正在关闭，取消后端连接"))
    if (this.startupPromise && !this.instance && !this.starting) {
      await this.startupPromise.catch(() => console.debug("[ChipMate New] 后端启动已取消"))
    }
    if (this.shared) {
      const shared = this.shared
      this.shared = undefined
      this.instance = null
      await shared.close().catch(() => console.warn("[ChipMate New] 共享连接注销未完成，将由客户端存活检查回收"))
      return
    }
    const proc = this.instance?.process ?? this.starting
    if (!proc) return
    this.instance = null
    this.starting = null
    this.expected.add(proc)

    console.log("[ChipMate New] ServerManager: 🔴 Disposing — sending SIGTERM to process group, PID:", proc.pid)
    ServerManager.killProcess(proc, "SIGTERM")

    // SIGKILL fallback after 5s. Ensures the process tree dies even if SIGTERM is ignored
    // or Instance.disposeAll() hangs past the serve.ts shutdown timeout.
    const timer = setTimeout(() => {
      if (proc.exitCode === null) {
        console.warn("[ChipMate New] ServerManager: ⚠️ Process did not exit after SIGTERM, sending SIGKILL")
        ServerManager.killProcess(proc, "SIGKILL")
      }
    }, 5000)
    // unref so this timer doesn't prevent the extension host from exiting
    timer.unref()
    proc.on("exit", () => clearTimeout(timer))
    if (proc.exitCode === null && proc.signalCode === null) {
      await new Promise<void>((resolve) => proc.once("exit", () => resolve()))
    }
  }
}

export function renderEnv(): Record<string, string> {
  const unified = chipmateServerEndpoints()
  const word = unified.endpoints?.word ?? ""
  const mermaid = unified.endpoints?.mermaid ?? ""
  const plantuml = unified.endpoints?.plantuml ?? ""
  const review = unified.endpoints?.reviewRules ?? ""
  return {
    ...(word && !process.env.CHIPMATE_WORD_RENDER_ENDPOINT ? { CHIPMATE_WORD_RENDER_ENDPOINT: word } : {}),
    ...(unified.endpoints?.wordImages && !process.env.CHIPMATE_WORD_TO_IMAGES_ENDPOINT
      ? { CHIPMATE_WORD_TO_IMAGES_ENDPOINT: unified.endpoints.wordImages }
      : {}),
    ...(mermaid && !process.env.CHIPMATE_MERMAID_RENDER_ENDPOINT ? { CHIPMATE_MERMAID_RENDER_ENDPOINT: mermaid } : {}),
    ...(plantuml && !process.env.CHIPMATE_PLANTUML_RENDER_ENDPOINT
      ? { CHIPMATE_PLANTUML_RENDER_ENDPOINT: plantuml }
      : {}),
    ...(review && !process.env.CHIPMATE_REVIEW_RULES_ENDPOINT ? { CHIPMATE_REVIEW_RULES_ENDPOINT: review } : {}),
  }
}

export type RenderEndpoint = {
  state: "injected" | "inherited" | "absent"
  endpoint?: string
}

export function mermaidEndpoint(
  render: Record<string, string> = renderEnv(),
  inherited = process.env.CHIPMATE_MERMAID_RENDER_ENDPOINT,
): RenderEndpoint {
  const injected = render.CHIPMATE_MERMAID_RENDER_ENDPOINT
  if (injected) return { state: "injected", endpoint: redactEndpoint(injected) }
  if (inherited) return { state: "inherited", endpoint: redactEndpoint(inherited) }
  return { state: "absent" }
}

export function plantumlEndpoint(
  render: Record<string, string> = renderEnv(),
  inherited = process.env.CHIPMATE_PLANTUML_RENDER_ENDPOINT,
): RenderEndpoint {
  const injected = render.CHIPMATE_PLANTUML_RENDER_ENDPOINT
  if (injected) return { state: "injected", endpoint: redactEndpoint(injected) }
  if (inherited) return { state: "inherited", endpoint: redactEndpoint(inherited) }
  return { state: "absent" }
}

function redactEndpoint(value: string): string {
  try {
    const url = new URL(value)
    url.username = ""
    url.password = ""
    url.search = ""
    url.hash = ""
    return url.toString()
  } catch {
    return "<invalid>"
  }
}

function indexingControlEnv(internal: Record<string, string>): Record<string, string> {
  const cfg = vscode.workspace.getConfiguration("chipmate.v2.indexing")
  const openAICompatibleBaseUrl = cfg.get<string>("openaiCompatible.baseUrl", "").trim()
  return {
    ...(Object.keys(internal).length > 0 &&
    openAICompatibleBaseUrl &&
    !process.env.CHIPMATE_INTERNAL_INDEXING_OPENAI_COMPATIBLE_BASE_URL
      ? { CHIPMATE_INTERNAL_INDEXING_OPENAI_COMPATIBLE_BASE_URL: openAICompatibleBaseUrl }
      : {}),
    ...(process.platform === "linux" &&
    Object.keys(internal).length > 0 &&
    !process.env.CHIPMATE_CODEGRAPH_WORKER_CONCURRENCY
      ? { CHIPMATE_CODEGRAPH_WORKER_CONCURRENCY: "2" }
      : {}),
  }
}

function stripAnsi(str: string): string {
  return str.replace(/\x1b\[[0-9;]*m/g, "")
}

function processExitMessage(code: number | null, signal: NodeJS.Signals | null): string {
  if (signal) return `CLI process exited from signal ${signal} before server started`
  if (isAccessViolation(code))
    return "CLI process crashed with Windows access violation 0xC0000005 before server started"
  return t("server.processExited", { code: code ?? "null" })
}

function formatServerExitInfo(info: ServerExitInfo): string {
  const reason = info.signal ? `signal ${info.signal}` : `code ${info.code ?? "unknown"}`
  const stderr = info.stderr
    .flatMap((line) => line.split("\n"))
    .map((line) => stripAnsi(line).trim())
    .filter(Boolean)
    .slice(-8)
    .join("\n")
  return [
    `[${new Date().toISOString()}] CLI background process exited with ${reason}.`,
    `Phase: ${info.phase}`,
    `Process: pid=${info.pid ?? "unknown"} arch=${info.arch}`,
    `CLI path: ${info.cliPath}`,
    `CLI SHA-256: ${info.cliHash}`,
    info.crash === "access-violation" ? "Crash: Windows access violation 0xC0000005" : undefined,
    stderr ? `Last CLI stderr:\n${stderr}` : undefined,
  ]
    .filter(Boolean)
    .join("\n")
}

function hashFile(file: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash("sha256")
    const stream = fs.createReadStream(file)
    stream.on("data", (data) => hash.update(data))
    stream.on("error", reject)
    stream.on("end", () => resolve(hash.digest("hex")))
  })
}

function rememberStderr(lines: string[], output: string): void {
  lines.push(output)
  if (lines.length > 40) lines.splice(0, lines.length - 40)
}

/**
 * Translate VS Code's `http.proxy` / `http.noProxy` / `http.proxySupport`
 * settings into the standard proxy env vars, so the spawned CLI honors the
 * user's proxy configuration. Returns an empty object when no override is
 * needed, so callers can spread unconditionally.
 *
 * `http.proxySupport: "off"` is VS Code's opt-in way to disable proxy support
 * entirely; when set, we explicitly clear the env vars so ambient shell
 * HTTP_PROXY/http_proxy doesn't leak into the spawned child.
 */
export function buildProxyEnv(): Record<string, string> {
  const httpConfig = vscode.workspace.getConfiguration("http")
  const proxyInfo = httpConfig.inspect<string>("proxy")
  const noProxyInfo = httpConfig.inspect<string[]>("noProxy")
  const proxySupport = httpConfig.get<string>("proxySupport")

  if (proxySupport === "off") {
    return { HTTP_PROXY: "", HTTPS_PROXY: "", NO_PROXY: "", http_proxy: "", https_proxy: "", no_proxy: "" }
  }

  const proxy = httpConfig.get<string>("proxy")
  const noProxy = httpConfig.get<string[]>("noProxy")
  const proxySet =
    proxyInfo !== undefined &&
    [
      proxyInfo.globalValue,
      proxyInfo.workspaceValue,
      proxyInfo.workspaceFolderValue,
      proxyInfo.globalLanguageValue,
      proxyInfo.workspaceLanguageValue,
      proxyInfo.workspaceFolderLanguageValue,
    ].some((value) => value !== undefined)
  const noProxySet =
    noProxyInfo !== undefined &&
    [
      noProxyInfo.globalValue,
      noProxyInfo.workspaceValue,
      noProxyInfo.workspaceFolderValue,
      noProxyInfo.globalLanguageValue,
      noProxyInfo.workspaceLanguageValue,
      noProxyInfo.workspaceFolderLanguageValue,
    ].some((value) => value !== undefined)
  const env: Record<string, string> = {}
  if (proxy && proxy.trim() !== "") {
    env.HTTP_PROXY = proxy
    env.HTTPS_PROXY = proxy
    env.http_proxy = proxy
    env.https_proxy = proxy
  }
  if (proxySet && proxy !== undefined && proxy.trim() === "") {
    env.HTTP_PROXY = ""
    env.HTTPS_PROXY = ""
    env.http_proxy = ""
    env.https_proxy = ""
  }
  if (Array.isArray(noProxy) && noProxy.length > 0) {
    env.NO_PROXY = noProxy.join(",")
    env.no_proxy = noProxy.join(",")
  }
  if (noProxySet && Array.isArray(noProxy) && noProxy.length === 0) {
    env.NO_PROXY = ""
    env.no_proxy = ""
  }
  return env
}

export function toErrorMessage(
  error: string,
  stderrLines: string[],
  cliPath?: string,
): {
  userMessage: string
  userDetails: string
  error: string
} {
  let lines = stderrLines.flatMap((line) => line.split("\n"))

  const storageReason = storageStartupReason(lines.join("\n"))
  if (storageReason) {
    return { userMessage: storageReason, userDetails: `${storageReason}\n后端日志：输出 → Log (Extension Host)`, error }
  }

  const errorLine = lines.map(stripAnsi).find((line) => /Error:\s+/.test(line))
  const userMessage = errorLine
    ? errorLine.match(/Error:\s+(.+)/)![1].trim()
    : stripAnsi([...lines].reverse().find((line) => line.trim() !== "") ?? error).trim()

  lines = [error, ...lines]
  if (cliPath && cliPath.trim() !== "") {
    lines = [`CLI path: ${cliPath}`, ...lines]
  }

  const detailsText = lines.map(stripAnsi).join("\n").trim()

  return {
    userMessage,
    userDetails: detailsText,
    error,
  }
}
