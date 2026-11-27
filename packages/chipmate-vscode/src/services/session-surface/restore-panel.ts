import { randomUUID } from "node:crypto"
import type { Event, WebviewPanel } from "vscode"
import type { MainEditorPanelStateV1, SessionSurfaceKey } from "../../shared/session-surface"
import type { LoginState } from "../enterprise-login"

type RestoreLogin = {
  snapshot: () => LoginState
  onDidChange: Event<LoginState>
}

export function restoreEditorPanel(options: {
  panel: WebviewPanel
  saved: MainEditorPanelStateV1
  login: RestoreLogin
  openLogin: () => Promise<void>
  attach: (scope: string) => Promise<void>
}) {
  const { panel, saved, login } = options
  let active = true
  let checking = false
  const nonce = randomUUID()
  const fallback = Buffer.from(JSON.stringify({
    sessionSurfaceVersion: 1,
    key: saved.key,
    draftRevision: saved.draftRevision,
    enterpriseAccountScope: saved.enterpriseAccountScope,
  })).toString("base64")
  panel.title = "ChipMate · 恢复会话"
  panel.webview.options = { ...panel.webview.options, enableScripts: true }
  panel.webview.html = `<!doctype html><html lang="zh"><head><meta charset="utf-8">
    <meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <style nonce="${nonce}">body{padding:1rem;font-family:var(--vscode-font-family);color:var(--vscode-foreground)}button{background:var(--vscode-button-background);color:var(--vscode-button-foreground);border:1px solid var(--vscode-button-border,transparent);padding:.35rem .7rem;font:inherit}button:focus-visible{outline:1px solid var(--vscode-focusBorder);outline-offset:2px}</style>
    </head><body><p role="status">正在恢复登录状态。确认账号后会打开原草稿。</p>
    <button type="button">打开 LDAP 登录</button>
    <script nonce="${nonce}">
      const vscode = acquireVsCodeApi()
      const saved = JSON.parse(new TextDecoder().decode(Uint8Array.from(atob("${fallback}"), char => char.charCodeAt(0))))
      vscode.setState({ ...saved, ...vscode.getState() })
      document.querySelector("button").addEventListener("click", () => vscode.postMessage({ type: "restoreEditorLogin" }))
    </script></body></html>`

  const stop = () => {
    active = false
    changed.dispose()
    messages.dispose()
    disposed.dispose()
  }
  const inspect = async (state: LoginState) => {
    if (!active) return
    if (state.loggedOut) {
      panel.dispose()
      return
    }
    const scope = state.accountScope
    if (!scope || !state.authenticated || state.phase !== "ready") return
    if (saved.enterpriseAccountScope !== scope) {
      panel.dispose()
      return
    }
    if (checking) return
    checking = true
    try {
      stop()
      await options.attach(scope)
    } catch (error) {
      console.warn("[ChipMate New] 无法恢复主编辑区草稿", error)
    } finally {
      checking = false
      const current = login.snapshot()
      if (active && current.accountScope !== scope) void inspect(current)
    }
  }
  const changed = login.onDidChange((state) => { void inspect(state) })
  const messages = panel.webview.onDidReceiveMessage((message) => {
    if (active && message?.type === "restoreEditorLogin")
      void options.openLogin().catch((error) => console.warn("[ChipMate New] 无法打开 LDAP 登录", error))
  })
  const disposed = panel.onDidDispose(stop)
  void inspect(login.snapshot())
}

// 旧版标签状态只有 ID，部分旧窗口还把待发送草稿记成了会话。
function editorKey(id: string, kind: SessionSurfaceKey["kind"] = "session"): SessionSurfaceKey {
  if (id.startsWith("sidebar-pending:") || id.startsWith("main-pending:")) return { kind: "draft", id }
  return { kind, id }
}

export function resolveMainEditorPanelState(value: unknown): MainEditorPanelStateV1 {
  if (value && typeof value === "object") {
    const state = value as Partial<MainEditorPanelStateV1> & { sidebarActiveSessionTabID?: unknown }
    if (
      state.sessionSurfaceVersion === 1 &&
      typeof state.key?.id === "string" && state.key.id &&
      (state.key.kind === "session" || state.key.kind === "draft")
    ) {
      return {
        sessionSurfaceVersion: 1,
        key: editorKey(state.key.id, state.key.kind),
        directory: typeof state.directory === "string" ? state.directory : undefined,
        title: typeof state.title === "string" ? state.title : undefined,
        draftRevision: typeof state.draftRevision === "number" ? state.draftRevision : 0,
        enterpriseAccountScope: typeof state.enterpriseAccountScope === "string" ? state.enterpriseAccountScope : undefined,
      }
    }
    if (typeof state.sidebarActiveSessionTabID === "string" && state.sidebarActiveSessionTabID) {
      return {
        sessionSurfaceVersion: 1,
        key: editorKey(state.sidebarActiveSessionTabID),
        enterpriseAccountScope: typeof state.enterpriseAccountScope === "string" ? state.enterpriseAccountScope : undefined,
        draftRevision: 0,
      }
    }
  }
  return {
    sessionSurfaceVersion: 1,
    key: { kind: "draft", id: `main-pending:${randomUUID()}` },
    draftRevision: 0,
  }
}
