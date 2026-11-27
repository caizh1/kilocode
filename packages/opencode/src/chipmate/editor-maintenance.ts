import { Effect } from "effect"
import { HttpRouter, HttpServerRequest } from "effect/unstable/http"
import { ConflictError } from "../server/routes/instance/httpapi/errors"
import { GlobalBus, type GlobalEvent } from "../bus/global"
import { editorService } from "./editor-service"
import { hasEditorExecutions } from "./editor-ownership"
import { LABEL_HEADER } from "./server/provider-save-lifecycle"

const conflict = () => new ConflictError({ message: "共享后端仍有请求或会话正在执行，请结束后重试设置变更。" })

/** 检查与占位同步完成；拒绝维护时不得先写配置或撤销审批。 */
export class EditorMaintenance {
  private maintenance = false
  private requests = 0
  constructor(private readonly busy: () => boolean) {}

  acquire(exclusive: boolean) {
    if (this.maintenance || (exclusive && (this.requests > 0 || this.busy()))) throw conflict()
    if (exclusive) this.maintenance = true
    else this.requests++
    let released = false
    return () => {
      if (released) return
      released = true
      if (exclusive) this.maintenance = false
      else this.requests--
    }
  }
}

/** 所有会改写运行配置、凭据或销毁/重载实例的 HTTP 入口统一分类。 */
export function editorMaintenanceRoute(method: string, route: string) {
  // 必须传入 HttpRouter 已匹配的路由模板；不另行解析用户 URL，避免路由规范化差异绕过保护。
  const auth = route === "/auth/:providerID"
  const agent = route === "/agent-builder/:id"
  if (method === "PATCH") return ["/config", "/config/overlay", "/global/config"].includes(route)
  if (method === "PUT" || method === "DELETE") return auth || (method === "PUT" && agent)
  if (method !== "POST") return false
  return (
    [
      "/global/dispose",
      "/global/upgrade",
      "/instance/dispose",
      "/instance/reload",
      "/project/git/init",
      "/chipmate/organization",
      "/chipmate/anaconda-desktop/sync",
      "/chipmate/command/remove",
      "/chipmate/agent/remove",
    ].includes(route) || route === "/provider/:providerID/oauth/callback"
  )
}

const active = new Set<string>()
GlobalBus.on("event", (event: GlobalEvent) => {
  const payload = event.payload as {
    type?: string
    properties?: { sessionID?: string; status?: { type: string }; info?: { id?: string } }
  }
  const id = payload.properties?.sessionID ?? payload.properties?.info?.id
  if (!id) return
  if (payload.type === "session.status") {
    if (payload.properties?.status?.type === "idle") active.delete(id)
    else active.add(id)
  }
  if (payload.type === "session.deleted") active.delete(id)
})
const gate = new EditorMaintenance(() => active.size > 0 || hasEditorExecutions())
const lifetimes = new WeakMap<object, Array<() => void>>()

/** 外层覆盖响应后的销毁；鉴权成功后才由 editorRequest 获取占位。 */
export const editorRequestLifetime = <A, E, R>(work: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    if (!editorService()) return yield* work
    const request = yield* HttpServerRequest.HttpServerRequest
    return yield* Effect.acquireUseRelease(
      Effect.sync(() => {
        const releases: Array<() => void> = []
        lifetimes.set(request.source, releases)
        return releases
      }),
      () => work,
      (releases) =>
        Effect.sync(() => {
          lifetimes.delete(request.source)
          for (const release of releases) release()
        }),
    )
  })

export const editorRequest = <A, E, R>(work: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    if (!editorService()) return yield* work
    const request = yield* HttpServerRequest.HttpServerRequest
    const { route } = yield* HttpRouter.RouteContext
    // 长连接与健康检查不占用有限请求计数；会话执行另有独立占位。
    if (request.method === "GET" && ["/global/health", "/health", "/global/event", "/event"].includes(route.path))
      return yield* work
    // 只有全局配置处理器核验过的显示名更新能在会话执行期间写入。
    const label = request.method === "PATCH" && route.path === "/global/config" && request.headers[LABEL_HEADER] === "1"
    return yield* Effect.acquireUseRelease(
      Effect.try({
        try: () => gate.acquire(!label && editorMaintenanceRoute(request.method, route.path)),
        catch: () => conflict(),
      }),
      (release) => {
        lifetimes.get(request.source)?.push(release)
        return work
      },
      (release) =>
        Effect.sync(() => {
          // 没有外层生命周期的局部调用仍能正确释放。
          if (!lifetimes.has(request.source)) release()
        }),
    )
  })
