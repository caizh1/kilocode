import type { ChipMateClient } from "@chipmate/sdk/v2/client"
import {
  applyVSCodeExtensionRequirements,
  requirementDirectory,
  requirementKey,
  type BackendAgentRequirementResult,
  type HostAgentRequirementResult,
} from "./agent-requirements"

type AgentRequirementsClient = {
  agentRequirements: (
    parameters: { agent: string; directory: string },
    options: { throwOnError: true },
  ) => Promise<{ data: BackendAgentRequirementResult }>
}

type LoadedMessage = {
  type: "agentRequirementsLoaded"
  result: HostAgentRequirementResult
  sessionID?: string
}

type InvalidatedMessage = {
  type: "agentRequirementsInvalidated"
}

type Disposable = {
  dispose(): void
}

export type AgentRequirementsRequest = {
  agent: string
  directory: string
  sessionID?: string
  force?: boolean
}

export type AgentRequirementsControllerOptions = {
  post: (message: LoadedMessage | InvalidatedMessage) => void
  client: () => ChipMateClient | null
  connected: () => boolean
  generation: () => number
  root: () => string
  folders: () => readonly string[] | undefined
  project: () => string | null | undefined
  sessions: () => ReadonlyMap<string, string>
  worktrees?: () => readonly string[]
  extension: (id: string) => unknown
  subscribe?: (listener: () => void) => Disposable
  error: (error: unknown) => string
}

class AgentRequirementsSuperseded extends Error {}

export class AgentRequirementsController {
  private disposed = false
  private revision = 0
  private readonly cache = new Map<string, HostAgentRequirementResult>()
  private readonly pending = new Map<string, Promise<HostAgentRequirementResult>>()
  private readonly generations = new Map<string, object>()
  private readonly subscription: Disposable | undefined

  constructor(private readonly opts: AgentRequirementsControllerOptions) {
    this.subscription = opts.subscribe?.(() => this.clear())
  }

  clear(): void {
    this.revision++
    const active = this.cache.size > 0 || this.generations.size > 0
    this.cache.clear()
    this.generations.clear()
    this.pending.clear()
    if (!active) return
    this.opts.post({ type: "agentRequirementsInvalidated" })
  }

  dispose(): void {
    this.disposed = true
    this.revision++
    this.subscription?.dispose()
    this.cache.clear()
    this.generations.clear()
    this.pending.clear()
  }

  fetch(request: AgentRequirementsRequest): Promise<void> {
    const dir = this.scope(request.directory, request.sessionID)
    if (!dir) {
      this.error(request.agent, request.directory, "scope_mismatch", "The agent requirement scope is no longer active")
      return Promise.resolve()
    }

    const revision = this.revision
    const current = () => revision === this.revision && Boolean(this.scope(dir, request.sessionID))
    return this.load(request.agent, dir, request.force === true).then(
      (result) => {
        if (!current()) return
        this.opts.post({
          type: "agentRequirementsLoaded",
          result,
          ...(request.sessionID ? { sessionID: request.sessionID } : {}),
        })
      },
      (error) => {
        if (current()) this.error(request.agent, dir, "request_failed", error, request.sessionID)
      },
    )
  }

  private scope(requested: string, sessionID?: string): string | undefined {
    return requirementDirectory({
      requested,
      sessionID,
      workspaceDirectory: this.opts.root(),
      workspaceDirectories: this.opts.folders(),
      projectDirectory: this.opts.project(),
      sessionDirectories: this.opts.sessions(),
      worktreeDirectories: this.opts.worktrees,
    })
  }

  private apply(result: BackendAgentRequirementResult, directory: string): HostAgentRequirementResult {
    return applyVSCodeExtensionRequirements({ ...result, directory }, (id) => this.opts.extension(id))
  }

