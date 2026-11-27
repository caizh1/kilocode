import { Account } from "@/account/account"
import { Auth } from "@/auth"
import { GlobalBus } from "@/bus/global"
import { Config } from "@/config/config"
import * as InstanceState from "@/effect/instance-state"
import { ChipMateConfig } from "@/chipmate/config/config"
import { recoverProviderConfig } from "@/chipmate/provider/config-transaction"
import { ChipMateConfigOverlay } from "@/chipmate/config/overlay"
import { ChipMateConfigWriter } from "@/chipmate/config/writer"
import { ChipMateConfigSources } from "@/chipmate/config/sources"
import { ChipMateModelState } from "@/chipmate/config/model-state"
import { ConfigRules } from "@/chipmate/server/routes/config-rules"
import { ChipMateKeybinds } from "@/chipmate/tui/keybinds"
import { ChipMateTuiConfig } from "@/chipmate/tui/config"
import { disposeAllInstancesAndEmitGlobalDisposed } from "@/server/global-lifecycle"
import { Event } from "@/server/event"
import { InstanceHttpApi } from "@/server/routes/instance/httpapi/api"
import { markInstanceForDisposal } from "@/server/routes/instance/httpapi/lifecycle"
import { InvalidRequestError } from "@/server/routes/instance/httpapi/errors"
import { Effect, Option } from "effect"
import { EffectFlock } from "@opencode-ai/core/util/effect-flock"
import { HttpApiBuilder } from "effect/unstable/httpapi"
import {
  ConfigModelStatePatch,
  ConfigOverlayConflictError,
  ConfigOverlayPatch,
  ConfigOverlayQuery,
  ConfigRulesPatch,
  TuiConfigPatch,
  TuiConfigQuery,
} from "../groups/config-console"

function indexingOnly(patch: Config.Info): boolean {
  const keys = Object.keys(patch)
  return keys.length === 1 && keys[0] === "indexing"
}

function globalHot(patch: Config.Info): boolean {
  const keys = Object.keys(patch)
  return keys.length === 1 && (keys[0] === "console" || keys[0] === "indexing")
}

