import { connections } from "./connections"
import { subscribeSchedulerHeartbeat } from "../scheduler/heartbeat"
import * as vscode from "vscode"
import { createHash, randomUUID } from "node:crypto"
import { realpathSync } from "node:fs"
import { hostname } from "node:os"
import type { Binding, Policy, Snapshot, PrDraft } from "@opencode-ai/core/chipmate/pr-autopilot/types"
import type { ChipMateConnectionService } from "../cli-backend"
import type { SchedulerLogin } from "../scheduler"
import { bindAppearance } from "../../appearance"
import { buildWebviewHtml } from "../../utils"

type Response = {
  bindings: Binding[]
  preview?: Snapshot
  selected?: string
  error?: string
  account?: { id: number; login: string }
  patch?: string
  encoding?: string
  offset?: number
  size?: number
  commit?: string
}
type Action = {
  directory?: string
  op: string
  id?: string
  version?: number
  run?: string
  answer?: string
  url?: string
  policy?: Policy
  connection?: string
  offset?: number
  create?: { head: string; base: string; title: string }
}

const setting = "chipmate.v2.prAutopilot"
const key = (profile: string, origin: string) => `pr-autopilot:${profile}:${origin}`
const safeURL = (url: URL) =>
  !url.username &&
  !url.password &&
  (url.protocol === "https:" ||
    (url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)))
const hash = (value: string) => createHash("sha256").update(value).digest("hex")

