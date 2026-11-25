import { editorEventVisible } from "@/chipmate/editor-ownership" // chipmate_change
import { Config } from "@/config/config"
import { GlobalBus, type GlobalEvent as GlobalBusEvent } from "@/bus/global"
import { EffectBridge } from "@/effect/bridge"
import { EventV2 } from "@opencode-ai/core/event"
import { Installation } from "@/installation"
import * as ProviderSave from "@/chipmate/server/provider-save-lifecycle" // chipmate_change
import { isLegacyProviderSave } from "@/chipmate/provider/legacy-staged-auth" // chipmate_change
import { disconnect } from "@/chipmate/server/sse" // chipmate_change
import { disposeAllInstancesAndEmitGlobalDisposed } from "@/server/global-lifecycle"
import { MemoryDebug } from "@/chipmate/memory-debug" // chipmate_change
import { ChipMateSession } from "@/chipmate/session" // chipmate_change
import { InstallationVersion } from "@opencode-ai/core/installation/version"
import { Effect, Queue, Schema } from "effect"
import * as Stream from "effect/Stream"
import { HttpServerRequest, HttpServerResponse } from "effect/unstable/http"
import { HttpApiBuilder } from "effect/unstable/httpapi"
import { HttpApiError } from "effect/unstable/httpapi" // chipmate_change
import * as Sse from "effect/unstable/encoding/Sse"
import { RootHttpApi } from "../api"
import { GlobalUpgradeInput } from "../groups/global"

function eventData(data: unknown): Sse.Event {
  return {
    _tag: "Event",
    event: "message",
    id: undefined,
    data: JSON.stringify(data),
  }
}

function parseBody(body: string) {
  try {
    return JSON.parse(body || "{}") as unknown
  } catch {
    return undefined
  }
} // chipmate_change

// chipmate_change start - indexing settings hot-reload without disposing all instances
function isIndexingOnlyConfig(input: unknown): boolean {
  if (!input || typeof input !== "object" || Array.isArray(input)) return false
  const keys = Object.keys(input as Record<string, unknown>)
  return keys.length === 1 && keys[0] === "indexing"
}
// chipmate_change end

// chipmate_change start
function eventResponse(request: HttpServerRequest.HttpServerRequest) {
  return Effect.gen(function* () {
    // chipmate_change end
    yield* Effect.logInfo("global event connected")
    const events = Stream.callback<GlobalBusEvent>((queue) => {
      const handler = (event: GlobalBusEvent) => editorEventVisible(event, request.headers["x-chipmate-client-id"]) && Queue.offerUnsafe(queue, event) // chipmate_change
      return Effect.acquireRelease(
        // chipmate_change start - 先订阅再同步重放，避免重连时丢失队列变更。
        Effect.sync(() => {
          GlobalBus.on("event", handler)
          for (const state of ChipMateSession.queueSnapshots()) {
            Queue.offerUnsafe(queue, {
              directory: state.directory,
              payload: {
                id: EventV2.ID.create(),
                type: "session.queue.changed",
                properties: state.properties,
              },
            })
          }
        }),
        // chipmate_change end
        () => Effect.sync(() => GlobalBus.off("event", handler)),
      )
    })
    const heartbeat = Stream.tick("10 seconds").pipe(
      Stream.drop(1),
      Stream.map(() => ({ payload: { id: EventV2.ID.create(), type: "server.heartbeat", properties: {} } })),
    )

    return HttpServerResponse.stream(
      Stream.make({ payload: { id: EventV2.ID.create(), type: "server.connected", properties: {} } }).pipe(
        Stream.concat(events.pipe(Stream.merge(heartbeat, { haltStrategy: "left" }))),
        Stream.map(eventData),
        Stream.pipeThroughChannel(Sse.encode()),
        Stream.encodeText,
        // chipmate_change start - prevent disconnected SSE clients from retaining full diff payloads
        // Explicit interruption closes the stream scope, unregisters its GlobalBus listener, and
        // releases the unbounded callback queue even when transport cancellation is not propagated.
        Stream.interruptWhen(disconnect(request)),
        // chipmate_change end
        Stream.ensuring(Effect.logInfo("global event disconnected")),
      ),
      {
        contentType: "text/event-stream",
        headers: {
          "Cache-Control": "no-cache, no-transform",
          "X-Accel-Buffering": "no",
          "X-Content-Type-Options": "nosniff",
        },
      },
    )
  })
}