export const configConsoleHandlers = HttpApiBuilder.group(InstanceHttpApi, "config-console", (handlers) =>
  Effect.gen(function* () {
    const config = yield* Config.Service
    const auth = yield* Auth.Service
    const account = yield* Account.Service
    const flock = yield* EffectFlock.Service

    const overlay = Effect.fn("ConfigConsoleHttpApi.overlay")(function* (ctx: {
      query: typeof ConfigOverlayQuery.Type
    }) {
      const instance = yield* InstanceState.context
      const all = yield* auth.all().pipe(Effect.orElseSucceed(() => ({})))
      const active = yield* account.active().pipe(
        Effect.map(Option.getOrUndefined),
        Effect.orElseSucceed(() => undefined),
      )
      const [base, global, sources] = yield* Effect.all(
        [
          config.get(),
          config.getGlobal(),
          Effect.promise(() =>
            ChipMateConfigSources.list({
              directory: instance.directory,
              worktree: instance.worktree,
              auth: all,
              account: active,
            }),
          ),
        ],
        { concurrency: 3 },
      )
      return yield* Effect.promise(() =>
        ChipMateConfigOverlay.resolve({
          directory: instance.directory,
          worktree: instance.worktree,
          scope: ctx.query.scope ?? "project",
          effective: base,
          global,
          sources: sources.sources,
        }),
      )
    })

    const overlayUpdate = Effect.fn("ConfigConsoleHttpApi.overlayUpdate")(function* (ctx: {
      payload: typeof ConfigOverlayPatch.Type
    }) {
      const body = {
        ...ctx.payload,
        set: ctx.payload.set ? { ...ctx.payload.set } : undefined,
        unset: ctx.payload.unset?.map((item) => [...item]),
      }
      const expected = body.expected ? { ...body.expected } : undefined
      const instance = yield* InstanceState.context
      const result = yield* flock
        .withLock(
          Effect.promise(async () => {
            if (body.scope === "global") await recoverProviderConfig()
            return ChipMateConfigWriter.write({
              ...body,
              directory: instance.directory,
              worktree: instance.worktree,
              expected,
            })
          }),
          body.scope === "global" ? ChipMateConfig.globalWriteLock() : `config:project:${expected?.path ?? "target"}`,
        )
        .pipe(Effect.orDie)
      if (!result.ok) {
        if (result.code === "target-not-writable") {
          return yield* Effect.fail(
            new InvalidRequestError({ message: result.message, kind: result.code, field: result.target.path }),
          )
        }
        return yield* Effect.fail(
          new ConfigOverlayConflictError({ code: result.code, message: result.message, target: result.target }),
        )
      }
      const patch = ChipMateConfigOverlay.patch(body)
      const indexing = indexingOnly(patch)
      const hot = body.scope === "global" ? globalHot(patch) : indexing
      if (body.scope === "global") {
        if (result.changed) {
          yield* config.invalidate()
          yield* Effect.sync(() =>
            GlobalBus.emit("event", {
              directory: "global",
              payload: {
                type: Event.ConfigUpdated.type,
                properties: {
                  sandbox: result.sandboxChanged,
                  ...(Object.hasOwn(patch, "indexing") && hot ? { indexing: true as const } : {}),
                },
              },
            }),
          ).pipe(Effect.catchCause(() => Effect.void))
        }
      } else {
        if (result.changed) {
          yield* config.update({}, { sandbox: result.sandboxChanged, indexing: hot })
          if (!hot) yield* markInstanceForDisposal(instance)
        }
      }
      const all = yield* auth.all().pipe(Effect.orElseSucceed(() => ({})))
      const active = yield* account.active().pipe(
        Effect.map(Option.getOrUndefined),
        Effect.orElseSucceed(() => undefined),
      )
      const [base, global, sources] = yield* Effect.all(
        [
          config.get(),
          config.getGlobal(),
          Effect.promise(() =>
            ChipMateConfigSources.list({
              directory: instance.directory,
              worktree: instance.worktree,
              auth: all,
              account: active,
            }),
          ),
        ],
        { concurrency: 3 },
      )
      const output = yield* Effect.promise(() =>
        ChipMateConfigOverlay.resolve({
          directory: instance.directory,
          worktree: instance.worktree,
          scope: body.scope,
          effective: base,
          global,
          sources: sources.sources,
        }),
      )
      if (body.scope === "global" && result.changed && !hot) {
        yield* disposeAllInstancesAndEmitGlobalDisposed({ swallowErrors: true }).pipe(
          Effect.catchCause(() => Effect.void),
        )
      }
      return output
    })

    const sources = Effect.fn("ConfigConsoleHttpApi.sources")(function* () {
      const instance = yield* InstanceState.context
      const all = yield* auth.all().pipe(Effect.orElseSucceed(() => ({})))
      const active = yield* account.active().pipe(
        Effect.map(Option.getOrUndefined),
        Effect.orElseSucceed(() => undefined),
      )
      return yield* Effect.promise(() =>
        ChipMateConfigSources.list({
          directory: instance.directory,
          worktree: instance.worktree,
          auth: all,
          account: active,
        }),
      )
    })

    const effective = Effect.fn("ConfigConsoleHttpApi.effective")(function* () {
      return yield* config.get()
    })

    const rules = Effect.fn("ConfigConsoleHttpApi.rules")(function* () {
      const instance = yield* InstanceState.context
      return yield* Effect.promise(() =>
        ConfigRules.read({ directory: instance.directory, worktree: instance.worktree }),
      )
    })

    const rulesUpdate = Effect.fn("ConfigConsoleHttpApi.rulesUpdate")(function* (ctx: {
      payload: typeof ConfigRulesPatch.Type
    }) {
      const instance = yield* InstanceState.context
      return yield* Effect.promise(() =>
        ConfigRules.update({
          directory: instance.directory,
          worktree: instance.worktree,
          content: ctx.payload.content,
        }),
      )
    })

    const modelState = Effect.fn("ConfigConsoleHttpApi.modelState")(function* () {
      return yield* Effect.promise(() => ChipMateModelState.get())
    })

    const modelStateUpdate = Effect.fn("ConfigConsoleHttpApi.modelStateUpdate")(function* (ctx: {
      payload: typeof ConfigModelStatePatch.Type
    }) {
      return yield* Effect.promise(() =>
        ChipMateModelState.update({ favorite: ctx.payload.favorite?.map((item) => ({ ...item })) }),
      )
    })

    const tuiConfigGet = Effect.fn("ConfigConsoleHttpApi.tuiConfigGet")(function* () {
      const instance = yield* InstanceState.context
      return yield* Effect.promise(() => ChipMateTuiConfig.get({ directory: instance.directory }))
    })

    const tuiKeybindList = Effect.fn("ConfigConsoleHttpApi.tuiKeybindList")(function* () {
      return { keybinds: ChipMateKeybinds.list() }
    })

    const tuiConfigUpdate = Effect.fn("ConfigConsoleHttpApi.tuiConfigUpdate")(function* (ctx: {
      query: typeof TuiConfigQuery.Type
      payload: typeof TuiConfigPatch.Type
    }) {
      const instance = yield* InstanceState.context
      const patch = {
        ...ctx.payload,
        keybinds: ctx.payload.keybinds ? { ...ctx.payload.keybinds } : undefined,
        plugin: ctx.payload.plugin?.map((item) => {
          if (!Array.isArray(item)) return item
          return [item[0], { ...item[1] }] as [string, { readonly [x: string]: unknown }]
        }),
        plugin_enabled: ctx.payload.plugin_enabled ? { ...ctx.payload.plugin_enabled } : undefined,
      }
      return yield* Effect.promise(() =>
        ChipMateTuiConfig.update({
          directory: instance.directory,
          worktree: instance.worktree,
          scope: ctx.query.scope ?? "project",
          patch,
        }),
      )
    })

    return handlers
      .handle("overlay", overlay)
      .handle("overlayUpdate", overlayUpdate)
      .handle("sources", sources)
      .handle("effective", effective)
      .handle("rules", rules)
      .handle("rulesUpdate", rulesUpdate)
      .handle("modelState", modelState)
      .handle("modelStateUpdate", modelStateUpdate)
      .handle("tuiConfigGet", tuiConfigGet)
      .handle("tuiKeybindList", tuiKeybindList)
      .handle("tuiConfigUpdate", tuiConfigUpdate)
  }),
)
