import { describe, expect, it } from "bun:test"
import type { Config } from "@chipmate/sdk/v2/client"
import * as vscode from "vscode"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

// vscode mock is provided by the shared preload (tests/setup/vscode-mock.ts)
const { ChipMateProvider } = await import("../../src/ChipMateProvider")

type Internals = {
  connectionState: "connecting" | "connected" | "disconnected" | "error"
  currentSession: { id: string; directory?: string } | null
  cachedIndexingStatusMessage: unknown
  webview: { postMessage: (message: unknown) => Promise<void> } | null
  memory: { fetch: (sessionId?: string, force?: boolean) => Promise<void> }
  handleEvent: (event: unknown, directory?: string) => void
  handleSyncSession: (sessionID: string, parentSessionID?: string) => Promise<void>
  recoverPendingPrompts: () => void
  getIndexingDirectory: () => string | undefined
  getRootDirectory: () => string
  setCurrentSession: (session: { id: string; directory?: string } | null) => void
  reloadAfterAuthChange: () => Promise<void>
  handleUpdateConfig: (
    partial: Partial<Config>,
    project?: Partial<Config>,
    requestId?: string,
    globalUnset?: string[][],
    projectUnset?: string[][],
  ) => Promise<void>
  fetchAndSendConfigUpdated: () => Promise<void>
  fetchAndSendConfig: () => Promise<void>
  fetchAndSendProviders: (joinRead?: boolean) => Promise<void>
  fetchAndSendAgents: () => Promise<void>
  fetchAndSendSkills: () => Promise<void>
  fetchAndSendCommands: () => Promise<void>
  fetchAndSendNotifications: () => Promise<void>
  fetchAndSendIndexingStatus: () => Promise<void>
  fetchAndSendSandboxStatus: (sessionId: string) => Promise<void>
  pruneDeletedSession: (sessionId: string) => void
  selectDocumentRagFolder: (scope?: "global" | "project") => Promise<void>
  rebuildDocumentRag: () => Promise<void>
  pending: number
  configSaveTimeoutMs: number
}

function status(message: string, state: "Complete" | "Standby" = "Complete") {
  const complete = state === "Complete"
  return new Response(
    JSON.stringify({
      state,
      message,
      processedFiles: complete ? 1 : 0,
      totalFiles: complete ? 1 : 0,
      percent: complete ? 100 : 0,
    }),
    { status: 200, headers: { "content-type": "application/json" } },
  )
}

function directory(headers?: HeadersInit): string {
  const value = new Headers(headers).get("x-chipmate-directory")
  return value ? decodeURIComponent(value) : ""
}

function event(message: string, state: "Complete" | "Standby" = "Complete") {
  const complete = state === "Complete"
  return {
    id: `evt-${message}`,
    type: "indexing.status",
    properties: {
      status: {
        state,
        message,
        processedFiles: complete ? 1 : 0,
        totalFiles: complete ? 1 : 0,
        percent: complete ? 100 : 0,
      },
    },
  }
}

function cached(internal: Internals): string | undefined {
  const message = internal.cachedIndexingStatusMessage as { status?: { message?: string } } | null
  return message?.status?.message
}

function createIndexingConnection() {
  let client: object | null = {}
  return {
    setClient: (next: object | null) => {
      client = next
    },
    service: {
      getClient: () => client,
      getServerConfig: () => ({ baseUrl: "http://127.0.0.1:9999", password: "secret" }),
      resolveEventSessionId: () => undefined,
      pruneSession: () => undefined,
      unregisterVisible: () => undefined,
      unregisterAttached: () => undefined,
    },
  }
}

function createConnection(
  options: {
    overlayUpdate?: (patch: unknown, request?: { signal?: AbortSignal }) => Promise<unknown>
    state?: string
  } = {},
) {
  let drains = 0
  let directUpdates = 0
  const patches: unknown[] = []
  const resolved = { effective: {}, global: {}, project: {} }
  const client = {
    path: { get: async () => ({ data: { state: options.state } }) },
    global: {
      config: {
        get: async () => ({ data: {} }),
        update: async () => {
          directUpdates += 1
          return { data: {} }
        },
      },
    },
    config: {
      get: async () => ({ data: {} }),
      update: async () => {
        directUpdates += 1
        return { data: {} }
      },
      overlay: async () => ({ data: { project: {} } }),
      overlayUpdate: async (patch: unknown, request?: { signal?: AbortSignal }) => {
        patches.push(patch)
        if (options.overlayUpdate) return options.overlayUpdate(patch, request)
        return { data: resolved }
      },
    },
  }

  return {
    drains: () => drains,
    directUpdates: () => directUpdates,
    patches: () => patches,
    service: {
      drainPendingPrompts: async (_signal?: AbortSignal) => {
        drains += 1
      },
      getClient: () => client,
    },
  }
}

