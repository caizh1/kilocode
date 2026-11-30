import { describe, it, expect } from "bun:test"
import { loadSessions, flushPendingSessionRefresh, type SessionRefreshContext } from "../../src/chipmate-provider-utils"

// vscode mock is provided by the shared preload (tests/setup/vscode-mock.ts)
const { ChipMateProvider } = await import("../../src/ChipMateProvider")

type State = "connecting" | "connected" | "disconnected" | "error"

type ProviderInternals = {
  connectionState: State
  pendingSessionRefresh: boolean
  webview: { postMessage: (message: unknown) => Promise<unknown> } | null
  initializeConnection: () => Promise<void>
  handleLoadSessions: () => Promise<void>
  syncWebviewState: (reason: string) => Promise<void>
  fetchAndSendIndexingStatus: () => Promise<void>
}

function createContext(overrides?: Partial<SessionRefreshContext>): SessionRefreshContext & { sent: unknown[] } {
  const sent: unknown[] = []
  return {
    pendingSessionRefresh: false,
    connectionState: "connecting",
    listSessions: null,
    sessionDirectories: new Map(),
    workspaceDirectory: "/repo",
    postMessage: (msg: unknown) => sent.push(msg),
    sent,
    ...overrides,
  }
}

function createListSessions() {
  const calls: string[] = []
  const fn = async (dir: string) => {
    calls.push(dir)
    return []
  }
  return { calls, fn }
}

function createClient() {
  const calls: string[] = []
  return {
    calls,
    session: {
      list: async (params: { directory: string }) => {
        calls.push(params.directory)
        return { data: [] }
      },
    },
    provider: {
      list: async () => ({ data: { all: [], connected: {}, default: {} } }),
    },
    app: {
      agents: async () => ({ data: [] }),
      skills: async () => ({ data: [] }),
    },
    command: { list: async () => ({ data: [] }) },
    project: { current: async () => ({ data: {} }) },
    global: { config: { get: async () => ({ data: {} }) } },
    config: {
      get: async () => ({ data: {} }),
      overlay: async () => ({ data: { effective: {} } }),
    },
    indexing: {
      status: async () => ({ data: { state: "disabled" } }),
    },
    chipmate: {
      notifications: async () => ({ data: [] }),
      profile: async () => ({ data: {} }),
    },
  }
}

function createConnection(client: ReturnType<typeof createClient>) {
  let migration: (() => void) | undefined
  let current: ReturnType<typeof createClient> | null = null
  let listener: ((state: State, error?: Error) => void | Promise<void>) | undefined
  return {
    connect: async () => {
      current = client
    },
    getClient: () => {
      if (!current) {
        throw new Error("Not connected")
      }
      return current
    },
    onEventFiltered: () => () => undefined,
    onStateChange: (next: (state: State, error?: Error) => void | Promise<void>) => {
      listener = next
      return () => {
        if (listener === next) listener = undefined
      }
    },
    emit: async (state: State, error?: Error) => listener?.(state, error),
    onNotificationDismissed: () => () => undefined,
    onLanguageChanged: () => () => undefined,
    onProfileChanged: () => () => undefined,
    onMigrationComplete: (callback: () => void) => { migration = callback; return () => { migration = undefined } },
    migrate: () => migration?.(),
    onFavoritesChanged: () => () => undefined,
    onModelSelectorExpandedChanged: () => () => undefined,
    onClearPendingPrompts: () => () => undefined,
    registerDirectoryProvider: () => () => undefined,
    getServerInfo: () => ({ port: 12345 }),
    getServerConfig: () => ({ baseUrl: "http://127.0.0.1:12345", password: "test" }),
    getConnectionState: () => "connected" as const,
    getConnectionError: () => null,
    resolveEventSessionId: () => undefined,
    recordMessageSessionId: () => undefined,
    notifyNotificationDismissed: () => undefined,
  }
}

