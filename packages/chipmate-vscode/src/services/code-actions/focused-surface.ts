import * as vscode from "vscode"
import { requireEnterpriseLogin } from "../enterprise-login"
import type { ChipMateProvider } from "../../ChipMateProvider"
import type { AgentManagerProvider } from "../../agent-manager/AgentManagerProvider"

type Surface = ChipMateProvider | AgentManagerProvider
let focused: WeakRef<Surface> | undefined

export function focusChatSurface(surface: Surface) {
  focused = new WeakRef(surface)
}

export function focusedChatSurface() {
  return focused?.deref()
}

export function clearChatSurface(surface?: Surface) {
  if (!surface || focused?.deref() === surface) focused = undefined
}

/** 登录等待期间可能关闭面板或切换会话，执行前重新检查发起时的目标。 */
export function chatCommand(resolve: () => Surface) {
  return function register<Args extends unknown[]>(name: string, run: (...args: Args) => unknown) {
    return vscode.commands.registerCommand(name, async (...args: Args) => {
      const target = resolve()
      const key = chatKey(target)
      await requireEnterpriseLogin()
      if (resolve() !== target || chatKey(target) !== key) return
      return run(...args)
    })
  }
}

export function chatKey(target: Surface): string | undefined {
  return ("getPinnedSurfaceKey" in target ? target.getPinnedSurfaceKey()?.id : undefined) ?? target.getCurrentSessionId?.()
}
