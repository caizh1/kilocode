import { canCancelInEditor } from "@/chipmate/editor-ownership" // chipmate_change
import { editorRequestLifetime } from "@/chipmate/editor-maintenance" // chipmate_change
import { requireEditorLogin } from "@/chipmate/ai-relay" // chipmate_change
import { EffectBridge } from "@/effect/bridge"
import type { InstanceContext } from "@/project/instance-context"
import { InstanceStore } from "@/project/instance-store"
import { Effect } from "effect"
import { HttpEffect, HttpMiddleware, HttpServerRequest, HttpServerResponse } from "effect/unstable/http" // chipmate_change

type MarkedInstance = {
  ctx: InstanceContext
  store: InstanceStore.Interface
  bridge: EffectBridge.Shape
}

// Disposal is requested by an endpoint handler, but must run from the outer
// server middleware after the response has been produced. The original Request
// object is the stable handoff key between those two phases.
const disposeAfterResponse = new WeakMap<object, MarkedInstance>()

const mark = (ctx: InstanceContext) =>
  Effect.gen(function* () {
    return { ctx, store: yield* InstanceStore.Service, bridge: yield* EffectBridge.make() }
  })

export const markInstanceForDisposal = (ctx: InstanceContext) =>
  Effect.gen(function* () {
    const marked = yield* mark(ctx)
    return yield* HttpEffect.appendPreResponseHandler((request, response) =>
      Effect.sync(() => {
        // The response is sent before disposeMiddleware performs the teardown.
        disposeAfterResponse.set(request.source, marked)
        return response
      }),
    )
  })

export const markInstanceForReload = (ctx: InstanceContext, next: InstanceStore.LoadInput) =>
  Effect.gen(function* () {
    const marked = yield* mark(ctx)
    return yield* HttpEffect.appendPreResponseHandler((_request, response) =>
      Effect.as(Effect.uninterruptible(marked.bridge.run(marked.store.reload(next))), response),
    )
  })

export const disposeMiddleware: HttpMiddleware.HttpMiddleware = (effect) =>
  Effect.gen(function* () {
    // chipmate_change start - 编辑器进程的业务入口统一验证宿主登录
    const incoming = yield* HttpServerRequest.HttpServerRequest
    const pathname = new URL(incoming.url, "http://localhost").pathname
    const cancel = incoming.method === "POST" ? /^\/session\/([^/]+)\/abort\/?$/.exec(pathname) : null // chipmate_change
    const ownCancel = cancel && canCancelInEditor(decodeURIComponent(cancel[1]!), incoming.headers["x-chipmate-client-id"]) // chipmate_change
    if (!ownCancel && process.env.CHIPMATE_PLATFORM === "vscode" && !["/global/health", "/health", "/global/event"].includes(pathname)) {
      const allowed = yield* Effect.tryPromise(() => requireEditorLogin()).pipe(Effect.match({ onSuccess: () => true, onFailure: () => false }))
      if (!allowed) return HttpServerResponse.empty({ status: 401 })
    }
    // chipmate_change end
    const response = yield* effect
    const request = yield* HttpServerRequest.HttpServerRequest
    const marked = disposeAfterResponse.get(request.source)
    if (!marked) return response
    disposeAfterResponse.delete(request.source)
    yield* Effect.uninterruptible(marked.bridge.run(marked.store.dispose(marked.ctx))).pipe(
      Effect.catchCause((cause) => Effect.logWarning("instance disposal failed", { cause })),
    )
    return response
  }).pipe(editorRequestLifetime) // chipmate_change