export function registerPrAutopilot(
  context: vscode.ExtensionContext,
  connection: ChipMateConnectionService,
  login: SchedulerLogin,
) {
  let panel: vscode.WebviewPanel | undefined
  const fallback = randomUUID()
  const device = context.globalState.get<string>("pr-autopilot.device") ?? randomUUID()
  void context.globalState.update("pr-autopilot.device", device)
  const profileRoot = hash(context.globalStorageUri.fsPath)
  const states = new Map<string, Binding[]>()
  const attached = new Map<string, { profile: string; client: string }>()
  const save = (directory: string, bindings: Binding[]) => {
    const previous = new Map((states.get(directory) ?? []).map((item) => [item.id, item]))
    for (const item of bindings) {
      if ((previous.get(item.id)?.version ?? 0) <= item.version) previous.set(item.id, item)
    }
    states.set(directory, [...previous.values()])
  }
  const announced = new Set<string>()
  let pending: Promise<void> | undefined
  let generation = 0
  let activeProfile: string | undefined
  let disposed = false
  let source: { session: string; message: string } | undefined
  let preset: Partial<Action> | undefined
  let connectionsRequested = false
  const enabled = () => vscode.workspace.getConfiguration().get<boolean>(`${setting}.enabled`, false)
  const roots = () => {
    if (disposed || !enabled() || !vscode.workspace.isTrusted || !login.snapshot().authenticated) return []
    return (vscode.workspace.workspaceFolders ?? []).flatMap((folder) => {
      if (folder.uri.scheme !== "file") return []
      try {
        return [realpathSync(folder.uri.fsPath)]
      } catch {
        return []
      }
    })
  }
  const post = (message: object) => {
    void panel?.webview.postMessage(message)
  }
  const publish = (selected?: string) =>
    post({
      type: "pr.state",
      directories: roots(),
      enabled: enabled(),
      selected,
      online: attached.size > 0,
      device: hostname(),
      bindings: [...states.values()].flat(),
    })
  const identity = async () => {
    const account = await login.require()
    const profile = hash(JSON.stringify([profileRoot, account.server, account.userId]))
    if (activeProfile && activeProfile !== profile) {
      disconnect()
      states.clear()
    }
    activeProfile = profile
    return profile
  }
  const call = async (directory: string, data: object, profile: string, connect = true): Promise<Response> => {
    if (connect) await connection.getClientAsync(directory)
    const config = connection.getServerConfig()
    if (!config) throw new Error("等待 ChipMate 后端连接")
    const client = config.clientID ?? fallback
    const response = await fetch(`${config.baseUrl}/pr-autopilot/command`, {
      method: "POST",
      signal: AbortSignal.timeout(38_000),
      headers: {
        authorization: `Basic ${Buffer.from(`chipmate:${config.password}`).toString("base64")}`,
        "content-type": "application/json",
        "x-chipmate-client-id": client,
        "x-chipmate-directory": directory,
      },
      body: JSON.stringify({
        ...data,
        profile,
        client,
        device,
        autonomous: vscode.workspace.getConfiguration().get<boolean>(`${setting}.autonomous`, false),
      }),
    })
    if (!response.ok) throw new Error(`PR 后端请求失败（${response.status}）`)
    const value = (await response.json()) as Response
    if (value.error) throw new Error(value.error)
    if (connect) attached.set(directory, { profile, client })
    return value
  }
  const accounts = connections(context, identity, async (origin, token) => {
    const directory = roots()[0]
    if (!directory) throw new Error("请打开受信任的项目")
    const result = await call(directory, { op: "connection-check", url: origin, token }, await identity())
    if (!result.account) throw new Error("未取得 Gitea 账号")
    return result.account
  })
  const refreshConnection = async (id: string) => {
    const token = await accounts.token(id)
    if (!token) return
    const profile = await identity()
    for (const [directory, bindings] of states) {
      if (!roots().includes(directory)) continue
      for (const binding of bindings.filter(
        (item) => item.connection === id && item.status !== "closed" && item.status !== "ended",
      )) {
        const result = await call(
          directory,
          { op: "connection", connection: id, token, id: binding.id, version: binding.version, key: randomUUID() },
          profile,
        )
        save(directory, result.bindings)
      }
    }
  }
  const publishConnections = async () => post({ type: "pr.connections", connections: await accounts.list() })
  const disconnect = () => {
    generation++
    for (const [directory, item] of attached) {
      void call(directory, { op: "disconnect" }, item.profile, false).catch(() => undefined)
    }
    attached.clear()
  }
  const cycle = () => {
    if (pending) return pending
    const stamp = generation
    pending = (async () => {
      const directories = roots()
      for (const directory of attached.keys())
        if (!directories.includes(directory)) {
          const item = attached.get(directory)!
          attached.delete(directory)
          states.delete(directory)
          void call(directory, { op: "disconnect" }, item.profile, false).catch(() => undefined)
        }
      if (!directories.length) {
        publish()
        return
      }
      const profile = await identity()
      await Promise.allSettled(
        directories.map(async (directory) => {
          try {
            const current = states.get(directory) ?? (await call(directory, { op: "list" }, profile)).bindings
            const tokens: Record<string, string> = {}
            for (const item of current.filter(
              (item) =>
                item.status === "active" || item.runs.some((run) => ["uncertain", "publishing"].includes(run.status)),
            )) {
              if (item.connection) {
                const value = await accounts.token(item.connection)
                if (value) tokens[item.connection] = value
              } else {
                const value = await context.secrets.get(key(profile, item.target.origin))
                if (value) tokens[item.target.origin] = value
              }
            }
            if (stamp !== generation || !roots().includes(directory)) return
            const result = await call(directory, { op: "tick", tokens }, profile)
            if (stamp !== generation) return
            save(directory, result.bindings)
            for (const item of result.bindings) {
              const run = item.runs.find((run) => ["approval", "decision", "uncertain"].includes(run.status))
              if (!run || announced.has(`${run.id}:${run.status}`)) continue
              announced.add(`${run.id}:${run.status}`)
              void vscode.window
                .showInformationMessage(`PR #${item.target.number} 有待处理事项`, "查看我的 PR")
                .then((action) => {
                  if (action) open(item.id)
                })
            }
          } catch (error) {
            if (stamp === generation)
              post({ type: "pr.error", message: error instanceof Error ? error.message : String(error) })
          }
        }),
      )
      publish()
    })()
      .catch((error) => post({ type: "pr.error", message: String(error) }))
      .finally(() => {
        pending = undefined
      })
    return pending
  }
  const openSession = async (directory: string, id?: string, runID?: string) => {
    const binding = states.get(directory)?.find((item) => item.id === id)
    const run = binding?.runs.find((item) => item.id === runID)
    const session = run?.pending?.session ?? run?.session ?? run?.preparationSession
    const workspace = run?.pending?.directory ?? run?.workspace ?? run?.preparationDirectory
    if (!session || !workspace) throw new Error("找不到维护会话")
    await connection.getClientAsync(workspace)
    await vscode.commands.executeCommand("chipmate.v2.openInTab", { sessionID: session, directory: workspace })
    post({ type: "pr.result" })
  }
  const urlFor = (action: Action & { directory: string }) =>
    action.url ?? states.get(action.directory)?.find((item) => item.id === action.id)?.snapshot.url
  const exportPatch = async (action: Action & { directory: string }, profile: string, result: Response) => {
    const target = await vscode.window.showSaveDialog({
      defaultUri: vscode.Uri.file(`pr-${action.run ?? "candidate"}.patch`),
      filters: { "Git 补丁": ["patch"] },
    })
    if (target) {
      const chunks = [Buffer.from(result.patch!, result.encoding === "base64" ? "base64" : "utf8")]
      let offset = result.offset ?? chunks[0].length
      while (offset < (result.size ?? offset)) {
        const next = await call(action.directory, { ...action, offset }, profile)
        if (next.commit !== result.commit || next.size !== result.size || !next.offset || next.offset <= offset)
          throw new Error("导出期间候选已变化，请重新导出")
        chunks.push(Buffer.from(next.patch ?? "", "base64"))
        offset = next.offset
      }
      await vscode.workspace.fs.writeFile(target, Buffer.concat(chunks))
    }
  }
  const perform = async (action: Action & { directory: string }, profile: string, stamp: number) => {
    const targetURL = urlFor(action)
    const needsToken = !!targetURL && ["preview", "bind", "create", "connection"].includes(action.op)
    const selected = needsToken
      ? action.connection
        ? (await accounts.list()).find(
            (item) => item.id === action.connection && item.origin === new URL(targetURL!).origin,
          )
        : await accounts.choose(new URL(targetURL!).origin)
      : undefined
    const token = selected ? await accounts.token(selected.id) : undefined
    if (needsToken && !token) throw new Error("请选择可用的代码托管连接")
    if (stamp !== generation || !roots().includes(action.directory)) throw new Error("执行端或登录状态已变化")
    const result = await call(
      action.directory,
      {
        ...action,
        ...(action.op === "export" ? { offset: 0 } : {}),
        connection: selected?.id ?? action.connection,
        key: randomUUID(),
        token,
        source,
      },
      profile,
    )
    if (stamp !== generation) return post({ type: "pr.result" })
    if (action.op === "diff") {
      post({
        type: "pr.diff",
        run: action.run,
        commit: result.commit,
        offset: action.offset ?? 0,
        next: result.offset,
        size: result.size,
        text: Buffer.from(result.patch ?? "", "base64").toString("utf8"),
      })
      return post({ type: "pr.result" })
    }
    if (result.patch !== undefined) await exportPatch(action, profile, result)
    save(action.directory, result.bindings)
    publish(result.selected)
    post({ type: "pr.result", preview: result.preview })
    if (result.selected && ["bind", "create"].includes(action.op)) {
      source = undefined
      preset = undefined
    }
    if (action.op !== "preview") void cycle()
  }
  const manageConnection = async (action: Action) => {
    if (action.op === "add") await accounts.add()
    if (action.op === "replace") {
      const replaced = await accounts.add(undefined, action.connection)
      if (replaced) await refreshConnection(replaced.id)
    }
    if (action.op === "check" && action.connection) await accounts.verify(action.connection)
    if (action.op === "remove" && action.connection) await accounts.remove(action.connection)
    await publishConnections()
    post({ type: "pr.result" })
    void cycle()
  }
  const saveDraft = async (draft?: PrDraft) => {
    if (draft && !["bind", "create"].includes(draft.op)) return
    if (draft && Object.values(draft).some((value) => typeof value === "string" && value.length > 16000)) return
    if (draft?.url && /^https?:\/\/[^/]*@|[?#]/.test(draft.url)) return
    await context.workspaceState.update(`pr-autopilot.draft:${await identity()}`, draft)
  }
  const receive = async (message: { type: string; action?: Action; url?: string; draft?: PrDraft }) => {
    if (message.type === "pr.ready") {
      publish()
      await publishConnections()
      if (connectionsRequested) post({ type: "pr.show-connections" })
      post({
        type: "pr.draft",
        draft: preset ? undefined : context.workspaceState.get(`pr-autopilot.draft:${await identity()}`),
      })
      if (preset) post({ type: "pr.preset", value: preset })
      await cycle()
      return
    }
    if (message.type === "pr.draft") {
      return saveDraft(message.draft)
    }
    const action = message.action
    if (message.type === "pr.connection" && action) {
      return manageConnection(action)
    }
    if (message.type === "pr.external" && typeof message.url === "string") {
      const url = new URL(message.url)
      if (safeURL(url)) await vscode.env.openExternal(vscode.Uri.parse(url.toString()))
      return
    }
    if (message.type !== "pr.action") return
    if (!action?.directory || !roots().includes(action.directory))
      throw new Error("请启用 PR 自动维护并打开受信任的项目")
    const stamp = generation
    const profile = await identity()
    if (action.op === "open-session") return openSession(action.directory, action.id, action.run)
    await perform({ ...action, directory: action.directory }, profile, stamp)
  }
  const open = (selected?: string) => {
    if (!panel) {
      const view = vscode.window.createWebviewPanel("chipmate.v2.MyPullRequests", "我的 PR", vscode.ViewColumn.Active, {
        enableScripts: true,
        retainContextWhenHidden: true,
        localResourceRoots: [context.extensionUri],
      })
      panel = view
      bindAppearance(view)
      const asset = (...parts: string[]) =>
        view.webview.asWebviewUri(vscode.Uri.joinPath(context.extensionUri, ...parts))
      view.webview.html = buildWebviewHtml(view.webview, {
        scriptUri: asset("dist", "pr-autopilot.js"),
        styleUri: asset("dist", "pr-autopilot.css"),
        iconsBaseUri: asset("assets", "icons"),
        motionBaseUri: asset("assets", "loading-motion"),
        workerUri: asset("dist", "shiki-worker.js"),
        title: "我的 PR",
        nativeNavigation: true,
      })
      const messages = view.webview.onDidReceiveMessage(
        (message) =>
          void receive(message).catch((error) =>
            post({ type: "pr.error", message: error instanceof Error ? error.message : String(error) }),
          ),
      )
      view.onDidDispose(() => {
        messages.dispose()
        panel = undefined
      })
    } else panel.reveal()
    publish(selected)
    if (preset) post({ type: "pr.preset", value: preset })
    void cycle()
  }
  context.subscriptions.push(
    subscribeSchedulerHeartbeat(() => {
      void cycle()
    }),
    vscode.commands.registerCommand("chipmate.v2.forgeConnections", () => {
      connectionsRequested = true
      open()
      post({ type: "pr.show-connections" })
    }),
    vscode.commands.registerCommand("chipmate.v2.myPullRequests", (id?: string) => {
      preset = undefined
      source = undefined
      open(id)
    }),
    vscode.commands.registerCommand(
      "chipmate.v2.preparePrAutopilot",
      (input?: { action: Partial<Action>; source: typeof source }) => {
        preset = input?.action
        source = input?.source
        open()
      },
    ),
    vscode.workspace.onDidChangeWorkspaceFolders(() => {
      void cycle()
    }),
    vscode.workspace.onDidGrantWorkspaceTrust(() => {
      void cycle()
    }),
    vscode.workspace.onDidChangeConfiguration((event) => {
      if (!event.affectsConfiguration(`${setting}.enabled`)) return
      if (!enabled()) disconnect()
      void cycle()
    }),
    login.onDidChange(() => {
      if (!login.snapshot().authenticated) {
        disconnect()
        activeProfile = undefined
        states.clear()
        publish()
      }
      void cycle()
    }),
    {
      dispose: connection.onEvent((event) => {
        if (event.type === "pr_autopilot.changed") void cycle()
      }),
    },
    {
      dispose: () => {
        disposed = true
        disconnect()
        panel?.dispose()
      },
    },
  )
}
