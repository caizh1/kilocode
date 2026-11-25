import { describe, expect, it } from "bun:test"
import type { LoginState } from "../../src/services/enterprise-login"
import { resolveMainEditorPanelState, restoreEditorPanel } from "../../src/services/session-surface/restore-panel"

function signal<Value>() {
  const listeners = new Set<(value: Value) => void>()
  return {
    event: (listener: (value: Value) => void) => {
      listeners.add(listener)
      return { dispose: () => { listeners.delete(listener) } }
    },
    fire: (value: Value) => { for (const listener of listeners) listener(value) },
  }
}

function fixture(scope?: string) {
  const changes = signal<LoginState>()
  const disposal = signal<void>()
  const messages = signal<unknown>()
  let state: LoginState = { authenticated: false, phase: "checking" }
  let closed = 0
  let logins = 0
  const attached: string[] = []
  const panel = {
    title: "原会话标题",
    webview: { html: "", options: {}, onDidReceiveMessage: messages.event },
    onDidDispose: disposal.event,
    dispose() { closed++; disposal.fire() },
  }
  restoreEditorPanel({
    panel: panel as never,
    login: { snapshot: () => state, onDidChange: changes.event },
    saved: {
      sessionSurfaceVersion: 1,
      key: { kind: "draft", id: "main-pending:保留原草稿键" },
      title: "原会话标题",
      draftRevision: 3,
      enterpriseAccountScope: scope,
    },
    openLogin: async () => { logins++ },
    attach: async (account) => { attached.push(account) },
  })
  return {
    panel, attached, messages,
    closed: () => closed,
    logins: () => logins,
    change: (next: LoginState) => { state = next; changes.fire(next) },
  }
}

const ready = (accountScope: string): LoginState => ({ authenticated: true, phase: "ready", accountScope })

describe("恢复主编辑区面板", () => {
  it("旧标签只存待发送 ID 或误标为会话时，仍从草稿键恢复", () => {
    const id = "sidebar-pending:旧草稿"
    const enterpriseAccountScope = "账号甲"
    const expected = { key: { kind: "draft", id }, enterpriseAccountScope }
    expect(resolveMainEditorPanelState({ sidebarActiveSessionTabID: id, enterpriseAccountScope })).toMatchObject(expected)
    expect(resolveMainEditorPanelState({
      sessionSurfaceVersion: 1, key: { kind: "session", id }, enterpriseAccountScope,
    })).toMatchObject(expected)
    expect(resolveMainEditorPanelState({ sidebarActiveSessionTabID: "ses_existing" }).key)
      .toEqual({ kind: "session", id: "ses_existing" })
  })

  it("检查超时和等待登录期间保留标签，同一账号恢复时只挂接一次", () => {
    const view = fixture("账号甲")
    view.change({ authenticated: false, phase: "recovering", error: "等待 LDAP 超时" })
    view.change({ authenticated: false, phase: "required" })
    expect(view.closed()).toBe(0)
    expect(view.attached).toEqual([])
    expect(view.panel.title).toBe("ChipMate · 恢复会话")
    expect(view.panel.webview.html).not.toContain("原会话标题")
    view.messages.fire({ type: "restoreEditorLogin" })
    expect(view.logins()).toBe(1)
    view.change(ready("账号甲"))
    view.change(ready("账号甲"))
    expect(view.closed()).toBe(0)
    expect(view.attached).toEqual(["账号甲"])
  })

  it("确定切换账号、主动退出或关闭时，迟到的登录结果不会打开标签", () => {
    for (const close of [
      (view: ReturnType<typeof fixture>) => view.change(ready("账号乙")),
      (view: ReturnType<typeof fixture>) => view.change({ authenticated: false, phase: "required", loggedOut: true }),
      (view: ReturnType<typeof fixture>) => view.panel.dispose(),
    ]) {
      const view = fixture("账号甲")
      close(view)
      view.change(ready("账号甲"))
      expect(view.closed()).toBe(1)
      expect(view.attached).toEqual([])
    }
  })

  it("无账号标记的旧面板在登录后关闭，不把旧稿交给首个账号", () => {
    const view = fixture()
    view.change(ready("账号乙"))
    view.change(ready("账号甲"))
    expect(view.closed()).toBe(1)
    expect(view.attached).toEqual([])
  })
})