export const globalHandlers = HttpApiBuilder.group(RootHttpApi, "global", (handlers) =>
  Effect.gen(function* () {
    const config = yield* Config.Service
    const installation = yield* Installation.Service
    const bridge = yield* EffectBridge.make()

    const health = Effect.fn("GlobalHttpApi.health")(function* () {
      return { healthy: true as const, version: InstallationVersion }
    })

    const event = Effect.fn("GlobalHttpApi.event")(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest // chipmate_change
      return yield* eventResponse(request) // chipmate_change
    })

    const configGet = Effect.fn("GlobalHttpApi.configGet")(function* () {
      return yield* config.getGlobal()
    })

    // chipmate_change start - hot provider saves keep existing sessions and requests
    const providerSave = Effect.fn("GlobalHttpApi.providerSave")(function* (ctx) {
      const { operation, providerID, config: patch, credential, enable } = ctx.payload
      if (!/^[a-zA-Z0-9._:-]{1,160}$/.test(operation) ||
        !/^[a-zA-Z0-9_-]{1,120}$/.test(providerID) ||
        ["__proto__", "constructor", "prototype"].includes(providerID) ||
        Object.keys(patch).some((key) => !["provider", "model"].includes(key)) ||
        Object.keys(patch.provider ?? {}).length !== 1 ||
        !Object.hasOwn(patch.provider ?? {}, providerID) || !patch.provider?.[providerID] ||
        (patch.model !== undefined && (typeof patch.model !== "string" || !patch.model.startsWith(`${providerID}/`))) ||
        (credential.mode === "set" && (!credential.key.trim() || credential.key.length > 16_384))) {
        return yield* new HttpApiError.BadRequest({})
      }
      const result = yield* config.updateGlobal(patch, { dispose: false, providerSave: {
        id: providerID, enable, credential,
      } })
      return result.info
    })
    // chipmate_change end
    // chipmate_change start - ChipMate configuration saves own disposal and memory diagnostics
    const configUpdate = Effect.fn("GlobalHttpApi.configUpdate")(function* (ctx) {
      // chipmate_change start - correlate provider/settings saves without persisting request metadata
      const request = yield* HttpServerRequest.HttpServerRequest
      const operation = MemoryDebug.operation(request.headers)
      const label = request.headers[ProviderSave.LABEL_HEADER] === "1"
      if (label && !ProviderSave.labelOnly(ctx.payload)) return yield* new HttpApiError.BadRequest({})
      const defer = !label && ProviderSave.deferred(request.headers)
      const keys = Object.keys(ctx.payload)
      const began = Date.now()
      yield* Effect.promise(() =>
        MemoryDebug.event({ name: "global.config.update.begin", operationId: operation, data: { keys } }),
      )
      // chipmate_change end
      // chipmate_change start - indexing settings are consumed by the indexing hot-reload path
      const indexing = isIndexingOnlyConfig(ctx.payload)
      const hot = label || indexing
      const providers = Object.keys(ctx.payload.provider ?? {})
      const legacy = providers.length === 1 && isLegacyProviderSave(operation, defer) && ctx.payload.provider?.[providers[0]]
        ? { id: providers[0], enable: true, credential: { mode: "preserve" as const }, legacyOperation: operation }
        : undefined
      // 兼容旧插件传回的全量禁用列表。锁内根据实际最新列表重新启用本次保存的供应商。
      const { disabled_providers: _disabled, ...legacyPatch } = ctx.payload
      const result = yield* config.updateGlobal(legacy ? legacyPatch : ctx.payload, {
        ...ProviderSave.options(hot, defer), indexing, providerSave: legacy,
      })
      // chipmate_change end
      // chipmate_change start
      if (result.changed && defer) {
        yield* Effect.promise(() =>
          MemoryDebug.event({
            name: "global.dispose.deferred",
            operationId: operation,
            data: { reason: "custom-provider-save" },
          }),
        )
      }
      if (result.changed && !hot && !defer) {
        yield* Effect.promise(() =>
          MemoryDebug.event({
            name: "global.dispose.begin",
            operationId: operation,
            data: { reason: "config-update" },
          }),
        )
        yield* bridge.run(
          disposeAllInstancesAndEmitGlobalDisposed({ swallowErrors: true }).pipe(Effect.catchCause(() => Effect.void)),
        )
        yield* Effect.promise(() =>
          MemoryDebug.event({
            name: "global.dispose.end",
            operationId: operation,
            data: { durationMs: Date.now() - began },
          }),
        )
      }
      // chipmate_change end
      // chipmate_change - result only records changed/hot flags, never config values
      yield* Effect.promise(() =>
        MemoryDebug.event({
          name: "global.config.update.end",
          operationId: operation,
          data: { changed: result.changed, hot, deferred: defer, durationMs: Date.now() - began },
        }),
      )
      return result.info
    })

    const dispose = Effect.fn("GlobalHttpApi.dispose")(function* () {
      // chipmate_change start - explicit post-auth/provider disposal
      const request = yield* HttpServerRequest.HttpServerRequest
      const operation = MemoryDebug.operation(request.headers)
      const began = Date.now()
      yield* Effect.promise(() =>
        MemoryDebug.event({ name: "global.dispose.begin", operationId: operation, data: { reason: "explicit" } }),
      )
      // chipmate_change end
      yield* disposeAllInstancesAndEmitGlobalDisposed()
      // chipmate_change
      yield* Effect.promise(() =>
        MemoryDebug.event({
          name: "global.dispose.end",
          operationId: operation,
          data: { durationMs: Date.now() - began },
        }),
      )
      return true
    })
    // chipmate_change end

    const upgrade = Effect.fn("GlobalHttpApi.upgrade")(function* (ctx: { payload: typeof GlobalUpgradeInput.Type }) {
      const method = yield* installation.method()
      if (method === "unknown") {
        return {
          status: 400,
          body: { success: false as const, error: "Unknown installation method" },
        }
      }
      const target = ctx.payload.target || (yield* installation.latest(method))
      const result = yield* installation.upgrade(method, target).pipe(
        Effect.as({ status: 200, body: { success: true as const, version: target } }),
        Effect.catch((err) =>
          Effect.succeed({
            status: 500,
            body: {
              success: false as const,
              error: err instanceof Error ? err.message : String(err),
            },
          }),
        ),
      )
      if (!result.body.success) return result
      GlobalBus.emit("event", {
        directory: "global",
        payload: {
          type: Installation.Event.Updated.type,
          properties: { version: target },
        },
      })
      return result
    })

    const upgradeRaw = Effect.fn("GlobalHttpApi.upgradeRaw")(function* (ctx: {
      request: HttpServerRequest.HttpServerRequest
    }) {
      const body = yield* Effect.orDie(ctx.request.text)
      const json = parseBody(body)
      if (json === undefined) {
        return HttpServerResponse.jsonUnsafe({ success: false, error: "Invalid request body" }, { status: 400 })
      }
      const payload = yield* Schema.decodeUnknownEffect(GlobalUpgradeInput)(json).pipe(
        Effect.map((payload) => ({ valid: true as const, payload })),
        Effect.catch(() => Effect.succeed({ valid: false as const })),
      )
      if (!payload.valid) {
        return HttpServerResponse.jsonUnsafe({ success: false, error: "Invalid request body" }, { status: 400 })
      }
      const result = yield* upgrade({ payload: payload.payload })
      return HttpServerResponse.jsonUnsafe(result.body, { status: result.status })
    })

    return handlers
      .handle("health", health)
      .handleRaw("event", event)
      .handle("configGet", configGet)
      .handle("configUpdate", configUpdate)
      .handle("providerSave", providerSave) // chipmate_change
      .handle("dispose", dispose)
      .handleRaw("upgrade", upgradeRaw)
  }),
)
