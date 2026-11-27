import * as vscode from "vscode"
import type { LoginState } from "../services/enterprise-login"
import { EXTENSION_DISPLAY_NAME } from "../constants"

export const ENTERPRISE_ACCOUNT_COMMAND = "chipmate.v2.sidebarTitle.enterpriseAccount"

export function registerEnterpriseAccountCommand(open: () => void) {
  return vscode.commands.registerCommand(ENTERPRISE_ACCOUNT_COMMAND, open)
}

function statisticsBadge(state: LoginState): vscode.ViewBadge {
  const statistics = state.authenticated ? state.statistics : undefined
  const count = statistics?.pending || statistics?.lost || 0
  if (!count) return { value: 0, tooltip: "" }
  return {
    value: count,
    tooltip: `待上报 ${statistics?.pending ?? 0}，记录缺失 ${statistics?.lost ?? 0}${statistics?.error ? `，${statistics.error}` : ""}`,
  }
}

export function bindEnterpriseAccountTitle(
  view: Pick<vscode.WebviewView, "title" | "description" | "badge" | "onDidDispose" | "show">,
  login: { snapshot: () => LoginState; onDidChange: vscode.Event<LoginState> } | undefined,
  post: (message: { type: "enterpriseAccountOpen" | "enterpriseAccountRequest" }) => void,
) {
  let disposed = false
  let pending = false
  const label = EXTENSION_DISPLAY_NAME
  const update = (state: LoginState) => {
    if (disposed) return
    // 单视图容器隐藏 description，并自动在 title 前添加产品名，避免重复品牌。
    const name = state.name?.trim() || (state.authenticated ? "企业账户" : label)
    view.title = name
    view.description = undefined
    // 旧版 VS Code 对 undefined 会保留旧角标，显式零值会替换旧角标且不显示数字。
    view.badge = statisticsBadge(state)
  }
  const flush = () => {
    if (disposed || !pending) return
    pending = false
    post({ type: "enterpriseAccountOpen" })
  }
  update(login?.snapshot() ?? { authenticated: false })
  const subscription = login?.onDidChange(update)
  const dispose = () => {
    if (disposed) return
    disposed = true
    pending = false
    subscription?.dispose()
    listener.dispose()
  }
  const listener = view.onDidDispose(dispose)
  return {
    open() {
      if (disposed) return
      view.show(true)
      pending = true
      // 可见性变化可能重建 Webview，先由当前页面回应状态请求再打开菜单。
      post({ type: "enterpriseAccountRequest" })
    },
    ready() {
      flush()
    },
    dispose,
  }
}
