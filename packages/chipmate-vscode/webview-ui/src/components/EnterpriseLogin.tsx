import { createSignal, onCleanup, onMount, Show, type ParentComponent } from "solid-js"
import { AccountVSCodeProvider, useVSCode } from "../context/vscode"
import "./EnterpriseLogin.css"
import { Button } from "@chipmate/chipmate-ui/button"
import { ChipMateLogo } from "./shared/ChipMateLogo"
import { EnterpriseAccount, type EnterpriseState } from "./EnterpriseAccount"
import { DraftStoreContext, EnterpriseContext } from "../context/enterprise"
import { createDraftStore } from "../utils/draft-store"
import { settingsOpenOperation } from "../context/settings-timing"

export const EnterpriseLogin: ParentComponent = (props) => {
  const vscode = useVSCode()
  const icons = (window as { ICONS_BASE_URI?: string }).ICONS_BASE_URI || ""
  const [state, setState] = createSignal<EnterpriseState>({
    authenticated: false,
    phase: "checking",
  })
  const [busy, setBusy] = createSignal(false)
  const native = document.documentElement.dataset.chipmateNativeNavigation === "true"
  const [open, setOpen] = createSignal(false)
  const [request, setRequest] = createSignal<string>()
  const operationId = settingsOpenOperation()
  let recordedAuth = false
  const stores = new Map<string, ReturnType<typeof createDraftStore>>()
  const draftStore = (scope: string) => {
    const existing = stores.get(scope)
    if (existing) return existing
    const store = createDraftStore()
    stores.set(scope, store)
    return store
  }
  const account = () => (
    <EnterpriseAccount
      state={state}
      native={native}
      open={open()}
      onOpenChange={setOpen}
      syncing={() => request() !== undefined}
      onSync={() => {
        if (request()) return
        const id = crypto.randomUUID()
        setRequest(id)
        vscode.postMessage({ type: "enterpriseAuthSync", requestId: id })
      }}
      onLogout={() => vscode.postMessage({ type: "enterpriseAuthLogout" })}
    />
  )
  onMount(() => {
    const stop = vscode.onMessage((message) => {
      if (message.type === "enterpriseAccountRequest") {
        vscode.postMessage({ type: "enterpriseAuthStatus" })
        return
      }
      if (message.type === "enterpriseAccountOpen") {
        setOpen(true)
        return
      }
      if (message.type !== "enterpriseAuthState") return
      const next = message.state
      if (!recordedAuth && operationId && next.authenticated) {
        recordedAuth = true
        vscode.trace({ stage: "settings-auth-ready", operationId, elapsed: performance.now() })
      }
      const saved = vscode.getState<Record<string, unknown>>() ?? {}
      if (state().accountScope !== next.accountScope) vscode.setSessionSurfaceCredential(undefined)
      if (next.authenticated && next.accountScope && next.accountScope !== saved.enterpriseAccountScope) {
        // 老版本没有账号标记。首次验证后为已有的窗口状态补上归属。
        const previous = saved.enterpriseAccountScope
        if (previous) {
          setState({ authenticated: false, phase: "checking" })
          vscode.setSessionSurfaceCredential(undefined)
        }
        vscode.setState({ ...(previous ? {} : saved), enterpriseAccountScope: next.accountScope })
      }
      setState(next)
      setBusy(message.state.authenticating ?? false)
      if (!message.state.authenticated || message.requestId === request()) setRequest(undefined)
      if (!message.state.authenticated) setOpen(false)
    })
    vscode.postMessage({ type: "enterpriseAuthStatus" })
    onCleanup(stop)
  })
  const mounted = () => state().authenticated || (state().phase === "recovering" && !!state().accountScope)
  const deviceAuthorization = () => (
    <Show when={state().device}>
      {(device) => (
        <div class="enterprise-login__device">
          <p role="status">
            {device().browser === "failed"
              ? "未能打开浏览器。请复制授权链接，在运行 VS Code 的电脑上打开。"
              : "若浏览器没有打开，请复制授权链接，在运行 VS Code 的电脑上完成授权。"}
          </p>
          <p>
            设备码：<strong>{device().userCode}</strong>
          </p>
          <p class="enterprise-login__url">{device().url}</p>
          <div class="enterprise-login__device-actions">
            <Button size="small" onClick={() => vscode.postMessage({ type: "enterpriseAuthCopyLink" })}>
              复制授权链接
            </Button>
            <Button
              size="small"
              disabled={device().browser === "opening"}
              onClick={() => vscode.postMessage({ type: "enterpriseAuthOpenBrowser" })}
            >
              重新打开浏览器
            </Button>
            <Button size="small" onClick={() => vscode.postMessage({ type: "enterpriseAuthCancel" })}>
              取消登录
            </Button>
          </div>
        </div>
      )}
    </Show>
  )
  return (
    <div class="enterprise-shell">
      <Show
        when={mounted()}
        fallback={
          <Show when={state().device || (state().phase !== "checking" && (state().phase !== "recovering" || !busy()))}
            fallback={<p class="enterprise-login__hint" role="status">正在检查 LDAP 登录…</p>}>
          <div class="enterprise-login">
            <div class="enterprise-login__content">
              <div class="enterprise-login__brand" aria-hidden="true">
                <ChipMateLogo class="enterprise-login__brand-icon" welcome />
                <span>ChipMate</span>
              </div>

              <div class="enterprise-login__intro">
                <h1>欢迎回来</h1>
                <p>与 ChipMate 一起，开启高效创造</p>
              </div>

              <div class="enterprise-login__hero" aria-hidden="true">
                <img class="enterprise-login__crystal" src={`${icons}/chipmate-login-crystal.png`} alt="" />
              </div>

              <div class="enterprise-login__actions">
                <Show when={state().error}>
                  <p class="enterprise-login__error" role="alert">
                    {state().error}
                  </p>
                </Show>
                <Button
                  class="enterprise-login__primary"
                  variant="primary"
                  disabled={busy()}
                  onClick={() => {
                    setBusy(true)
                    vscode.postMessage({ type: "enterpriseAuthLogin" })
                  }}
                >
                  <span class="codicon codicon-sign-in" aria-hidden="true" />
                  {busy() ? (state().device ? "等待浏览器授权…" : "正在检查 LDAP 登录…") : "LDAP 登录"}
                </Button>
                <p class="enterprise-login__hint">将在浏览器中完成授权</p>
                {deviceAuthorization()}
                <div class="enterprise-login__secondary">
                  <Button
                    class="enterprise-login__secondary-button"
                    variant="ghost"
                    onClick={() => vscode.postMessage({ type: "enterpriseAuthConfigure" })}
                  >
                    <span class="codicon codicon-settings-gear" aria-hidden="true" />
                    配置服务地址
                  </Button>
                  <Button
                    class="enterprise-login__secondary-button"
                    variant="ghost"
                    onClick={() => vscode.postMessage({ type: "enterpriseAuthDiagnostics" })}
                  >
                    <span class="codicon codicon-export" aria-hidden="true" />
                    导出诊断
                  </Button>
                </div>
              </div>
            </div>
          </div>
          </Show>
        }
      >
        <>
          <div class="enterprise-account-toolbar" classList={{ "enterprise-account-toolbar--native": native }}>
            {account()}
          </div>
          <Show when={state().phase === "recovering"}>
            <div class="enterprise-login__hint" role="status">
              <span>{state().error ?? "正在恢复 LDAP 登录…"}</span>
              <Show when={state().reauthenticate}>
                <Button size="small" disabled={busy()} onClick={() => {
                  setBusy(true)
                  vscode.postMessage({ type: "enterpriseAuthLogin" })
                }}>
                  {busy() ? "正在检查 LDAP 登录…" : "重新登录"}
                </Button>
              </Show>
              {deviceAuthorization()}
            </div>
          </Show>
          <div class="enterprise-content">
            <Show when={mounted() ? state().accountScope ?? "local" : undefined} keyed>
              {(scope) => (
                <AccountVSCodeProvider scope={state().accountScope} current={() => mounted() && (state().accountScope ?? "local") === scope}>
                  <EnterpriseContext.Provider value={state}>
                    <DraftStoreContext.Provider value={draftStore(scope)}>{props.children}</DraftStoreContext.Provider>
                  </EnterpriseContext.Provider>
                </AccountVSCodeProvider>
              )}
            </Show>
          </div>
        </>
      </Show>
    </div>
  )
}