describe("ChipMateProvider indexing refresh", () => {
  it("双窗保存通知乱序时只展示最新配置，读取覆盖层时复用其生效配置", async () => {
    const previous = Promise.withResolvers<{ data: { effective: Config; project: Config } }>()
    const entered = Promise.withResolvers<void>()
    const messages: Array<{ type: string; config?: Config; globalConfig?: Config }> = []
    let requests = 0
    let directReads = 0
    const client = {
      config: {
        get: async () => { directReads++; return { data: { model: "旧模型" } } },
        overlay: () => {
          if (++requests === 1) { entered.resolve(); return previous.promise }
          return Promise.resolve({ data: { effective: { model: "新模型" }, project: {} } })
        },
      },
      global: { config: { get: async () => ({ data: { model: "全局模型" } }) } },
    }
    const provider = new ChipMateProvider({} as never, { getClient: () => client } as never)
    const internal = provider as unknown as Internals
    internal.connectionState = "connected"
    internal.webview = { postMessage: async message => { messages.push(message as typeof messages[number]) } }
    const first = internal.fetchAndSendConfig()
    await entered.promise
    const duplicate = internal.fetchAndSendConfig()
    expect(requests).toBe(1)
    await internal.fetchAndSendConfigUpdated()
    previous.resolve({ data: { effective: { model: "旧模型" }, project: {} } })
    await Promise.all([first, duplicate])
    expect(messages.filter(m => m.config).map(m => [m.type,m.config?.model,m.globalConfig?.model]))
      .toEqual([["configUpdated","新模型","全局模型"]])
    expect(directReads).toBe(0)
  })

  it("设置页在断线期间错过配置通知后，重连会读到最新配置", async () => {
    const connection = createConnection()
    const client = {
      ...connection.service.getClient(),
      provider: { list: async () => ({ data: { all: [], connected: ["matrix"], default: {} } }) },
    }
    client.config.get = async () => ({ data: { model: "重连后的模型" } })
    const provider = new ChipMateProvider({} as never, {
      ...connection.service, getClient: () => client, getServerInfo: () => undefined,
    } as never, undefined, { initialPanel: { view: "settings" } })
    const internal = provider as unknown as Internals & { syncConnectedState(): Promise<void> }
    const messages: unknown[] = []
    internal.webview = { postMessage: async message => { messages.push(message) } }
    internal.connectionState = "disconnected"
    await internal.fetchAndSendConfig()
    expect(messages).toHaveLength(0)
    internal.connectionState = "connected"
    await internal.syncConnectedState()
    expect(messages).toContainEqual(expect.objectContaining({ type: "configLoaded", config: { model: "重连后的模型" } }))
    expect(messages).toContainEqual(expect.objectContaining({ type: "providersLoaded", connected: ["matrix"] }))
  })

  it("旧后台只返回工程覆盖层时读取生效配置", async () => {
    const conn = createConnection()
    const reads: string[] = []
    const client = conn.service.getClient()
    client.config.get = async () => { reads.push("生效配置"); return { data: { model: "兼容模型" } } }
    const provider = new ChipMateProvider({} as never, conn.service as never)
    const internal = provider as unknown as Internals
    const messages: unknown[] = []
    internal.connectionState = "connected"
    internal.webview = { postMessage: async message => { messages.push(message) } }
    await internal.fetchAndSendConfig()
    expect(reads).toEqual(["生效配置"])
    expect(messages).toContainEqual(expect.objectContaining({ type: "configLoaded", config: { model: "兼容模型" }, projectConfig: {} }))
  })

  it("keeps indexing idle when no workspace folder is open", async () => {
    const workspace = vscode.workspace as { workspaceFolders?: readonly vscode.WorkspaceFolder[] }
    const folders = workspace.workspaceFolders
    const original = globalThis.fetch
    const messages: unknown[] = []
    let requests = 0
    workspace.workspaceFolders = undefined
    globalThis.fetch = (async () => {
      requests += 1
      return status("unexpected")
    }) as typeof fetch

    try {
      const conn = createIndexingConnection()
      const provider = new ChipMateProvider(
        {} as never,
        conn.service as never,
        {
          extension: { packageJSON: { version: "0.0.0-test" } },
          extensionUri: { fsPath: "/extension" },
          globalStorageUri: { fsPath: "/global-storage/v2" },
        } as never,
      )
      const internal = provider as unknown as Internals
      internal.connectionState = "connected"
      internal.webview = { postMessage: async (message) => void messages.push(message) }
      internal.currentSession = { id: "ses_home", directory: "/Users/archer" }

      await internal.fetchAndSendIndexingStatus()

      expect(internal.getIndexingDirectory()).toBeUndefined()
      expect(internal.getRootDirectory()).toBe("/global-storage/v2")
      expect(requests).toBe(0)
      expect(messages).toContainEqual({
        type: "indexingStatusLoaded",
        status: {
          state: "Standby",
          message: "Open a file in the target workspace to view indexing status.",
          processedFiles: 0,
          totalFiles: 0,
          percent: 0,
        },
      })
    } finally {
      globalThis.fetch = original
      workspace.workspaceFolders = folders
    }
  })

  it("reloadAfterAuthChange fetches config first, then indexing status", async () => {
    const provider = new ChipMateProvider({} as never, {} as never)
    const internal = provider as unknown as Internals
    const calls: string[] = []

    internal.fetchAndSendConfig = async () => {
      calls.push("config")
    }
    internal.fetchAndSendProviders = async () => {
      calls.push("providers")
    }
    internal.fetchAndSendAgents = async () => {
      calls.push("agents")
    }
    internal.fetchAndSendSkills = async () => {
      calls.push("skills")
    }
    internal.fetchAndSendCommands = async () => {
      calls.push("commands")
    }
    internal.fetchAndSendNotifications = async () => {
      calls.push("notifications")
    }
    internal.fetchAndSendIndexingStatus = async () => {
      calls.push("indexing")
    }

    await internal.reloadAfterAuthChange()

    expect(calls[0]).toBe("config")
    expect(calls.includes("indexing")).toBe(true)
  })

  it("handleUpdateConfig no longer eagerly fetches indexing status", async () => {
    const conn = createConnection()
    const provider = new ChipMateProvider({} as never, conn.service as never)
    const internal = provider as unknown as Internals

    let indexing = 0
    internal.connectionState = "connected"
    internal.fetchAndSendIndexingStatus = async () => {
      indexing += 1
    }

    await internal.handleUpdateConfig({})

    expect(conn.drains()).toBe(1)
    expect(indexing).toBe(0)
  })

  it("refreshes providers when prompt-training model visibility changes", async () => {
    const conn = createConnection()
    const provider = new ChipMateProvider({} as never, conn.service as never)
    const internal = provider as unknown as Internals
    let calls = 0
    internal.connectionState = "connected"
    internal.fetchAndSendProviders = async () => {
      calls += 1
    }

    await internal.handleUpdateConfig({ hide_prompt_training_models: true })

    expect(calls).toBe(1)
  })

  it("passes scoped unset paths to the config overlay endpoint", async () => {
    const conn = createConnection()
    const provider = new ChipMateProvider({} as never, conn.service as never)
    const internal = provider as unknown as Internals
    internal.connectionState = "connected"

    await internal.handleUpdateConfig(
      { indexing: { qdrant: { apiKey: undefined } } },
      { indexing: { searchMinScore: undefined } },
      "scoped-unset-test",
      [["indexing", "qdrant", "apiKey"]],
      [["indexing", "searchMinScore"]],
    )

    expect(conn.patches()).toEqual([
      expect.objectContaining({
        scope: "global",
        set: { indexing: { qdrant: { apiKey: undefined } } },
        unset: [["indexing", "qdrant", "apiKey"]],
      }),
      expect.objectContaining({
        scope: "project",
        set: { indexing: { searchMinScore: undefined } },
        unset: [["indexing", "searchMinScore"]],
      }),
    ])
    expect(conn.drains()).toBe(0)
    expect(conn.directUpdates()).toBe(0)
  })

  it("saves project indexing through one overlay write without draining prompts", async () => {
    const conn = createConnection()
    const provider = new ChipMateProvider({} as never, conn.service as never)
    const internal = provider as unknown as Internals
    const messages: unknown[] = []
    internal.connectionState = "connected"
    internal.webview = { postMessage: async (message) => void messages.push(message) }

    await internal.handleUpdateConfig({}, { indexing: { model: "working-model" } }, "project-indexing-save")

    expect(conn.drains()).toBe(0)
    expect(conn.directUpdates()).toBe(0)
    expect(conn.patches()).toHaveLength(1)
    expect(messages).toContainEqual(expect.objectContaining({ type: "configUpdated", requestId: "project-indexing-save" }))
  })

  it("clears the task subagent model through an unset-only overlay write", async () => {
    const conn = createConnection()
    const provider = new ChipMateProvider({} as never, conn.service as never)
    const internal = provider as unknown as Internals
    const messages: unknown[] = []
    internal.connectionState = "connected"
    internal.webview = { postMessage: async (message) => void messages.push(message) }

    await internal.handleUpdateConfig(
      {},
      {},
      "clear-subagent-default",
      [["subagent_model"], ["subagent_variant"]],
      [],
    )

    expect(conn.directUpdates()).toBe(0)
    expect(conn.patches()).toEqual([
      {
        scope: "global",
        set: {},
        unset: [["subagent_model"], ["subagent_variant"]],
        directory: expect.any(String),
      },
    ])
    expect(messages).toContainEqual(
      expect.objectContaining({ type: "configUpdated", requestId: "clear-subagent-default", config: {} }),
    )
  })

  it("publishes a new global default without rewriting explicit per-mode selections", async () => {
    const state = await mkdtemp(join(tmpdir(), "chipmate-default-model-"))
    await writeFile(
      join(state, "model.json"),
      JSON.stringify({
        model: {
          build: { providerID: "legacy", modelID: "deepseek-v4" },
          plan: { providerID: "legacy", modelID: "deepseek-v4" },
        },
        favorite: [{ providerID: "qa-local", modelID: "favorite" }],
      }),
    )
    const conn = createConnection({
      state,
      overlayUpdate: async () => ({
        data: {
          effective: { model: "qa-local/new-default" },
          global: { model: "qa-local/new-default" },
          project: {},
        },
      }),
    })
    const provider = new ChipMateProvider({} as never, conn.service as never)
    const internal = provider as unknown as Internals
    const messages: Array<Record<string, unknown>> = []
    internal.connectionState = "connected"
    internal.webview = { postMessage: async (message) => void messages.push(message as Record<string, unknown>) }

    try {
      await internal.handleUpdateConfig({ model: "qa-local/new-default" }, {}, "default-model-save")

      expect(JSON.parse(await readFile(join(state, "model.json"), "utf-8"))).toEqual({
        model: {
          build: { providerID: "legacy", modelID: "deepseek-v4" },
          plan: { providerID: "legacy", modelID: "deepseek-v4" },
        },
        favorite: [{ providerID: "qa-local", modelID: "favorite" }],
      })
      expect(messages).toContainEqual(
        expect.objectContaining({
          type: "configUpdated",
          requestId: "default-model-save",
          config: expect.objectContaining({ model: "qa-local/new-default" }),
        }),
      )
      expect(messages.some((message) => message.type === "modelSelectionsLoaded")).toBe(false)
    } finally {
      await rm(state, { recursive: true, force: true })
    }
  })

  it("reports a protocol mismatch without publishing undefined config", async () => {
    const conn = createConnection({
      overlayUpdate: async () => ({ data: { subagent_model: "legacy/small" } }),
    })
    const provider = new ChipMateProvider({} as never, conn.service as never)
    const internal = provider as unknown as Internals
    const messages: Array<Record<string, unknown>> = []
    internal.connectionState = "connected"
    internal.webview = { postMessage: async (message) => void messages.push(message as Record<string, unknown>) }

    await internal.handleUpdateConfig(
      {},
      {},
      "legacy-overlay-response",
      [["subagent_model"], ["subagent_variant"]],
      [],
    )

    expect(messages).toContainEqual(
      expect.objectContaining({
        type: "configUpdateFailed",
        requestId: "legacy-overlay-response",
        reason: "protocol-mismatch",
        stage: "confirm",
      }),
    )
    expect(messages.some((message) => message.type === "configUpdated")).toBe(false)
  })

  it("aborts a hung overlay write and releases pending save state", async () => {
    const conn = createConnection({
      overlayUpdate: async (_patch, request) =>
        new Promise((_resolve, reject) => {
          request?.signal?.addEventListener("abort", () => reject(request.signal?.reason), { once: true })
        }),
    })
    const provider = new ChipMateProvider({} as never, conn.service as never)
    const internal = provider as unknown as Internals
    const messages: unknown[] = []
    internal.connectionState = "connected"
    internal.configSaveTimeoutMs = 5
    internal.webview = { postMessage: async (message) => void messages.push(message) }

    await internal.handleUpdateConfig({}, { indexing: { model: "working-model" } }, "timeout-save")

    expect(internal.pending).toBe(0)
    expect(messages).toContainEqual(
      expect.objectContaining({
        type: "configUpdateFailed",
        requestId: "timeout-save",
        reason: "timeout",
        stage: "write-project",
      }),
    )
  })

  it("does not wait for ancillary provider refresh after config acknowledgement", async () => {
    const conn = createConnection()
    const provider = new ChipMateProvider({} as never, conn.service as never)
    const internal = provider as unknown as Internals
    internal.connectionState = "connected"
    internal.fetchAndSendProviders = () => new Promise(() => undefined)

    await internal.handleUpdateConfig({ hide_prompt_training_models: true }, {}, "background-refresh")

    expect(conn.patches()).toHaveLength(1)
  })

  it("fetchAndSendIndexingStatus uses current session directory header", async () => {
    const worktree = "/repo/中文 workspace/.chipmate/worktrees/feature"
    const calls: { input: RequestInfo | URL; init?: RequestInit }[] = []
    const original = globalThis.fetch

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push({ input, init })
      return new Response(
        JSON.stringify({
          state: "Disabled",
          message: "Indexing is disabled in worktree sessions.",
          processedFiles: 0,
          totalFiles: 0,
          percent: 0,
        }),
        {
          status: 200,
          headers: { "content-type": "application/json" },
        },
      )
    }) as typeof fetch

    try {
      const provider = new ChipMateProvider(
        {} as never,
        {
          getClient: () => ({}) as never,
          getServerConfig: () => ({ baseUrl: "http://127.0.0.1:9999", password: "secret" }),
        } as never,
      )
      const internal = provider as unknown as Internals
      provider.setSessionDirectory("ses_worktree", worktree)
      internal.currentSession = { id: "ses_worktree" }

      await internal.fetchAndSendIndexingStatus()

      expect(calls.length).toBe(1)
      const headers = new Headers(calls[0]?.init?.headers)
      const auth = Buffer.from("chipmate:secret").toString("base64")
      expect(headers.get("Authorization")).toBe(`Basic ${auth}`)
      expect(headers.get("x-chipmate-directory")).toBe(encodeURIComponent(worktree))
    } finally {
      globalThis.fetch = original
    }
  })

  it("uses the panel project instead of the current session worktree", async () => {
    const calls: RequestInit[] = []
    const original = globalThis.fetch
    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      calls.push(init ?? {})
      return status("panel")
    }) as typeof fetch

    try {
      const conn = createIndexingConnection()
      const provider = new ChipMateProvider({} as never, conn.service as never, undefined, {
        projectDirectory: "/repo-b",
      })
      const internal = provider as unknown as Internals
      provider.setSessionDirectory("ses_worktree", "/repo-a/worktree")
      internal.currentSession = { id: "ses_worktree" }

      await internal.fetchAndSendIndexingStatus()

      expect(calls).toHaveLength(1)
      expect(new Headers(calls[0]?.headers).get("x-chipmate-directory")).toBe(encodeURIComponent("/repo-b"))
    } finally {
      globalThis.fetch = original
    }
  })

  it("only accepts indexing events for the panel project", () => {
    const conn = createIndexingConnection()
    const provider = new ChipMateProvider({} as never, conn.service as never, undefined, {
      projectDirectory: "/repo-b",
    })
    const internal = provider as unknown as Internals

    internal.handleEvent(event("wrong project"), "/repo-a/worktree")
    internal.handleEvent(event("missing directory"))
    expect(internal.cachedIndexingStatusMessage).toBeNull()

    internal.handleEvent(event("panel project"), "/repo-b")
    expect(cached(internal)).toBe("panel project")
  })

  it("keeps two project panels isolated on a shared event dispatcher", () => {
    const conn = createIndexingConnection()
    const a = new ChipMateProvider({} as never, conn.service as never, undefined, { projectDirectory: "/repo-a" })
    const b = new ChipMateProvider({} as never, conn.service as never, undefined, { projectDirectory: "/repo-b" })
    const first = a as unknown as Internals
    const second = b as unknown as Internals
    const emit = (payload: unknown, directory?: string) => {
      first.handleEvent(payload, directory)
      second.handleEvent(payload, directory)
    }

    emit(event("repo a"), "/repo-a")
    expect(cached(first)).toBe("repo a")
    expect(second.cachedIndexingStatusMessage).toBeNull()

    emit(event("missing"))
    expect(cached(first)).toBe("repo a")
    expect(second.cachedIndexingStatusMessage).toBeNull()

    emit(event("repo b"), "/repo-b")
    expect(cached(first)).toBe("repo a")
    expect(cached(second)).toBe("repo b")
  })

  it("does not let an old project response overwrite the new project", async () => {
    const pending = Promise.withResolvers<Response>()
    const original = globalThis.fetch
    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      const dir = directory(init?.headers)
      if (dir === "/repo-a") return pending.promise
      return status("project b")
    }) as typeof fetch

    try {
      const conn = createIndexingConnection()
      const provider = new ChipMateProvider({} as never, conn.service as never, undefined, {
        projectDirectory: "/repo-a",
      })
      const internal = provider as unknown as Internals

      const old = internal.fetchAndSendIndexingStatus()
      provider.setProjectDirectory("/repo-b")
      await internal.fetchAndSendIndexingStatus()
      pending.resolve(status("project a"))
      await old

      expect(cached(internal)).toBe("project b")
    } finally {
      globalThis.fetch = original
    }
  })

  it("does not let an old HTTP response overwrite a newer SSE status", async () => {
    const pending = Promise.withResolvers<Response>()
    const original = globalThis.fetch
    globalThis.fetch = (() => pending.promise) as typeof fetch

    try {
      const conn = createIndexingConnection()
      const provider = new ChipMateProvider({} as never, conn.service as never, undefined, {
        projectDirectory: "/repo-b",
      })
      const internal = provider as unknown as Internals

      const old = internal.fetchAndSendIndexingStatus()
      internal.handleEvent(event("live"), "/repo-b")
      pending.resolve(status("stale", "Standby"))
      await old

      expect(cached(internal)).toBe("live")
    } finally {
      globalThis.fetch = original
    }
  })

  it("does not let a project-switch snapshot overwrite a newer SSE status", async () => {
    const original = globalThis.fetch
    const pending: Array<{ dir: string; response: PromiseWithResolvers<Response> }> = []
    globalThis.fetch = ((_input: RequestInfo | URL, init?: RequestInit) => {
      const response = Promise.withResolvers<Response>()
      pending.push({ dir: directory(init?.headers), response })
      return response.promise
    }) as typeof fetch

    try {
      const conn = createIndexingConnection()
      const provider = new ChipMateProvider({} as never, conn.service as never, undefined, {
        projectDirectory: "/repo-a",
      })
      const internal = provider as unknown as Internals
      internal.connectionState = "connected"

      provider.setProjectDirectory("/repo-b")
      provider.setProjectDirectory("/repo-a")
      internal.handleEvent(event("stale a"), "/repo-a")

      const current = pending.findLast((item) => item.dir === "/repo-a")
      expect(current).toBeDefined()
      current!.response.resolve(status("fresh a"))
      await current!.response.promise
      await Promise.resolve()

      expect(cached(internal)).toBe("stale a")
      for (const item of pending) {
        if (item === current) continue
        item.response.resolve(status("stale b"))
      }
    } finally {
      globalThis.fetch = original
    }
  })

  it("does not let a stalled newer request block an earlier status response", async () => {
    const first = Promise.withResolvers<Response>()
    const second = Promise.withResolvers<Response>()
    const original = globalThis.fetch
    let calls = 0
    globalThis.fetch = (() => {
      calls += 1
      return calls === 1 ? first.promise : second.promise
    }) as typeof fetch

    try {
      const conn = createIndexingConnection()
      const provider = new ChipMateProvider({} as never, conn.service as never, undefined, {
        projectDirectory: "/repo-b",
      })
      const internal = provider as unknown as Internals

      const earlier = internal.fetchAndSendIndexingStatus()
      const later = internal.fetchAndSendIndexingStatus()
      expect(calls).toBe(2)

      first.resolve(status("first"))
      await earlier
      expect(cached(internal)).toBe("first")

      second.resolve(status("second"))
      await later
      expect(cached(internal)).toBe("second")
    } finally {
      globalThis.fetch = original
    }
  })

  it("does not let an older same-project request overwrite a newer response", async () => {
    const first = Promise.withResolvers<Response>()
    const second = Promise.withResolvers<Response>()
    const original = globalThis.fetch
    let calls = 0
    globalThis.fetch = (() => {
      calls += 1
      return calls === 1 ? first.promise : second.promise
    }) as typeof fetch

    try {
      const conn = createIndexingConnection()
      const provider = new ChipMateProvider({} as never, conn.service as never, undefined, {
        projectDirectory: "/repo-b",
      })
      const internal = provider as unknown as Internals

      const earlier = internal.fetchAndSendIndexingStatus()
      const later = internal.fetchAndSendIndexingStatus()
      second.resolve(status("newer"))
      await later
      first.resolve(status("older"))
      await earlier

      expect(cached(internal)).toBe("newer")
    } finally {
      globalThis.fetch = original
    }
  })

  it("refreshes once when the effective panel project changes", async () => {
    const original = globalThis.fetch
    const calls: string[] = []
    globalThis.fetch = ((_input: RequestInfo | URL, init?: RequestInit) => {
      calls.push(directory(init?.headers))
      return Promise.resolve(status("project b"))
    }) as typeof fetch

    try {
      const conn = createIndexingConnection()
      const provider = new ChipMateProvider({} as never, conn.service as never, undefined, {
        projectDirectory: "/repo-a",
      })
      const internal = provider as unknown as Internals
      internal.connectionState = "connected"

      provider.setProjectDirectory("/repo-b")
      provider.setProjectDirectory("/repo-b")
      await Promise.resolve()
      expect(calls).toEqual(["/repo-b"])
    } finally {
      globalThis.fetch = original
    }
  })

  it("does not send a headerless status request for an ambiguous panel", async () => {
    const original = globalThis.fetch
    const messages: unknown[] = []
    let calls = 0
    globalThis.fetch = (async () => {
      calls += 1
      return status("wrong")
    }) as typeof fetch

    try {
      const conn = createIndexingConnection()
      const provider = new ChipMateProvider({} as never, conn.service as never, undefined, {
        projectDirectory: null,
      })
      const internal = provider as unknown as Internals
      internal.webview = {
        postMessage: async (message) => {
          messages.push(message)
        },
      }

      await internal.fetchAndSendIndexingStatus()

      expect(calls).toBe(0)
      expect(messages).toEqual([
        expect.objectContaining({
          type: "indexingStatusLoaded",
          status: expect.objectContaining({ state: "Standby" }),
        }),
      ])
    } finally {
      globalThis.fetch = original
    }
  })

  it("replays an offline cache only for the same project", async () => {
    const conn = createIndexingConnection()
    const provider = new ChipMateProvider({} as never, conn.service as never, undefined, {
      projectDirectory: "/repo-a",
    })
    const internal = provider as unknown as Internals
    const messages: unknown[] = []
    internal.webview = {
      postMessage: async (message) => {
        messages.push(message)
      },
    }

    internal.handleEvent(event("project a"), "/repo-a")
    conn.setClient(null)
    messages.length = 0
    await internal.fetchAndSendIndexingStatus()
    expect(messages).toEqual([
      expect.objectContaining({
        type: "indexingStatusLoaded",
        status: expect.objectContaining({ message: "project a" }),
      }),
    ])

    provider.setProjectDirectory("/repo-b")
    messages.length = 0
    await internal.fetchAndSendIndexingStatus()
    expect(messages).toEqual([])
  })

  it("refreshes once when the active session moves to a worktree", async () => {
    const original = globalThis.fetch
    const calls: string[] = []
    globalThis.fetch = ((_input: RequestInfo | URL, init?: RequestInit) => {
      calls.push(directory(init?.headers))
      return Promise.resolve(status("worktree"))
    }) as typeof fetch

    try {
      const conn = createIndexingConnection()
      const provider = new ChipMateProvider({} as never, conn.service as never)
      const internal = provider as unknown as Internals
      internal.setCurrentSession({ id: "ses_worktree" })
      internal.connectionState = "connected"
      internal.fetchAndSendSandboxStatus = async () => undefined

      provider.setSessionDirectory("ses_worktree", "/repo/worktree")
      provider.setSessionDirectory("ses_worktree", "/repo/worktree")
      await Promise.resolve()
      expect(calls).toEqual(["/repo/worktree"])
    } finally {
      globalThis.fetch = original
    }
  })

  it("refreshes the root once when the active worktree override is cleared", async () => {
    const pending = Promise.withResolvers<Response>()
    const original = globalThis.fetch
    const calls: string[] = []
    globalThis.fetch = ((_input: RequestInfo | URL, init?: RequestInit) => {
      calls.push(directory(init?.headers))
      return pending.promise
    }) as typeof fetch

    try {
      const conn = createIndexingConnection()
      const provider = new ChipMateProvider({} as never, conn.service as never)
      const internal = provider as unknown as Internals
      provider.setSessionDirectory("ses_worktree", "/repo/worktree")
      internal.currentSession = { id: "ses_worktree", directory: "/repo/worktree" }
      internal.handleEvent(event("worktree"), "/repo/worktree")
      internal.connectionState = "connected"
      internal.fetchAndSendSandboxStatus = async () => undefined

      provider.markSessionLocal("ses_worktree")

      expect(calls).toEqual(["/repo"])
      expect(internal.cachedIndexingStatusMessage).toBeNull()
      pending.resolve(status("root"))
      await Promise.resolve()
    } finally {
      globalThis.fetch = original
    }
  })

  it("does not let a late worktree memory event override an explicit local target", async () => {
    const original = globalThis.fetch
    const calls: string[] = []
    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      calls.push(directory(init?.headers))
      return status("done")
    }) as typeof fetch

    try {
      const conn = createIndexingConnection()
      const provider = new ChipMateProvider({} as never, conn.service as never)
      const internal = provider as unknown as Internals
      provider.setSessionDirectory("ses_worktree", "/repo/worktree")
      provider.trackSession("ses_worktree")
      internal.currentSession = { id: "ses_worktree", directory: "/repo/worktree" }
      internal.connectionState = "connected"
      internal.fetchAndSendSandboxStatus = async () => undefined
      internal.memory.fetch = async () => undefined

      provider.markSessionLocal("ses_worktree")
      internal.handleEvent(
        {
          type: "memory.updated",
          properties: { sessionID: "ses_worktree" },
        },
        "/repo/worktree",
      )

      expect(internal.getIndexingDirectory()).toBe("/repo")
      expect(calls).toEqual(["/repo"])

      provider.setSessionDirectory("ses_worktree", "/repo/worktree")
      expect(internal.getIndexingDirectory()).toBe("/repo/worktree")
      expect(calls).toEqual(["/repo", "/repo/worktree"])
    } finally {
      globalThis.fetch = original
    }
  })

  it("does not let a late root memory event override an explicit worktree target", async () => {
    const original = globalThis.fetch
    const calls: string[] = []
    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      calls.push(directory(init?.headers))
      return status("done")
    }) as typeof fetch

    try {
      const conn = createIndexingConnection()
      const provider = new ChipMateProvider({} as never, conn.service as never)
      const internal = provider as unknown as Internals
      provider.trackSession("ses_local")
      internal.currentSession = { id: "ses_local", directory: "/repo" }
      internal.connectionState = "connected"
      internal.fetchAndSendSandboxStatus = async () => undefined
      internal.memory.fetch = async () => undefined
      internal.handleEvent({ type: "memory.updated", properties: { sessionID: "ses_local" } }, "/repo")

      provider.setSessionDirectory("ses_local", "/repo/worktree")
      internal.handleEvent({ type: "memory.updated", properties: { sessionID: "ses_local" } }, "/repo")

      expect(internal.getIndexingDirectory()).toBe("/repo/worktree")
      expect(calls).toEqual(["/repo/worktree"])

      provider.markSessionLocal("ses_local")
      expect(internal.getIndexingDirectory()).toBe("/repo")
      expect(calls).toEqual(["/repo/worktree", "/repo"])
    } finally {
      globalThis.fetch = original
    }
  })

  it("does not let the first inferred event override the current session directory", () => {
    const conn = createIndexingConnection()
    const provider = new ChipMateProvider({} as never, conn.service as never)
    const internal = provider as unknown as Internals
    provider.trackSession("ses_worktree")
    internal.currentSession = { id: "ses_worktree", directory: "/repo/worktree" }
    internal.memory.fetch = async () => undefined

    internal.handleEvent(
      { id: "evt-memory", type: "memory.updated", properties: { sessionID: "ses_worktree" } },
      "/repo",
    )

    expect(provider.getSessionDirectories().get("ses_worktree")).toBe("/repo/worktree")
    expect(internal.getIndexingDirectory()).toBe("/repo/worktree")
  })

  it("lets a forgotten child inherit its parent worktree again", async () => {
    const conn = createIndexingConnection()
    conn.setClient({
      session: {
        get: async () => ({
          data: {
            id: "ses_child",
            slug: "child",
            projectID: "project",
            directory: "/repo/worktree",
            parentID: "ses_parent",
            title: "child",
            time: { created: 1, updated: 1 },
          },
        }),
        messages: async () => ({ data: [] }),
      },
    })
    const provider = new ChipMateProvider({} as never, conn.service as never)
    const internal = provider as unknown as Internals
    internal.recoverPendingPrompts = () => undefined
    provider.setSessionDirectory("ses_parent", "/repo/worktree")
    provider.setSessionDirectory("ses_child", "/repo/worktree")
    provider.forgetSessionDirectory("ses_child")

    await internal.handleSyncSession("ses_child", "ses_parent")

    expect(provider.getSessionDirectories().get("ses_child")).toBe("/repo/worktree")
  })

  it("restores a persisted local target after provider recreation", async () => {
    const original = globalThis.fetch
    const calls: string[] = []
    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      calls.push(directory(init?.headers))
      return status("local")
    }) as typeof fetch

    try {
      const old = createIndexingConnection()
      const first = new ChipMateProvider({} as never, old.service as never)
      const before = first as unknown as Internals
      first.setSessionDirectory("ses_local", "/repo/worktree")
      before.currentSession = { id: "ses_local", directory: "/repo/worktree" }
      first.markSessionLocal("ses_local")
      first.dispose()

      const next = createIndexingConnection()
      const second = new ChipMateProvider({} as never, next.service as never)
      const after = second as unknown as Internals
      second.markSessionLocal("ses_local")
      after.setCurrentSession({ id: "ses_local", directory: "/repo/worktree" })

      await after.fetchAndSendIndexingStatus()

      expect(calls).toEqual(["/repo"])
      second.dispose()
    } finally {
      globalThis.fetch = original
    }
  })

  it("refreshes the root exactly once when the active worktree session is deleted", async () => {
    const original = globalThis.fetch
    const calls: string[] = []
    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      calls.push(directory(init?.headers))
      return status("root")
    }) as typeof fetch

    try {
      const conn = createIndexingConnection()
      const provider = new ChipMateProvider({} as never, conn.service as never)
      const internal = provider as unknown as Internals
      provider.setSessionDirectory("ses_worktree", "/repo/worktree")
      internal.currentSession = { id: "ses_worktree", directory: "/repo/worktree" }
      internal.connectionState = "connected"

      internal.pruneDeletedSession("ses_worktree")
      await Promise.resolve()

      expect(calls).toEqual(["/repo"])
    } finally {
      globalThis.fetch = original
    }
  })

  it("uses the session directory before a worktree override is registered", async () => {
    const original = globalThis.fetch
    const calls: RequestInit[] = []
    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      calls.push(init ?? {})
      return status("worktree")
    }) as typeof fetch

    try {
      const conn = createIndexingConnection()
      const provider = new ChipMateProvider({} as never, conn.service as never)
      const internal = provider as unknown as Internals
      internal.currentSession = { id: "ses_worktree", directory: "/repo/worktree" }

      await internal.fetchAndSendIndexingStatus()

      expect(directory(calls[0]?.headers)).toBe("/repo/worktree")
    } finally {
      globalThis.fetch = original
    }
  })

  it("keeps workspace folders implicit when they are selected again", async () => {
    const dialog = vscode.window.showOpenDialog
    const info = vscode.window.showInformationMessage
    const messages: unknown[] = []
    const notices: string[] = []
    Object.assign(vscode.window, {
      showOpenDialog: async (options: vscode.OpenDialogOptions) => {
        expect(options.defaultUri?.fsPath).toBe("/repo-b")
        return [vscode.Uri.file("/repo-b/docs")]
      },
      showInformationMessage: async (message: string) => {
        notices.push(message)
        return undefined
      },
    })

    try {
      const conn = createIndexingConnection()
      const provider = new ChipMateProvider({} as never, conn.service as never, undefined, {
        projectDirectory: "/repo-b",
      })
      const internal = provider as unknown as Internals
      provider.setSessionDirectory("ses_worktree", "/repo-a/worktree")
      internal.currentSession = { id: "ses_worktree" }
      internal.webview = {
        postMessage: async (message) => {
          messages.push(message)
        },
      }

      await internal.selectDocumentRagFolder()

      expect(messages).toEqual([])
      expect(notices).toEqual(["Folders inside the current workspace are already included in Document RAG."])
    } finally {
      Object.assign(vscode.window, { showOpenDialog: dialog, showInformationMessage: info })
    }
  })

  it("ignores workspace folders and returns multiple workspace-scoped external approvals", async () => {
    const dialog = vscode.window.showOpenDialog
    const warning = vscode.window.showWarningMessage
    const info = vscode.window.showInformationMessage
    const messages: unknown[] = []
    const notices: string[] = []
    Object.assign(vscode.window, {
      showOpenDialog: async () => [
        vscode.Uri.file("/repo/docs"),
        vscode.Uri.file("/shared/manuals"),
        vscode.Uri.file("/shared/specs"),
      ],
      showWarningMessage: async (_message: string, _options: vscode.MessageOptions, action: string) => action,
      showInformationMessage: async (message: string) => {
        notices.push(message)
        return undefined
      },
    })

    try {
      const conn = createIndexingConnection()
      const provider = new ChipMateProvider({} as never, conn.service as never, undefined, {
        projectDirectory: "/repo",
      })
      const internal = provider as unknown as Internals
      internal.webview = {
        postMessage: async (message) => {
          messages.push(message)
        },
      }

      await internal.selectDocumentRagFolder("project")

      expect(messages).toContainEqual({
        type: "documentRagFoldersSelected",
        scope: "project",
        paths: ["/shared/manuals", "/shared/specs"],
        approvals: [
          { path: "/shared/manuals", workspace: "/repo" },
          { path: "/shared/specs", workspace: "/repo" },
        ],
      })
      expect(notices).toEqual(["Folders inside the current workspace are already included in Document RAG."])
    } finally {
      Object.assign(vscode.window, {
        showOpenDialog: dialog,
        showWarningMessage: warning,
        showInformationMessage: info,
      })
    }
  })

  it("returns an unscoped approval for a globally selected external folder", async () => {
    const dialog = vscode.window.showOpenDialog
    const warning = vscode.window.showWarningMessage
    const messages: unknown[] = []
    Object.assign(vscode.window, {
      showOpenDialog: async () => [vscode.Uri.file("/shared/manuals")],
      showWarningMessage: async (_message: string, _options: vscode.MessageOptions, action: string) => action,
    })

    try {
      const conn = createIndexingConnection()
      const provider = new ChipMateProvider({} as never, conn.service as never, undefined, {
        projectDirectory: "/repo",
      })
      const internal = provider as unknown as Internals
      internal.webview = {
        postMessage: async (message) => {
          messages.push(message)
        },
      }

      await internal.selectDocumentRagFolder("global")

      expect(messages).toContainEqual({
        type: "documentRagFoldersSelected",
        scope: "global",
        paths: ["/shared/manuals"],
        approvals: [{ path: "/shared/manuals" }],
      })
    } finally {
      Object.assign(vscode.window, { showOpenDialog: dialog, showWarningMessage: warning })
    }
  })

  it("does not add external folders when authorization is cancelled", async () => {
    const dialog = vscode.window.showOpenDialog
    const warning = vscode.window.showWarningMessage
    const messages: unknown[] = []
    Object.assign(vscode.window, {
      showOpenDialog: async () => [vscode.Uri.file("/shared/manuals")],
      showWarningMessage: async () => undefined,
    })

    try {
      const conn = createIndexingConnection()
      const provider = new ChipMateProvider({} as never, conn.service as never, undefined, {
        projectDirectory: "/repo",
      })
      const internal = provider as unknown as Internals
      internal.webview = {
        postMessage: async (message) => {
          messages.push(message)
        },
      }

      await internal.selectDocumentRagFolder("global")

      expect(messages).toEqual([])
    } finally {
      Object.assign(vscode.window, { showOpenDialog: dialog, showWarningMessage: warning })
    }
  })

  it("drops external folder approval when the project changes during authorization", async () => {
    const dialog = vscode.window.showOpenDialog
    const warning = vscode.window.showWarningMessage
    const pending = Promise.withResolvers<string | undefined>()
    const ready = Promise.withResolvers<void>()
    const messages: unknown[] = []
    Object.assign(vscode.window, {
      showOpenDialog: async () => [vscode.Uri.file("/shared/manuals")],
      showWarningMessage: (_message: string, options?: vscode.MessageOptions) => {
        if (!options?.modal) return Promise.resolve(undefined)
        ready.resolve()
        return pending.promise
      },
    })

    try {
      const conn = createIndexingConnection()
      const provider = new ChipMateProvider({} as never, conn.service as never, undefined, {
        projectDirectory: "/repo-a",
      })
      const internal = provider as unknown as Internals
      internal.webview = {
        postMessage: async (message) => {
          messages.push(message)
        },
      }

      const task = internal.selectDocumentRagFolder("project")
      await ready.promise
      provider.setProjectDirectory("/repo-b")
      pending.resolve("Allow and Add")
      await task

      expect(messages.some((message) => (message as { type?: string }).type === "documentRagFoldersSelected")).toBe(
        false,
      )
    } finally {
      Object.assign(vscode.window, { showOpenDialog: dialog, showWarningMessage: warning })
    }
  })

  it("drops Document RAG folder picks after an A to B to A project switch", async () => {
    const original = vscode.window.showOpenDialog
    const pending = Promise.withResolvers<vscode.Uri[] | undefined>()
    const messages: unknown[] = []
    Object.assign(vscode.window, { showOpenDialog: () => pending.promise })

    try {
      const conn = createIndexingConnection()
      const provider = new ChipMateProvider({} as never, conn.service as never, undefined, {
        projectDirectory: "/repo-a",
      })
      const internal = provider as unknown as Internals
      internal.webview = {
        postMessage: async (message) => {
          messages.push(message)
        },
      }

      const task = internal.selectDocumentRagFolder()
      provider.setProjectDirectory("/repo-b")
      provider.setProjectDirectory("/repo-a")
      pending.resolve([vscode.Uri.file("/repo-a/docs")])
      await task

      expect(messages.some((message) => (message as { type?: string }).type === "documentRagFoldersSelected")).toBe(
        false,
      )
    } finally {
      Object.assign(vscode.window, { showOpenDialog: original })
    }
  })

  it("drops Document RAG folder picks after provider disposal", async () => {
    const original = vscode.window.showOpenDialog
    const pending = Promise.withResolvers<vscode.Uri[] | undefined>()
    const messages: unknown[] = []
    Object.assign(vscode.window, { showOpenDialog: () => pending.promise })

    try {
      const conn = createIndexingConnection()
      const provider = new ChipMateProvider({} as never, conn.service as never, undefined, {
        projectDirectory: "/repo-a",
      })
      const internal = provider as unknown as Internals
      internal.webview = {
        postMessage: async (message) => {
          messages.push(message)
        },
      }

      const task = internal.selectDocumentRagFolder()
      provider.dispose()
      pending.resolve([vscode.Uri.file("/repo-a/docs")])
      await task

      expect(messages.some((message) => (message as { type?: string }).type === "documentRagFoldersSelected")).toBe(
        false,
      )
    } finally {
      Object.assign(vscode.window, { showOpenDialog: original })
    }
  })

  it("rebuilds documents and accepts the returned status for the panel project", async () => {
    const calls: { input: string; init?: RequestInit }[] = []
    const original = globalThis.fetch
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push({ input: input.toString(), init })
      return status("rebuilt")
    }) as typeof fetch

    try {
      const conn = createIndexingConnection()
      const provider = new ChipMateProvider({} as never, conn.service as never, undefined, {
        projectDirectory: "/repo-b",
      })
      const internal = provider as unknown as Internals

      await internal.rebuildDocumentRag()

      expect(calls).toHaveLength(1)
      expect(calls[0]?.input.endsWith("/indexing/documents/rebuild")).toBe(true)
      expect(calls[0]?.init?.method).toBe("POST")
      expect(new Headers(calls[0]?.init?.headers).get("x-chipmate-directory")).toBe(encodeURIComponent("/repo-b"))
      expect(cached(internal)).toBe("rebuilt")
    } finally {
      globalThis.fetch = original
    }
  })

  it("drops a rebuild response after the panel project changes", async () => {
    const pending = Promise.withResolvers<Response>()
    const original = globalThis.fetch
    globalThis.fetch = (() => pending.promise) as typeof fetch

    try {
      const conn = createIndexingConnection()
      const provider = new ChipMateProvider({} as never, conn.service as never, undefined, {
        projectDirectory: "/repo-a",
      })
      const internal = provider as unknown as Internals

      const task = internal.rebuildDocumentRag()
      provider.setProjectDirectory("/repo-b")
      pending.resolve(status("old rebuild"))
      await task

      expect(internal.cachedIndexingStatusMessage).toBeNull()
    } finally {
      globalThis.fetch = original
    }
  })

  it("drops a status response that arrives after provider disposal", async () => {
    const pending = Promise.withResolvers<Response>()
    const original = globalThis.fetch
    globalThis.fetch = (() => pending.promise) as typeof fetch

    try {
      const conn = createIndexingConnection()
      const provider = new ChipMateProvider({} as never, conn.service as never, undefined, {
        projectDirectory: "/repo-b",
      })
      const internal = provider as unknown as Internals

      const task = internal.fetchAndSendIndexingStatus()
      provider.dispose()
      pending.resolve(status("late"))
      await task

      expect(internal.cachedIndexingStatusMessage).toBeNull()
    } finally {
      globalThis.fetch = original
    }
  })

  it("drops a status response from a replaced client", async () => {
    const original = globalThis.fetch
    const pending = Promise.withResolvers<Response>()
    globalThis.fetch = (() => pending.promise) as typeof fetch

    try {
      const conn = createIndexingConnection()
      const provider = new ChipMateProvider({} as never, conn.service as never, undefined, {
        projectDirectory: "/repo-a",
      })
      const internal = provider as unknown as Internals
      const request = internal.fetchAndSendIndexingStatus()

      conn.setClient({})
      pending.resolve(status("old client"))
      await request

      expect(internal.cachedIndexingStatusMessage).toBeNull()
    } finally {
      globalThis.fetch = original
    }
  })

  it("forwards indexing.status when directory only differs by Windows drive casing", () => {
    const provider = new ChipMateProvider(
      {} as never,
      {
        resolveEventSessionId: () => undefined,
      } as never,
    )
    const internal = provider as unknown as Internals
    provider.setSessionDirectory("ses_worktree", "C:/Repo/Work")
    internal.currentSession = { id: "ses_worktree" }

    const desc = Object.getOwnPropertyDescriptor(process, "platform")
    Object.defineProperty(process, "platform", { value: "win32", configurable: true })
    try {
      internal.handleEvent(
        {
          type: "indexing.status",
          properties: {
            status: {
              state: "Complete",
              message: "Done",
              processedFiles: 10,
              totalFiles: 10,
              percent: 100,
            },
          },
        },
        "c:/repo/work",
      )
    } finally {
      if (desc) Object.defineProperty(process, "platform", desc)
    }

    const msg = internal.cachedIndexingStatusMessage as { type?: string; status?: { state?: string } } | undefined
    expect(msg?.type).toBe("indexingStatusLoaded")
    expect(msg?.status?.state).toBe("Complete")
  })
})

it("同窗口首次模型列表读取期间的重复界面请求共用结果，保存后重新读取", async () => {
  const connection = createIndexingConnection()
  const ready = Promise.withResolvers<void>()
  let reads = 0
  connection.setClient({ provider: { list: async () => {
    reads++
    await ready.promise
    return { data: { all: [], connected: [], default: {} } }
  } } })
  const provider = new ChipMateProvider({} as never, connection.service as never)
  const internal = provider as unknown as Internals
  try {
    const first = internal.fetchAndSendProviders()
    const again = internal.fetchAndSendProviders(true)
    ready.resolve()
    await Promise.all([first, again])
    expect(reads).toBe(1)
    await internal.fetchAndSendProviders()
    expect(reads).toBe(2)
  } finally {
    ready.resolve()
    provider.dispose()
  }
})
