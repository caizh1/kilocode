import type { AutoApproveController } from "../commands/toggle-auto-approve"

export type { AutoApproveController }

type Interceptor = (msg: Record<string, unknown>) => Promise<Record<string, unknown> | null>

export function createAutoApproveBridge(
  ctrl: AutoApproveController,
  post: (msg: unknown) => void,
  next?: Interceptor | null,
) {
  const send = (active = ctrl.active()) => post({ type: "autoApproveState", active })
  const sub = ctrl.onChange(send)
  return {
    dispose: () => sub.dispose(),
    async handle(msg: Record<string, unknown>) {
      if (msg.type === "toggleAutoApprove") {
        if (msg.enabled === undefined) await ctrl.toggle()
        else if (typeof msg.enabled === "boolean") await ctrl.toggle(msg.enabled)
        return null
      }
      if (msg.type === "requestAutoApproveState") return (send(), null)
      if (msg.type === "webviewReady") send()
      return next ? next(msg) : msg
    },
  }
}