  private error(
    agent: string,
    directory: string,
    code: "scope_mismatch" | "request_failed",
    error: unknown,
    sessionID?: string,
  ): void {
    this.opts.post({
      type: "agentRequirementsLoaded",
      ...(sessionID ? { sessionID } : {}),
      result: {
        agent,
        directory,
        enabled: true,
        state: "error",
        skills: [],
        mcps: [],
        vscode_extensions: [],
        error: {
          code,
          message: this.opts.error(error) || "Failed to check agent requirements",
        },
      },
    })
  }

  async assertAgentRequirements(agent: string | undefined, directory: string): Promise<void> {
    if (!agent) return

    const dir = this.scope(directory)
    if (!dir) throw new Error("The agent requirement scope is no longer active")

    const cached = this.cache.get(requirementKey(agent, dir))
    const result = await this.load(agent, dir, Boolean(cached?.skills.length)).catch((error: unknown) => {
      if (!(error instanceof AgentRequirementsSuperseded) || this.disposed || this.scope(directory) !== dir) throw error
      return this.load(agent, dir, true)
    })
    if (!this.blocked(result)) return
    if (
      result.skills.some((item) => item.reason === "updating") &&
      result.skills.every((item) => item.status === "ready" || item.reason === "updating") &&
      result.mcps.every((item) => item.status === "ready") &&
      result.vscode_extensions.every((item) => item.status === "ready")
    )
      return

    this.opts.post({ type: "agentRequirementsLoaded", result })
    throw new Error(this.message(result))
  }

  private async load(agent: string, directory: string, force = false): Promise<HostAgentRequirementResult> {
    const key = requirementKey(agent, directory)
    if (!force) {
      const cached = this.cache.get(key)
      if (cached) return cached
    }

    const pending = this.pending.get(key)
    if (pending) return pending
    const next = this.read(agent, directory, key).finally(() => {
      if (this.pending.get(key) === next) this.pending.delete(key)
    })
    this.pending.set(key, next)
    return next
  }

  private async read(agent: string, directory: string, key: string) {
    const client = this.opts.client()
    if (!client || !this.opts.connected()) throw new Error("Not connected to CLI backend")

    const connection = this.opts.generation()
    const token = {}
    this.generations.set(key, token)

    const endpoint = client.chipmate as typeof client.chipmate & AgentRequirementsClient
    const response = await endpoint.agentRequirements({ agent, directory }, { throwOnError: true }).catch((error) => {
      if (this.generations.get(key) === token) this.generations.delete(key)
      throw error
    })

    if (this.opts.generation() !== connection || this.opts.client() !== client) {
      if (this.generations.get(key) === token) this.generations.delete(key)
      throw new Error("Connection changed while checking agent requirements")
    }
    if (this.generations.get(key) !== token) throw new AgentRequirementsSuperseded("Agent requirement check was superseded")

    const result = this.apply(response.data, directory)
    if (result.skills.every((item) => item.status === "ready")) this.cache.set(key, result)
    else this.cache.delete(key)
    this.generations.delete(key)
    return result
  }

  private blocked(result: HostAgentRequirementResult): boolean {
    if (!result.enabled || result.state === "disabled") return false
    if (result.state === "blocked" || result.state === "error") return true

    return (
      result.skills.some((item) => item.status !== "ready") ||
      result.mcps.some((item) => item.status !== "ready") ||
      result.vscode_extensions.some((item) => item.status !== "ready")
    )
  }

  private message(result: HostAgentRequirementResult): string {
    if (result.error?.message) return result.error.message
    const skill = result.skills.find((item) => item.reason && item.message)
    if (skill?.message) return skill.message

    const missing = [
      ...result.skills.filter((item) => item.status !== "ready").map((item) => `skill ${item.name}`),
      ...result.mcps.filter((item) => item.status !== "ready").map((item) => `MCP ${item.name}`),
      ...result.vscode_extensions
        .filter((item) => item.status !== "ready")
        .map((item) => `VS Code extension ${item.name}`),
    ]

    if (missing.length) return `Agent requirements are not met: ${missing.join(", ")}`
    return "Agent requirements are not met"
  }
}
