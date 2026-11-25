import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { Effect, Layer, Record, Result, Schema, Context } from "effect"
import { NonNegativeInt } from "@opencode-ai/core/schema"
import { FSUtil } from "@opencode-ai/core/fs-util"
import { Telemetry } from "@chipmate/chipmate-telemetry" // chipmate_change
import { readProviderAuth, updateProviderAuth } from "../chipmate/provider/auth-storage" // chipmate_change
import { providerAuthFile, withProviderConfigState } from "../chipmate/provider/config-transaction" // chipmate_change

export const OAUTH_DUMMY_KEY = "chipmate-oauth-dummy-key" // chipmate_change

export class Oauth extends Schema.Class<Oauth>("OAuth")({
  type: Schema.Literal("oauth"),
  refresh: Schema.String,
  access: Schema.String,
  expires: NonNegativeInt,
  accountId: Schema.optional(Schema.String),
  enterpriseUrl: Schema.optional(Schema.String),
}) {}

export class Api extends Schema.Class<Api>("ApiAuth")({
  type: Schema.Literal("api"),
  key: Schema.String,
  metadata: Schema.optional(Schema.Record(Schema.String, Schema.String)),
}) {}

export class WellKnown extends Schema.Class<WellKnown>("WellKnownAuth")({
  type: Schema.Literal("wellknown"),
  key: Schema.String,
  token: Schema.String,
}) {}

export const Info = Schema.Union([Oauth, Api, WellKnown]).annotate({ discriminator: "type", identifier: "Auth" })
export type Info = Schema.Schema.Type<typeof Info>

export class AuthError extends Schema.TaggedErrorClass<AuthError>()("AuthError", {
  message: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {}

export interface Interface {
  readonly get: (providerID: string) => Effect.Effect<Info | undefined, AuthError>
  readonly all: () => Effect.Effect<Record<string, Info>, AuthError>
  readonly set: (key: string, info: Info) => Effect.Effect<void, AuthError>
  readonly remove: (key: string) => Effect.Effect<void, AuthError>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/Auth") {}

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const decode = Schema.decodeUnknownOption(Info)

    // chipmate_change start - 配置与凭据替换期间只读取完成恢复后的内容
    const all = Effect.fn("Auth.all")(function* () {
      const data = yield* Effect.tryPromise({
        try: (signal) => withProviderConfigState(() => readProviderAuth(), signal),
        catch: () => new AuthError({ message: "Failed to read auth data" }),
      })
      return Record.filterMap(data, (value) => Result.fromOption(decode(value), () => undefined))
    })
    // chipmate_change end

    const get = Effect.fn("Auth.get")(function* (providerID: string) {
      return (yield* all())[providerID]
    })

    // chipmate_change start - prevent partial credential documents and serialize writers
    const update = (change: (data: Record<string, unknown>) => void) => Effect.tryPromise({
      try: (signal) => updateProviderAuth(providerAuthFile(), change, signal),
      // 解析错误可能含有原文件片段，不能透出到诊断或界面。
      catch: () => new AuthError({ message: "Failed to write auth data" }),
    })
    const set = Effect.fn("Auth.set")(function* (key: string, info: Info) {
      const norm = key.replace(/\/+$/, "")
      yield* update((data) => {
        if (norm !== key) delete data[key]
        delete data[norm + "/"]
        Object.defineProperty(data, norm, { value: info, enumerable: true, configurable: true, writable: true })
      })
    })

    const remove = Effect.fn("Auth.remove")(function* (key: string) {
      const norm = key.replace(/\/+$/, "")
      yield* update((data) => {
        delete data[key]
        delete data[norm]
      })
      // chipmate_change end

      // chipmate_change start - Track logout and reset telemetry identity for ChipMate
      if (key === "chipmate") {
        yield* Effect.promise(() => Telemetry.updateIdentity(null))
      }
      Telemetry.trackAuthLogout(key)
      // chipmate_change end
    })

    return Service.of({ get, all, set, remove })
  }),
)

export const node = LayerNode.make({ service: Service, layer: layer, deps: [FSUtil.node] })
export const defaultLayer = layer.pipe(Layer.provide(FSUtil.defaultLayer)) // chipmate_change - legacy ChipMate runtime compatibility

export * as Auth from "."