describe("ChipMateProvider pending session refresh", () => {
  it("keeps worktree sessions with legacy project ids", async () => {
    const sent: unknown[] = []
    const ctx = createContext({
      connectionState: "connected",
      sessionDirectories: new Map([["ses_worktree", "/worktree"]]),
      listSessions: async (dir) => {
        if (dir === "/repo") {
          return [
            {
              id: "ses_root",
              projectID: "project-new",
              title: "root",
              directory: "/repo",
              time: { created: 1, updated: 1 },
            },
          ] as never
        }
        return [
          {
            id: "ses_worktree",
            projectID: "project-old",
            title: "worktree",
            directory: "/worktree",
            time: { created: 2, updated: 2 },
          },
        ] as never
      },
      postMessage: (msg) => sent.push(msg),
    })

    const project = await loadSessions(ctx)

    expect(project).toBe("project-new")
    expect(sent).toHaveLength(1)
    expect((sent[0] as { sessions: { id: string }[] }).sessions.map((s) => s.id)).toEqual(["ses_root", "ses_worktree"])
  })

  it("does not use legacy worktree sessions as canonical project", async () => {
    const sent: unknown[] = []
    const ctx = createContext({
      connectionState: "connected",
      sessionDirectories: new Map([["ses_worktree", "/worktree"]]),
      listSessions: async (dir) => {
        if (dir === "/repo") return [] as never
        return [
          {
            id: "ses_worktree",
            projectID: "project-old",
            title: "worktree",
            directory: "/worktree",
            time: { created: 2, updated: 2 },
          },
        ] as never
      },
      postMessage: (msg) => sent.push(msg),
    })

    const project = await loadSessions(ctx)

    expect(project).toBeUndefined()
    expect(sent).toHaveLength(1)
    expect((sent[0] as { sessions: { id: string }[] }).sessions.map((s) => s.id)).toEqual(["ses_worktree"])
  })

  it("preserves session ids when worktree directory listing fails", async () => {
    const sent: unknown[] = []
    const ctx = createContext({
      connectionState: "connected",
      sessionDirectories: new Map([
        ["ses_wt1", "/worktree1"],
        ["ses_wt2", "/worktree2"],
      ]),
      listSessions: async (dir) => {
        if (dir === "/repo") {
          return [
            {
              id: "ses_root",
              projectID: "project",
              title: "root",
              directory: "/repo",
              time: { created: 1, updated: 1 },
            },
          ] as never
        }
        if (dir === "/worktree1") throw new Error("backend not ready")
        return [
          {
            id: "ses_wt2",
            projectID: "project",
            title: "wt2",
            directory: "/worktree2",
            time: { created: 2, updated: 2 },
          },
        ] as never
      },
      postMessage: (msg) => sent.push(msg),
    })

    await loadSessions(ctx)

    expect(sent).toHaveLength(1)
    const msg = sent[0] as { sessions: { id: string }[]; preserveSessionIds?: string[] }
    expect(msg.sessions.map((s) => s.id)).toEqual(["ses_root", "ses_wt2"])
    expect(msg.preserveSessionIds).toEqual(["ses_wt1"])
  })

  it("omits preserveSessionIds when all directories succeed", async () => {
    const sent: unknown[] = []
    const ctx = createContext({
      connectionState: "connected",
      sessionDirectories: new Map([["ses_wt", "/worktree"]]),
      listSessions: async (dir) => {
        if (dir === "/repo") {
          return [
            {
              id: "ses_root",
              projectID: "project",
              title: "root",
              directory: "/repo",
              time: { created: 1, updated: 1 },
            },
          ] as never
        }
        return [
          {
            id: "ses_wt",
            projectID: "project",
            title: "wt",
            directory: "/worktree",
            time: { created: 2, updated: 2 },
          },
        ] as never
      },
      postMessage: (msg) => sent.push(msg),
    })

    await loadSessions(ctx)

    expect(sent).toHaveLength(1)
    const msg = sent[0] as { sessions: { id: string }[]; preserveSessionIds?: string[] }
    expect(msg.sessions.map((s) => s.id)).toEqual(["ses_root", "ses_wt"])
    expect(msg.preserveSessionIds).toBeUndefined()
  })

  it("flushes deferred refresh via flushPendingSessionRefresh", async () => {
    const { calls, fn } = createListSessions()
    const ctx = createContext()
    ctx.sessionDirectories.set("ses_1", "/worktree")

    await loadSessions(ctx)
    expect(ctx.pendingSessionRefresh).toBe(true)

    ctx.listSessions = fn
    ctx.connectionState = "connected"

    await flushPendingSessionRefresh(ctx)

    expect(calls).toEqual(["/repo", "/worktree"])
    expect(ctx.pendingSessionRefresh).toBe(false)
  })

  it("父会话工具事件只刷新侧聊进展，其他会话不会触发刷新", async () => {
    let filter: ((event: unknown) => boolean) | undefined
    const connection = {
      ...createConnection(createClient()),
      getClient: () => null,
      onEventFiltered(check: (event: unknown) => boolean) {
        filter = check
        return () => { filter = undefined }
      },
    }
    const provider = new ChipMateProvider({} as never, connection as never)
    const internal = provider as unknown as ProviderInternals & {
      currentSession: { id: string; metadata: Record<string, unknown> }
    }
    const messages: unknown[] = []
    await internal.initializeConnection()
    internal.currentSession = {
      id: "ses_side",
      metadata: { "chipmate.sideChat": { sourceSessionID: "ses_parent", boundaryID: "msg_boundary", boundaryTime: 1 } },
    }
    internal.webview = { postMessage: async message => messages.push(message) }
    function update(sessionID: string) {
      return filter?.({
        type: "sync", name: "message.part.updated.1", id: "evt_part",
        data: { sessionID, part: { type: "tool", sessionID } },
      })
    }
    expect(update("ses_other")).toBe(false)
    await Bun.sleep(125)
    expect(messages).not.toContainEqual({ type: "sideChat.activity.changed", sessionID: "ses_side" })
    expect(update("ses_parent")).toBe(false)
    expect(update("ses_parent")).toBe(false)
    await Bun.sleep(125)
    expect(messages.filter(message => (message as { type?: string }).type === "sideChat.activity.changed"))
      .toEqual([{ type: "sideChat.activity.changed", sessionID: "ses_side" }])
  })

  it("flushes deferred refresh in initializeConnection without relying on connected event callback", async () => {
    const client = createClient()
    const connection = createConnection(client)
    const provider = new ChipMateProvider({} as never, connection as never)
    const internal = provider as unknown as ProviderInternals

    provider.setSessionDirectory("ses_1", "/worktree")

    await internal.handleLoadSessions()
    expect(internal.pendingSessionRefresh).toBe(true)

    await internal.initializeConnection()

    expect(client.calls).toEqual(["/repo", "/worktree"])
    expect(internal.pendingSessionRefresh).toBe(false)
  })

  it("does not post not-connected errors while still connecting", async () => {
    const client = createClient()
    const connection = createConnection(client)
    const provider = new ChipMateProvider({} as never, connection as never)
    const internal = provider as unknown as ProviderInternals
    const sent: unknown[] = []

    internal.webview = {
      postMessage: async (message: unknown) => {
        sent.push(message)
      },
    }

    internal.connectionState = "connecting"
    await internal.handleLoadSessions()

    const errors = sent.filter((msg) => {
      if (typeof msg !== "object" || !msg) {
        return false
      }

      return "type" in msg && (msg as { type?: unknown }).type === "error"
    })

    expect(errors).toEqual([])
  })

  it("refreshes indexing before unrelated reconnect synchronization fails", async () => {
    const client = createClient()
    const connection = createConnection(client)
    const provider = new ChipMateProvider({} as never, connection as never)
    const internal = provider as unknown as ProviderInternals
    const calls: string[] = []

    await internal.initializeConnection()
    internal.fetchAndSendIndexingStatus = async () => {
      calls.push("刷新索引")
    }
    internal.syncWebviewState = async () => {
      calls.push("同步面板")
      throw new Error("sync failed")
    }

    await connection.emit("connected")

    expect(calls).toEqual(["刷新索引", "同步面板"])
  })
})


it("QA-012 历史迁移完成事件经真实 Provider 重新发送历史列表", async () => {
  const client = createClient()
  const connection = createConnection(client)
  const provider = new ChipMateProvider({} as never, connection as never)
  const internal = provider as unknown as ProviderInternals
  await internal.initializeConnection()
  client.calls.length = 0
  const received = Promise.withResolvers<unknown>()
  const timeout = setTimeout(() => received.reject(new Error("恢复完成后未刷新历史页面")), 2_000)
  internal.webview = { postMessage: async (message) => {
    if (typeof message === "object" && message && "type" in message && message.type === "sessionsLoaded") received.resolve(message)
  } }
  try {
    connection.migrate()
    await received.promise
    expect(client.calls).toContain("/repo")
  } finally { clearTimeout(timeout) }
})
