import { inMaintenanceDirectory } from "@/chipmate/pr-autopilot/workspace-path" // chipmate_change
import { orderPermissions } from "@/chipmate/config/permission-order" // chipmate_change - preserve explicit permission priority
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { AppNodeBuilder } from "@opencode-ai/core/effect/app-node-builder"
import { httpClient } from "@opencode-ai/core/effect/app-node-platform"
import { serviceUse } from "@opencode-ai/core/effect/service-use"
import path from "path"
import { replacePackagedConfigModels } from "@/chipmate/provider/model-replacements" // chipmate_change
import { pathToFileURL } from "url"
import os from "os"
import { mergeDeep } from "remeda"
import { Global } from "@opencode-ai/core/global"
import fsNode from "fs/promises"
import { Flag } from "@opencode-ai/core/flag/flag"
import { Auth } from "../auth"
import { Env } from "../env"
import { applyEdits, findNodeAtLocation, modify, parseTree } from "jsonc-parser" // chipmate_change - parseTree/findNodeAtLocation used in patchJsonc
import { InstallationLocal, InstallationVersion } from "@opencode-ai/core/installation/version"
import { existsSync } from "fs"
// chipmate_change start
import { GlobalBus } from "@/bus/global"
import { Event } from "../server/event"
// chipmate_change end
import { Account } from "@/account/account"
import { isRecord } from "@/util/record"
import type { ConsoleState } from "@opencode-ai/core/v1/config/console-state"
import { FSUtil } from "@opencode-ai/core/fs-util"
import { InstanceState } from "@/effect/instance-state"
import { Context, Duration, Effect, Exit, Fiber, Layer, Option, Schema, Semaphore } from "effect"
import { HttpClient, HttpClientRequest } from "effect/unstable/http"
import { containsPath, type InstanceContext } from "../project/instance-context"
import { ConfigV1 } from "@opencode-ai/core/v1/config/config"
import { RemoteAuthError } from "@opencode-ai/core/v1/config/error"
import { ConfigPermissionV1 } from "@opencode-ai/core/v1/config/permission"
import { ConfigPluginV1 } from "@opencode-ai/core/v1/config/plugin"
import { ConfigAgent } from "./agent"
import { ConfigCommand } from "./command"
import { ConfigManaged } from "./managed"
import { ConfigParse } from "./parse"
import { ConfigPaths } from "./paths"
import { ConfigPlugin } from "./plugin"
import { ConfigVariable } from "./variable"
import { Npm } from "@opencode-ai/core/npm"
import z from "zod" // chipmate_change - ChipMate config compatibility schemas
// chipmate_change start
import { ZodOverride } from "@opencode-ai/core/effect-zod"
import { ChipMateConfig } from "../chipmate/config/config"
import { sanitizeProjectMcpHeaders } from "../chipmate/config/mcp-headers"
import { primaryPaths } from "../chipmate/primary-worktree"
import { ProductProfile } from "../chipmate/product-profile"
import { Git } from "@/git"
import { ChipMateDefaultPlugins } from "@/chipmate/config/default-plugins"
import { ChipMateGlobalConfigStamp } from "@/chipmate/config/global-stamp"
import { SandboxConfig } from "@/chipmate/sandbox/config"
import { ExternalMarkdown } from "@/chipmate/config/external-markdown"
import type { ChipMateMarkdown } from "@/chipmate/config/markdown"
import {
  IndexingConfig as ChipMateIndexingConfig,
  IndexingSchema as ChipMateIndexingSchema,
} from "@chipmate/chipmate-indexing/config"
import { unique } from "remeda"
import { LegacyProductStateMigration } from "@/chipmate/migration/legacy-product-state"
import { providerOrigin, providerPatchForOrigin, readProviderAuth } from "@/chipmate/provider/auth-storage"
import { commitProviderConfig, providerAuthFile, providerConfigRevision, providerLockError, providerLockOptions, providerStateLock, recoverProviderConfig } from "@/chipmate/provider/config-transaction"
import type { ProviderSave } from "@/chipmate/server/provider-save-lifecycle"
import { customProviderAuthMetadata, customProviderCredentialGuard } from "@opencode-ai/core/chipmate/provider-auth"
import { Flock } from "@opencode-ai/core/util/flock"
import { clearLegacyProviderAuth, stagedLegacyProviderAuth } from "@/chipmate/provider/legacy-staged-auth"
// chipmate_change end
import { withTransientReadRetry } from "@/util/effect-http-client"
import * as Log from "@opencode-ai/core/util/log" // chipmate_change

const log = Log.create({ service: "config" }) // chipmate_change

// Custom merge function that concatenates array fields instead of replacing them
// Keep remeda's deep conditional merge type out of hot config-loading paths; TS profiling showed it dominates here.
function mergeConfig(target: Info, source: Info): Info {
  return mergeDeep(target, source) as Info
}

function mergeConfigConcatArrays(target: Info, source: Info, trusted = true): Info {
  // chipmate_change
  const merged = trusted ? mergeConfig(target, source) : ChipMateConfig.mergeProject(target, source)
  if (target.instructions && source.instructions) {
    merged.instructions = Array.from(new Set([...target.instructions, ...source.instructions]))
  }
  return merged
}

function normalizeLoadedConfig(data: unknown, source: string) {
  if (!isRecord(data)) return data
  const copy = ChipMateConfig.retireIndexingFlag({ ...data }, source) // chipmate_change
  const hadLegacy = "theme" in copy || "keybinds" in copy || "tui" in copy
  if (!hadLegacy) return copy
  delete copy.theme
  delete copy.keybinds
  delete copy.tui
  log.warn("tui keys in the main config are deprecated; move them to tui.json", { path: source }) // chipmate_change
  return copy
}

// chipmate_change start
export const Warning = z.object({
  path: z.string(),
  message: z.string(),
  detail: z.string().optional(),
})
export type Warning = z.infer<typeof Warning>

const { caught: caughtWarning } = ChipMateConfig
// chipmate_change end

async function substituteWellKnownRemoteConfig(input: {
  value: unknown
  dir: string
  source: string
  env: Record<string, string>
}) {
  if (!isRecord(input.value) || typeof input.value.url !== "string") return undefined

  const url = await ConfigVariable.substitute({
    text: input.value.url,
    type: "virtual",
    dir: input.dir,
    source: input.source,
    env: input.env,
    trusted: true, // chipmate_change - well-known org config is a trusted source
  })
  const headers = isRecord(input.value.headers)
    ? Object.fromEntries(
        await Promise.all(
          Object.entries(input.value.headers)
            .filter((entry): entry is [string, string] => typeof entry[1] === "string")
            .map(async ([key, value]) => [
              key,
              await ConfigVariable.substitute({
                text: value,
                type: "virtual",
                dir: input.dir,
                source: input.source,
                env: input.env,
                trusted: true, // chipmate_change - well-known org config is a trusted source
              }),
            ]),
        ),
      )
    : undefined

  return { url, headers }
}

async function resolveLoadedPlugins<T extends { plugin?: ConfigPluginV1.Spec[] }>(config: T, filepath: string) {
  if (!config.plugin) return config
  for (let i = 0; i < config.plugin.length; i++) {
    // Normalize path-like plugin specs while we still know which config file declared them.
    // This prevents `./plugin.ts` from being reinterpreted relative to some later merge location.
    config.plugin[i] = await ConfigPlugin.resolvePluginSpec(config.plugin[i], filepath)
  }
  return config
}

export type Info = ConfigV1.Info & {
  // chipmate_change - keep exported so existing Config.Info call sites don't need repo-wide migration to ConfigV1.Info
  // plugin_origins is derived state, not a persisted config field. It keeps each winning plugin spec together
  // with the file and scope it came from so later runtime code can make location-sensitive decisions.
  plugin_origins?: ConfigPlugin.Origin[]
  // chipmate_change start - derived provenance for markdown paths selected by config
  instruction_origins?: Record<string, ChipMateMarkdown.Source>
  skill_path_origins?: Record<string, ChipMateMarkdown.Source>
  // derived provenance for permission patterns: which config scope (global XDG vs local project)
  // last set each permission + pattern. Keyed per pattern (not just per key) because global and
  // project config can contribute different patterns under the same key. Lets the runtime explain
  // why a tool call was auto-approved.
  permission_origins?: Record<string, Record<string, "global" | "local">>
  // chipmate_change end
}

// chipmate_change - value re-export for the call sites that pass Config.Info as a schema
export const Info = ConfigV1.Info

type State = {
  config: Info
  directories: string[]
  deps: Fiber.Fiber<void>[]
  warnings: Warning[] // chipmate_change
  consoleState: ConsoleState
  providerRevision?: string // chipmate_change
}

export interface Interface {
  readonly get: () => Effect.Effect<Info>
  readonly getGlobal: () => Effect.Effect<Info>
  readonly getConsoleState: () => Effect.Effect<ConsoleState>
  // chipmate_change start
  readonly update: (config: Info, options?: { sandbox?: boolean; indexing?: boolean }) => Effect.Effect<void>
  readonly updateGlobal: (
    config: Info,
    options?: { dispose?: boolean; deferred?: boolean; indexing?: boolean; providerSave?: ProviderSave },
  ) => Effect.Effect<{ info: Info; changed: boolean }>
  // chipmate_change end
  readonly invalidate: () => Effect.Effect<void>
  readonly directories: () => Effect.Effect<string[]>
  readonly waitForDependencies: () => Effect.Effect<void>
  readonly warnings: () => Effect.Effect<Warning[]> // chipmate_change
}

export class Service extends Context.Service<Service, Interface>()("@opencode/Config") {}

export const use = serviceUse(Service)

function globalConfigFile() {
  // chipmate_change start
  const candidates = ["chipmate.jsonc", "chipmate.json", "opencode.jsonc", "opencode.json", "config.json"].map((file) =>
    // chipmate_change end
    path.join(Global.Path.config, file),
  )
  for (const file of candidates) {
    if (existsSync(file)) return file
  }
  return candidates[0]
}

function patchJsonc(input: string, patch: unknown, path: string[] = []): string {
  if (!isRecord(patch)) {
    // chipmate_change start - jsonc-parser throws when deleting a path whose
    // parent does not exist in the document; absent keys are already "unset"
    if (patch === null) {
      const tree = parseTree(input)
      if (!tree || !findNodeAtLocation(tree, path)) return input
    }
    // chipmate_change end
    const edits = modify(input, path, patch === null ? undefined : patch, {
      // chipmate_change
      formattingOptions: {
        insertSpaces: true,
        tabSize: 2,
      },
    })
    return applyEdits(input, edits)
  }

  // chipmate_change start — when the existing JSONC node at this path is a
  // scalar (e.g. permission.bash is "ask" as a string), jsonc-parser cannot
  // add child keys to it. Detect this case and replace the whole node with
  // the patch object in a single modify() call instead of recursing.
  // For permission keys, promote the scalar to { "*": scalarValue } so the
  // wildcard default is preserved. For other keys, replace directly.
  if (path.length > 0) {
    const tree = parseTree(input)
    const node = tree && findNodeAtLocation(tree, path)
    if (node && node.type !== "object") {
      const isPermissionKey = path[0] === "permission" && path.length === 2
      const replacement = isPermissionKey ? { "*": node.value, ...patch } : patch
      const edits = modify(input, path, replacement, {
        formattingOptions: { insertSpaces: true, tabSize: 2 },
      })
      return applyEdits(input, edits)
    }
  }
  // chipmate_change end

  // chipmate_change start - explicit tool edits must take precedence over older wildcard rules
  const updated = Object.entries(patch).reduce(
    (result, [key, value]) => patchJsonc(result, value, [...path, key]),
    input,
  )
  return path.length === 0 ? orderPermissions(updated, patch) : updated
  // chipmate_change end
}

function writable(info: Info) {
  // chipmate_change start - derived provenance is runtime-only and must never be persisted
  const {
    plugin_origins: _plugin_origins,
    instruction_origins: _instruction_origins,
    skill_path_origins: _skill_path_origins,
    permission_origins: _permission_origins,
    ...next
  } = info
  // chipmate_change end
  return next
}

function writableGlobal(info: Info) {
  const next = writable(info)
  // When a user changes config from a value back to default in the Desktop app, we don't want to leave a blank `"shell": "",` key
  if ("shell" in next && next.shell === "") return { ...next, shell: undefined }
  return next
}

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const fs = yield* FSUtil.Service
    const authSvc = yield* Auth.Service
    const accountSvc = yield* Account.Service
    const env = yield* Env.Service
    const npmSvc = yield* Npm.Service
    const http = yield* HttpClient.HttpClient
    const git = yield* Git.Service // chipmate_change

    const readConfigFile = (filepath: string) => fs.readFileStringSafe(filepath).pipe(Effect.orDie)
    // chipmate_change start - recover a provider commit before every global writer
    const recoverProvider = Effect.promise(() => recoverProviderConfig())
    // 同一共享 CLI 内先排队，避免同一次保存后的各窗口一起重试磁盘锁。
    const writers = Semaphore.makeUnsafe(1)
    const withGlobalWrite = <A, E, R>(body: Effect.Effect<A, E, R>) =>
      writers.withPermits(1)(Effect.scoped(Effect.gen(function* () {
        yield* Flock.effect(providerStateLock(), providerLockOptions).pipe(
          Effect.catchDefect((error) => Effect.die(providerLockError(error))),
        )
        yield* recoverProvider
        return yield* body
      })))
    const globalPaths = () => ChipMateConfig.GLOBAL_CONFIG_FILES.map((name) => path.join(Global.Path.config, name))
    // chipmate_change end

    const fetchRemoteJson = Effect.fnUntraced(function* <S extends Schema.Top>(
      url: string,
      headers: Record<string, string> | undefined,
      schema: S,
      loginOrigin: string,
    ) {
      const response = yield* HttpClient.filterStatusOk(withTransientReadRetry(http))
        .execute(
          HttpClientRequest.get(url).pipe(HttpClientRequest.acceptJson, HttpClientRequest.setHeaders(headers ?? {})),
        )
        .pipe(
          Effect.catch((error) => Effect.die(new Error(`failed to fetch remote config from ${url}: ${String(error)}`))),
        )
      const body = yield* response.text.pipe(
        Effect.catch((error) => Effect.die(new Error(`failed to read remote config from ${url}: ${String(error)}`))),
      )
      // An auth proxy can answer with an HTML login page at HTTP 200 (passes filterStatusOk); treat it as a re-auth error, not a decode failure.
      const contentType = (response.headers["content-type"] ?? "").toLowerCase()
      if (contentType.includes("html") || /^\s*<!doctype|^\s*<html/i.test(body)) {
        return yield* Effect.die(new RemoteAuthError({ url: loginOrigin, remote: url }))
      }
      return yield* Schema.decodeEffect(Schema.fromJsonString(schema))(body).pipe(
        Effect.catch((error) => Effect.die(new Error(`failed to decode remote config from ${url}: ${String(error)}`))),
      )
    })

    const loadConfig = Effect.fnUntraced(function* (
      text: string,
      options: { path: string; original?: string } | { dir: string; source: string }, // chipmate_change
      env?: Record<string, string>,
      // chipmate_change start - trusted allows {env:}; fileScope confines untrusted {file:} reads to a root
      trusted?: boolean,
      fileScope?: ConfigVariable.FileScope,
      // chipmate_change end
    ) {
      const source = "path" in options ? options.path : options.source
      const expanded = yield* Effect.promise(() =>
        ConfigVariable.substitute(
          "path" in options
            ? { text, type: "path", path: options.path, env, trusted, fileScope } // chipmate_change
            : { text, type: "virtual", ...options, env, trusted, fileScope }, // chipmate_change
        ),
      )
      const parsed = ConfigParse.jsonc(expanded, source)
      const data = ConfigParse.schema(ConfigV1.Info, normalizeLoadedConfig(parsed, source), source)
      if (!("path" in options)) return data

      yield* Effect.promise(() => resolveLoadedPlugins(data, options.path))
      if (!data.$schema) {
        // chipmate_change start
        data.$schema = "https://app.chipmate.ai/config.json"
        const original = options.original ?? text
        const edits = modify(original, ["$schema"], "https://app.chipmate.ai/config.json", {
          formattingOptions: { insertSpaces: true, tabSize: 2 },
          getInsertionIndex: () => 0,
        })
        const updated = applyEdits(original, edits)
        const file = options.path
        if (updated !== original && !inMaintenanceDirectory(file)) {
          const insert = Effect.gen(function* () {
            if ((yield* readConfigFile(file)) !== original) return
            yield* ChipMateConfig.writeFile(file, updated)
          })
          const write = path.dirname(path.resolve(file)) === path.resolve(Global.Path.config)
            ? withGlobalWrite(insert)
            : insert
          yield* write.pipe(Effect.catchCause((cause) => Effect.sync(() => log.warn("配置 schema 本次未写入", { cause }))))
        }
        // chipmate_change end
      }
      return data
    })

    const loadFile = Effect.fnUntraced(function* (
      filepath: string,
      env?: Record<string, string>,
      trusted?: boolean, // chipmate_change
      fileScope?: ConfigVariable.FileScope, // chipmate_change
      configWarnings?: Warning[], // chipmate_change - collect MCP header expansion warnings
      snapshot?: ReadonlyMap<string, string | undefined>, // chipmate_change
    ) {
      yield* Effect.logInfo("loading", { path: filepath })
      const text = snapshot ? snapshot.get(filepath) : yield* readConfigFile(filepath) // chipmate_change
      if (!text) return {} as Info
      // chipmate_change start - remove variable-bearing project MCP headers before generic substitution can read them
      const sanitized =
        trusted === false ? sanitizeProjectMcpHeaders(ConfigParse.jsonc(text, filepath), filepath) : undefined
      const content = sanitized ? (JSON.stringify(sanitized.config) ?? text) : text
      if (sanitized && configWarnings) configWarnings.push(...sanitized.warnings)
      const data = yield* loadConfig(
        content,
        { path: filepath, original: text },
        trusted === false ? undefined : env,
        trusted,
        fileScope,
      )
      // chipmate_change end
      return data
    })

    let globalStamp = "" // chipmate_change

    const loadGlobal = Effect.fnUntraced(function* (env?: Record<string, string>) {
      // chipmate_change start
      const snapshot = yield* withGlobalWrite(
        Effect.gen(function* () {
          yield* Effect.gen(function* () {
            yield* Effect.promise(() => ChipMateConfig.migrateBashPermission())
            if (Flag.CHIPMATE_CONFIG || Flag.CHIPMATE_CONFIG_DIR || Flag.CHIPMATE_CONFIG_CONTENT) return
            const file = globalConfigFile()
            if (!existsSync(file)) {
              yield* ChipMateConfig.writeFile(file, JSON.stringify({ $schema: "https://app.chipmate.ai/config.json" }, null, 2))
            }
          }).pipe(Effect.catchCause((cause) => Effect.sync(() => log.warn("全局配置初始化本次未写入", { cause }))))
          globalStamp = yield* ChipMateGlobalConfigStamp.read(fs, Global.Path.config)
          const files = yield* Effect.forEach(globalPaths(), (file) => Effect.map(readConfigFile(file), (text) => [file, text] as const))
          return new Map(files)
        }),
      )
      let result: Info = {}
      for (const file of snapshot.keys()) {
        result = mergeConfig(result, yield* loadFile(file, env, true, undefined, undefined, snapshot))
      }
      // chipmate_change end

      const legacy = path.join(Global.Path.config, "config")
      if (existsSync(legacy)) {
        yield* Effect.promise(() =>
          import(pathToFileURL(legacy).href, { with: { type: "toml" } })
            .then(async (mod) => {
              const { provider, model, ...rest } = mod.default
              if (provider && model) result.model = `${provider}/${model}`
              result["$schema"] = "https://app.chipmate.ai/config.json" // chipmate_change
              result = mergeConfig(result, rest)
              await fsNode.writeFile(path.join(Global.Path.config, "config.json"), JSON.stringify(result, null, 2))
              await fsNode.unlink(legacy)
            })
            .catch(() => {}),
        )
      }

      return result
    })

    const [cachedGlobal, invalidateGlobal] = yield* Effect.cachedInvalidateWithTTL(
      loadGlobal().pipe(
        Effect.tapError((error) =>
          Effect.logError("failed to load global config, using defaults", { error: String(error) }),
        ),
        Effect.orElseSucceed((): Info => ({})),
      ),
      Duration.infinity,
    )

    // chipmate_change start - detect global config edits made by other ChipMate processes
    const refreshGlobal = Effect.fnUntraced(function* () {
      yield* Effect.promise(providerConfigRevision)
      const stamp = yield* ChipMateGlobalConfigStamp.read(fs, Global.Path.config)
      if (!globalStamp || stamp === globalStamp) return false
      // Keep globalStamp tied to config that loadGlobal completed. Advancing it
      // before invalidation reloads can hide a stale cached value from the next check.
      yield* invalidateGlobal
      return true
    })
    // chipmate_change end

    const getGlobal = Effect.fn("Config.getGlobal")(function* () {
      yield* refreshGlobal() // chipmate_change
      return replacePackagedConfigModels(yield* cachedGlobal) // chipmate_change
    })

    const ensureGitignore = Effect.fn("Config.ensureGitignore")(function* (dir: string) {
      const gitignore = path.join(dir, ".gitignore")
      const hasIgnore = yield* fs.existsSafe(gitignore)
      if (!hasIgnore) {
        yield* fs
          .writeFileString(
            gitignore,
            // chipmate_change start - added pnpm-lock.yaml, yarn.lock, agent-manager.json (not in upstream)
            [
              "node_modules",
              "package.json",
              "package-lock.json",
              "pnpm-lock.yaml",
              "bun.lock",
              "yarn.lock",
              ".gitignore",
              "agent-manager.json",
            ].join("\n"),
            // chipmate_change end
          )
          .pipe(
            Effect.catchIf(
              (e) => e.reason._tag === "PermissionDenied" || e.reason._tag === "NotFound", // chipmate_change - also ignore NotFound (broken symlink/junction on Windows)
              () => Effect.void,
            ),
          )
      }
    })

    const loadInstanceState = Effect.fn("Config.loadInstanceState")(
      function* (ctx: InstanceContext) {
        // chipmate_change start - warning accumulator and legacy ChipMate config
        const warnings: Warning[] = []
        const maintenance = inMaintenanceDirectory(ctx.directory)
        if (!maintenance) yield* Effect.promise(() => LegacyProductStateMigration.project(ctx.directory, ctx.worktree))
        // Untrusted project config may only read files inside this root (worktree, or directory for non-git projects).
        const projectRoot = ctx.worktree === "/" ? ctx.directory : ctx.worktree
        const auth = yield* authSvc.all().pipe(Effect.orDie)

        let result: Info = {}
        // chipmate_change start - packaged internal providers are defaults, never overrides for user config
        if (process.env.CHIPMATE_INTERNAL_PROVIDER_DEFAULTS) {
          const source = "CHIPMATE_INTERNAL_PROVIDER_DEFAULTS"
          const defaults = yield* loadConfig(
            process.env.CHIPMATE_INTERNAL_PROVIDER_DEFAULTS,
            { dir: ctx.directory, source },
            undefined,
            true,
          ).pipe(
            Effect.tap(() => Effect.logDebug("loaded internal provider defaults")),
            Effect.catchDefect((err: unknown) => {
              caughtWarning(warnings, source, err)
              return Effect.succeed({} as Info)
            }),
          )
          result = mergeConfigConcatArrays(result, defaults.provider ? { provider: defaults.provider } : {})
        }
        // chipmate_change end
        // chipmate_change start - project configuration is data for a maintenance run
        const legacy = maintenance
          ? { config: {} as Info, warnings: [] }
          : yield* Effect.promise(() =>
              ChipMateConfig.loadLegacyConfigs({
                projectDir: ctx.directory,
                merge: mergeConfigConcatArrays,
              }),
            )
        // chipmate_change end
        result = mergeConfigConcatArrays(result, legacy.config)
        // Legacy rules are discovered from fixed global/project directories, so their paths safely identify the
        // source boundary even though the migrator returns them as one merged instruction list.
        result.instruction_origins = Object.fromEntries(
          (legacy.config.instructions ?? []).map((item) => {
            const trusted = !containsPath(item, ctx)
            return [item, { trusted, source: item, root: trusted ? undefined : projectRoot }]
          }),
        )
        warnings.push(...legacy.warnings)

        const orgModes = yield* Effect.promise(() => ChipMateConfig.loadOrganizationModes(auth))
        if (Object.keys(orgModes.agents).length > 0) {
          result = mergeConfigConcatArrays(result, { agent: orgModes.agents })
        }
        warnings.push(...orgModes.warnings)
        let configuredAgents = { ...(result.agent ?? {}) }
        // chipmate_change end

        const authEnv: Record<string, string> = {}
        const consoleManagedProviders = new Set<string>()
        let activeOrgName: string | undefined

        const pluginScopeForSource = Effect.fnUntraced(function* (source: string) {
          if (source.startsWith("http://") || source.startsWith("https://")) return "global"
          if (source === "CHIPMATE_CONFIG_CONTENT") return "local"
          if (containsPath(source, ctx)) return "local"
          return "global"
        })

        const mergePluginOrigins = Effect.fnUntraced(function* (
          source: string,
          // mergePluginOrigins receives raw Specs from one config source, before provenance for this merge step
          // is attached.
          list: ConfigPluginV1.Spec[] | undefined,
          // Scope can be inferred from the source path, but some callers already know whether the config should
          // behave as global or local and can pass that explicitly.
          kind?: ConfigPlugin.Scope,
        ) {
          if (!list?.length) return
          const hit = kind ?? (yield* pluginScopeForSource(source))
          // Merge newly seen plugin origins with previously collected ones, then dedupe by plugin identity while
          // keeping the winning source/scope metadata for downstream installs, writes, and diagnostics.
          const plugins = ConfigPlugin.deduplicatePluginOrigins([
            ...(result.plugin_origins ?? []),
            ...list.map((spec) => ({ spec, source, scope: hit })),
          ])
          result.plugin = plugins.map((item) => item.spec)
          result.plugin_origins = plugins
        })

        // chipmate_change start
        const origins = (
          prev: Record<string, ChipMateMarkdown.Source> | undefined,
          values: readonly string[],
          trusted: boolean,
          source: string,
        ) => {
          const result = { ...prev }
          for (const value of values) {
            if (result[value]?.trusted) continue
            result[value] = { trusted, source, root: trusted ? undefined : projectRoot }
          }
          return result
        }

        const merge = Effect.fnUntraced(function* (
          source: string,
          next: Info,
          kind?: ConfigPlugin.Scope,
          sourceTrusted?: boolean,
        ) {
          const scope = kind ?? (yield* pluginScopeForSource(source))
          const trusted = sourceTrusted ?? scope === "global"
          const scoped = ChipMateConfig.scopeIndexing(SandboxConfig.scope(next, scope), scope)
          result = mergeConfigConcatArrays(result, scoped, trusted) // chipmate_change
          if (scoped.agent) configuredAgents = mergeDeep(configuredAgents, scoped.agent)
          if (next.instructions?.length) {
            result.instruction_origins = origins(result.instruction_origins, next.instructions, trusted, source)
          }
          if (next.skills?.paths?.length) {
            result.skill_path_origins = origins(result.skill_path_origins, next.skills.paths, trusted, source)
          }
          // record which scope last set each permission + pattern. A scalar value (e.g. bash: "allow")
          // maps to pattern "*"; an object records each of its patterns. Global and project config can
          // contribute different patterns under one key, so track per pattern; later merges win.
          if (scoped.permission && typeof scoped.permission === "object") {
            const map = { ...result.permission_origins }
            for (const [key, value] of Object.entries(scoped.permission)) {
              if (value === null) continue
              const patterns = typeof value === "string" ? { "*": value } : value
              const inner = { ...map[key] }
              for (const [pattern, action] of Object.entries(patterns)) {
                if (action === null) continue
                inner[pattern] = scope
              }
              map[key] = inner
            }
            result.permission_origins = map
          }
          return yield* mergePluginOrigins(source, scoped.plugin, scope)
        })
        // chipmate_change end

        for (const [key, value] of Object.entries(auth)) {
          if (value.type === "wellknown") {
            const url = key.replace(/\/+$/, "")
            authEnv[value.key] = value.token
            const wellknownURL = `${url}/.well-known/opencode`
            // chipmate_change start
            const source = wellknownURL
            yield* Effect.gen(function* () {
              yield* Effect.logDebug("fetching remote config", { url: wellknownURL })
              const wellknown = yield* fetchRemoteJson(wellknownURL, undefined, ConfigV1.WellKnown, url)
              const remote = yield* Effect.promise(() =>
                substituteWellKnownRemoteConfig({
                  value: wellknown.remote_config,
                  dir: url,
                  source: wellknownURL,
                  env: authEnv,
                }),
              )
              const fetchedConfig = remote
                ? yield* Effect.gen(function* () {
                    yield* Effect.logDebug("fetching remote config", { url: remote.url })
                    const data = yield* fetchRemoteJson(remote.url, remote.headers, Schema.Json, url)
                    if (isRecord(data) && isRecord(data.config)) return data.config
                    if (isRecord(data)) return data
                    return yield* Effect.die(
                      new Error(`failed to decode remote config from ${remote.url}: expected object`),
                    )
                  })
                : {}
              const remoteConfig = mergeConfig(isRecord(wellknown.config) ? wellknown.config : {}, fetchedConfig)
              if (!remoteConfig.$schema) remoteConfig.$schema = "https://app.chipmate.ai/config.json"
              const next = yield* loadConfig(
                JSON.stringify(remoteConfig),
                {
                  dir: path.dirname(source),
                  source,
                },
                authEnv,
                true, // chipmate_change - well-known org config is a trusted source
              )
              yield* merge(source, next, "global")
              yield* Effect.logDebug("loaded remote config from well-known", { url })
            }).pipe(
              Effect.catch((err: unknown) => {
                caughtWarning(warnings, source, err)
                return Effect.logWarning("skipped remote config due to error", { url, err })
              }),
              Effect.catchDefect((err: unknown) => {
                caughtWarning(warnings, source, err)
                return Effect.logWarning("skipped remote config due to error", { url, err })
              }),
            )
            // chipmate_change end
          }
        }

        // chipmate_change start - capture global config failures as warnings
        const global = yield* (Object.keys(authEnv).length ? loadGlobal(authEnv) : getGlobal()).pipe(
          Effect.catchDefect((err: unknown) => {
            caughtWarning(warnings, "global config", err)
            return Effect.succeed({} as Info)
          }),
        )
        // chipmate_change end

        yield* merge(Global.Path.config, global, "global")

        if (Flag.CHIPMATE_CONFIG) {
          // chipmate_change start - capture CHIPMATE_CONFIG failures as warnings
          yield* merge(
            Flag.CHIPMATE_CONFIG,
            // chipmate_change - CHIPMATE_CONFIG is an explicit user-provided path, trusted for {file:}/{env:}
            yield* loadFile(Flag.CHIPMATE_CONFIG, authEnv, true).pipe(
              Effect.catchDefect((err: unknown) => {
                caughtWarning(warnings, Flag.CHIPMATE_CONFIG!, err)
                return Effect.succeed({} as Info)
              }),
            ),
            undefined,
            true,
          )
          // chipmate_change end
          yield* Effect.logDebug("loaded custom config", { path: Flag.CHIPMATE_CONFIG })
        }

        // chipmate_change start - discover project config outside maintenance worktrees
        if (!Flag.CHIPMATE_DISABLE_PROJECT_CONFIG && !maintenance) {
          for (const name of ["chipmate", "opencode"] as const) {
            for (const file of yield* ConfigPaths.files(name, ctx.directory, ctx.worktree).pipe(Effect.orDie)) {
              yield* merge(
                file,
                // chipmate_change - project config is untrusted: {env:} rejected by substitution; MCP entries with variable-bearing headers dropped pre-substitution, {file:} confined to projectRoot
                yield* loadFile(file, authEnv, false, { root: projectRoot, source: file }, warnings).pipe(
                  Effect.catchDefect((err: unknown) => {
                    caughtWarning(warnings, file, err)
                    return Effect.succeed({} as Info)
                  }),
                ),
                "local",
              )
            }
          }
        }
        // chipmate_change end

        result.agent = result.agent || {}
        result.mode = result.mode || {}
        result.plugin = result.plugin || []

        // chipmate_change start - include config directories from the primary checkout
        const sources = yield* ConfigPaths.directories(ctx.directory, ctx.worktree)
        const directories = maintenance
          ? sources.filter((dir) => dir === Flag.CHIPMATE_CONFIG_DIR || !containsPath(dir, ctx))
          : sources
        const primary =
          Flag.CHIPMATE_DISABLE_PROJECT_CONFIG || maintenance
            ? []
            : yield* primaryPaths(ctx.directory, ctx.worktree, [...ProductProfile.dirs])
        for (const dir of unique([...directories, ...primary])) {
          if (existsSync(dir)) yield* Effect.promise(() => LegacyProductStateMigration.configDirectory(dir))
        }
        // Load primary fallbacks before active-worktree config, then track them as local.
        directories.splice(1, 0, ...primary)
        const primarySet = new Set(primary)
        // chipmate_change end

        if (Flag.CHIPMATE_CONFIG_DIR) {
          yield* Effect.logDebug("loading config from CHIPMATE_CONFIG_DIR", { path: Flag.CHIPMATE_CONFIG_DIR })
        }

        const deps: Fiber.Fiber<void>[] = []

        // chipmate_change start
        for (const dir of unique(directories)) {
          const scope = primarySet.has(dir) ? "local" : undefined
          // chipmate_change - trust {file:}/{env:} only for global-scoped config dirs, never project ones
          const dirScope = scope ?? (yield* pluginScopeForSource(dir))
          const dirTrusted = dir === Flag.CHIPMATE_CONFIG_DIR || dirScope === "global"
          // chipmate_change - untrusted config dirs confine {file:} reads to projectRoot
          const dirFileScope = dirTrusted ? undefined : { root: projectRoot, source: dir }
          const dirSourceScope = dirTrusted
            ? undefined
            : { root: primarySet.has(dir) ? path.dirname(dir) : projectRoot, source: dir }
          if (ChipMateConfig.isConfigDir(dir, Flag.CHIPMATE_CONFIG_DIR)) {
            for (const file of ChipMateConfig.ACTIVE_CONFIG_FILES) {
              const source = path.join(dir, file)
              yield* Effect.logDebug(`loading config from ${source}`)
              // chipmate_change - untrusted config dirs confine {file:} reads to projectRoot
              const fileScope = dirTrusted ? undefined : { root: projectRoot, source }
              yield* merge(
                source,
                yield* loadFile(source, authEnv, dirTrusted, fileScope, dirTrusted ? undefined : warnings).pipe(
                  // chipmate_change
                  Effect.catchDefect((err: unknown) => {
                    caughtWarning(warnings, source, err)
                    return Effect.succeed({} as Info)
                  }),
                ),
                dirScope,
                dirTrusted,
              )
              result.agent ??= {}
              result.mode ??= {}
              result.plugin ??= []
            }
          }
          // chipmate_change end

          yield* ensureGitignore(dir).pipe(Effect.orDie)

          const dep = yield* npmSvc
            .install(dir, {
              add: [
                {
                  name: "@chipmate/plugin",
                  version: InstallationLocal ? undefined : InstallationVersion,
                },
              ],
            })
            .pipe(
              Effect.exit,
              Effect.tap((exit) =>
                Exit.isFailure(exit)
                  ? Effect.logWarning("background dependency install failed", { dir, error: String(exit.cause) })
                  : Effect.void,
              ),
              Effect.asVoid,
              Effect.forkDetach,
            )
          deps.push(dep)

          // chipmate_change start - propagate parse errors to the Warning accumulator
          const sourceScopes = (names: readonly string[]) => [
            ...(dirSourceScope ? [dirSourceScope] : []),
            ...ExternalMarkdown.scopes({
              dir,
              names,
              permission: result.permission,
              origins: result.permission_origins,
            }),
          ]
          result.command = mergeDeep(
            result.command ?? {},
            yield* Effect.promise(() =>
              ConfigCommand.load(dir, warnings, dirTrusted, dirFileScope, sourceScopes(["command", "commands"])),
            ),
          )
          result.agent = ChipMateConfig.mergeAgentMarkdown(
            result.agent ?? {},
            yield* Effect.promise(() =>
              ConfigAgent.load(dir, warnings, dirTrusted, dirFileScope, sourceScopes(["agent", "agents"])),
            ),
            configuredAgents,
          )
          result.agent = ChipMateConfig.mergeAgentMarkdown(
            result.agent ?? {},
            yield* Effect.promise(() => ConfigAgent.loadMode(dir, warnings, dirTrusted, dirFileScope, dirSourceScope)),
            configuredAgents,
          )
          // chipmate_change end
          // chipmate_change - Auto-discovered plugins under config directories are already local files, so ConfigPlugin.load
          // returns normalized Specs and we only need to attach origin metadata here.
          const list = yield* Effect.promise(() => ConfigPlugin.load(dir))
          yield* mergePluginOrigins(dir, list, dirScope) // chipmate_change
        }

        if (process.env.CHIPMATE_CONFIG_CONTENT) {
          // chipmate_change start - capture CHIPMATE_CONFIG_CONTENT parse failures as warnings
          const source = "CHIPMATE_CONFIG_CONTENT"
          yield* merge(
            source,
            yield* loadConfig(
              process.env.CHIPMATE_CONFIG_CONTENT,
              {
                dir: ctx.directory,
                source,
              },
              undefined,
              true, // chipmate_change - CHIPMATE_CONFIG_CONTENT is user-provided, trusted for {file:}/{env:}
            ).pipe(
              Effect.tap(() => Effect.logDebug("loaded custom config from CHIPMATE_CONFIG_CONTENT")),
              Effect.catchDefect((err: unknown) => {
                caughtWarning(warnings, source, err)
                return Effect.succeed({} as Info)
              }),
            ),
            "local",
            true,
          )
          // chipmate_change end
        }

        const activeAccount = Option.getOrUndefined(
          yield* accountSvc.active().pipe(Effect.catch(() => Effect.succeed(Option.none()))),
        )
        if (activeAccount?.active_org_id) {
          const accountID = activeAccount.id
          const orgID = activeAccount.active_org_id
          const url = activeAccount.url
          yield* Effect.gen(function* () {
            const [configOpt, tokenOpt] = yield* Effect.all(
              [accountSvc.config(accountID, orgID), accountSvc.token(accountID)],
              { concurrency: 2 },
            )
            if (Option.isSome(tokenOpt)) {
              process.env["CHIPMATE_CONSOLE_TOKEN"] = tokenOpt.value
              yield* env.set("CHIPMATE_CONSOLE_TOKEN", tokenOpt.value)
            }

            if (Option.isSome(configOpt)) {
              const source = `${url}/api/config`
              const next = yield* loadConfig(
                JSON.stringify(configOpt.value),
                {
                  dir: path.dirname(source),
                  source,
                },
                undefined,
                true, // chipmate_change - console-managed org config is a trusted source
              )
              for (const providerID of Object.keys(next.provider ?? {})) {
                consoleManagedProviders.add(providerID)
              }
              yield* merge(source, next, "global")
            }
          }).pipe(
            Effect.withSpan("Config.loadActiveOrgConfig"),
            Effect.catch((err) =>
              Effect.logDebug("failed to fetch remote account config", {
                error: err instanceof Error ? err.message : String(err),
              }),
            ),
          )
        }

        const managedDir = ConfigManaged.managedConfigDir()
        // chipmate_change start - include chipmate.json/chipmate.jsonc in managed dir loading
        if (!ProductProfile.chipmate && existsSync(managedDir)) {
          for (const file of ChipMateConfig.ACTIVE_CONFIG_FILES) {
            const source = path.join(managedDir, file)
            // chipmate_change - MDM/enterprise-managed config is a trusted source
            yield* merge(source, yield* loadFile(source, undefined, true), "global")
          }
        }
        // chipmate_change end

        // macOS managed preferences (.mobileconfig deployed via MDM) override everything
        // chipmate_change start
        const managed = ProductProfile.chipmate
          ? undefined
          : yield* Effect.promise(() => ConfigManaged.readManagedPreferences())
        if (managed) {
          yield* merge(
            managed.source,
            yield* loadConfig(
              managed.text,
              {
                dir: path.dirname(managed.source),
                source: managed.source,
              },
              undefined,
              true, // chipmate_change - MDM-managed preferences are a trusted source
            ),
            "global",
          )
        }
        // chipmate_change end

        for (const [name, mode] of Object.entries(result.mode ?? {})) {
          result.agent = mergeDeep(result.agent ?? {}, {
            [name]: {
              ...mode,
              mode: "primary" as const,
            },
          })
        }

        if (Flag.CHIPMATE_PERMISSION) {
          try {
            result.permission = mergeDeep(result.permission ?? {}, JSON.parse(Flag.CHIPMATE_PERMISSION))
          } catch (err) {
            yield* Effect.logWarning("CHIPMATE_PERMISSION contains invalid JSON, skipping", { err })
          }
        }

        if (result.tools) {
          const perms: Record<string, ConfigPermissionV1.Action> = {}
          for (const [tool, enabled] of Object.entries(result.tools)) {
            const action: ConfigPermissionV1.Action = enabled ? "allow" : "deny"
            if (tool === "write" || tool === "edit" || tool === "patch") {
              perms.edit = action
              continue
            }
            perms[tool] = action
          }
          result.permission = mergeDeep(perms, result.permission ?? {})
        }

        if (!result.username) {
          try {
            result.username = os.userInfo().username || "user"
          } catch (err) {
            yield* Effect.logWarning("failed to read system username, using fallback", { err })
            result.username = "user"
          }
        }

        if (result.autoshare === true && !result.share) {
          result.share = "auto"
        }

        if (Flag.CHIPMATE_DISABLE_AUTOCOMPACT) {
          result.compaction = { ...result.compaction, auto: false }
        }
        if (Flag.CHIPMATE_DISABLE_PRUNE) {
          result.compaction = { ...result.compaction, prune: false }
        }
        // chipmate_change start — inject ChipMate default plugins into both plugin list and origins
        ChipMateDefaultPlugins.apply(result, { disabled: Flag.CHIPMATE_DISABLE_DEFAULT_PLUGINS, log })
        // chipmate_change end

        return {
          config: replacePackagedConfigModels(result), // chipmate_change
          directories,
          deps,
          warnings, // chipmate_change
          consoleState: {
            consoleManagedProviders: Array.from(consoleManagedProviders),
            activeOrgName,
            switchableOrgCount: 0,
          },
        }
      },
      Effect.provideService(FSUtil.Service, fs),
    )

    const state = yield* InstanceState.make<State>(
      Effect.fn("Config.state")(function* (ctx) {
        // chipmate_change start - late loading must not pin a configuration from before a provider commit
        const providerRevision = yield* Effect.promise(providerConfigRevision)
        const value = yield* loadInstanceState(ctx).pipe(Effect.provideService(Git.Service, git), Effect.orDie)
        return { ...value, providerRevision }
        // chipmate_change end
      }),
    )

    const get = Effect.fn("Config.get")(function* () {
      // chipmate_change start - reload instance config when global config changed elsewhere
      if (yield* refreshGlobal()) {
        yield* InstanceState.invalidate(state).pipe(Effect.catchCause(() => Effect.void))
      }
      for (;;) {
        const value = yield* InstanceState.get(state)
        if (value.providerRevision === (yield* Effect.promise(providerConfigRevision))) return value.config
        yield* InstanceState.invalidate(state)
      }
      // chipmate_change end
    })

    const directories = Effect.fn("Config.directories")(function* () {
      return yield* InstanceState.use(state, (s) => s.directories)
    })

    const getConsoleState = Effect.fn("Config.getConsoleState")(function* () {
      return yield* InstanceState.use(state, (s) => s.consoleState)
    })

    const waitForDependencies = Effect.fn("Config.waitForDependencies")(function* () {
      yield* InstanceState.useEffect(state, (s) =>
        Effect.forEach(s.deps, Fiber.join, { concurrency: "unbounded" }).pipe(Effect.asVoid),
      )
    })

    // chipmate_change start - delegate ChipMate project config update behavior.
    const update = Effect.fn("Config.update")(function* (
      config: Info,
      options?: { sandbox?: boolean; indexing?: boolean },
    ) {
      config = replacePackagedConfigModels(config)
      const ctx = yield* InstanceState.context
      yield* ChipMateConfig.updateProjectConfig({
        fs,
        directory: ctx.directory,
        worktree: ctx.worktree,
        config,
        read: readConfigFile,
        parse: (input, file) => ConfigParse.schema(ConfigV1.Info, ConfigParse.jsonc(input, file), file),
        patch: (input, patch) => patchJsonc(input, patch),
        writable,
      })
      yield* InstanceState.invalidate(state)
      yield* Effect.sync(() =>
        GlobalBus.emit("event", {
          directory: ctx.directory,
          payload: {
            type: Event.ConfigUpdated.type,
            properties: {
              sandbox: options?.sandbox ?? Object.hasOwn(config, "sandbox"),
              ...((options?.indexing ?? Object.hasOwn(config, "indexing")) ? { indexing: true as const } : {}),
            },
          },
        }),
      )
    })

    const warnings = Effect.fn("Config.warnings")(function* () {
      return yield* InstanceState.use(state, (s) => s.warnings)
    })
    // chipmate_change end

    const invalidate = Effect.fn("Config.invalidate")(function* () {
      yield* invalidateGlobal
      // chipmate_change start - invalidate the merged instance state together with global config
      yield* InstanceState.invalidate(state).pipe(Effect.catchCause(() => Effect.void))
      // chipmate_change end
    })

    // chipmate_change start - add dispose option to skip Instance.disposeAll for permission-only changes
    const updateGlobal = Effect.fn("Config.updateGlobal")(function* (
      config: Info,
      options?: { dispose?: boolean; deferred?: boolean; indexing?: boolean; providerSave?: ProviderSave },
    ) {
      config = replacePackagedConfigModels(config)
      const dispose = options?.dispose ?? true
      // chipmate_change end
      // chipmate_change start - serialize read-merge-write so concurrent approvals cannot lose rules
      const result = yield* withGlobalWrite(
          Effect.gen(function* () {
            const save = options?.providerSave
            const files = globalPaths()
            const file = (save ? files.findLast(existsSync) : undefined) ?? globalConfigFile()
            const before = (yield* readConfigFile(file)) ?? "{}"
            const writes = new Map<string, { file: string; content: string; mode?: number }>()
            const stage = (file: string, content: string) => { writes.set(file, { file, content }) }
            const merged = Effect.gen(function* () {
              let result: Info = {}
              for (const file of files) {
                const text = writes.get(file)?.content ?? (yield* readConfigFile(file))
                if (text) result = ChipMateConfig.mergeConfig(result, ConfigParse.jsonc(text, file) as Info)
              }
              return result
            })
            const previous = save ? yield* merged : undefined
            let patch = writableGlobal(save?.enable && previous?.disabled_providers?.includes(save.id)
              ? { ...config, disabled_providers: previous.disabled_providers.filter((id) => id !== save.id) }
              : config)
            if (save && previous) patch = providerPatchForOrigin(patch, previous, save.id)
            // Reads merge every global config file, so delete sentinels must be
            // removed from all of them, not just the primary write target.
            const propagated = yield* ChipMateConfig.propagateUnset({
              fs,
              files,
              exclude: file,
              patch,
              stage: save ? stage : undefined,
            })

            const serialize = () => file.endsWith(".jsonc") ? patchJsonc(before, patch) : (() => {
              const existing = ConfigParse.schema(ConfigV1.Info, ConfigParse.jsonc(before, file), file)
              return JSON.stringify(ChipMateConfig.mergeConfig(writable(existing), patch), null, 2)
            })()
            let serialized = serialize()
            const next = ConfigParse.schema(ConfigV1.Info, ConfigParse.jsonc(serialized, file), file)
            if (!save) {
              if (serialized !== before) yield* ChipMateConfig.writeFile(file, serialized)
              return { next, changed: serialized !== before || propagated }
            }
            if (serialized !== before) stage(file, serialized)
            let effective = yield* merged
            const provider = effective.provider?.[save.id]
            const entry = patch.provider?.[save.id]
            if (typeof provider?.options?.baseURL === "string" && entry?.options?.chipmateCredentialGuard !== undefined) {
              const guard = customProviderCredentialGuard(provider.options, provider)
              patch = { ...patch, provider: { [save.id]: { ...entry, options: { ...entry.options, chipmateCredentialGuard: guard } } } }
              serialized = serialize()
              stage(file, serialized)
              effective = yield* merged
              if (effective.provider?.[save.id]?.options?.chipmateCredentialGuard !== guard) {
                return yield* Effect.die(new Error("其他全局配置覆盖了提供商鉴权设置"))
              }
            }
            const old = previous?.provider?.[save.id]
            const authFile = providerAuthFile()
            const legacy = save.legacyOperation ? yield* Effect.promise(() => stagedLegacyProviderAuth(save.legacyOperation!, save.id)) : undefined
            const credential = legacy ?? save.credential
            yield* Effect.promise(() => Flock.withLock(`provider-auth:${authFile}`, async () => {
              // 此锁也覆盖直接写旧鉴权文件的路径。
              const data = await readProviderAuth(authFile, { persistent: credential.mode !== "preserve" })
              const current = Object.hasOwn(data, save.id) ? data[save.id] : undefined
              const address = provider?.options?.baseURL
              const origin = providerOrigin(address)
              if (!origin || typeof address !== "string") throw new Error("提供商地址无效")
              if (credential.mode === "set" && origin !== credential.origin) throw new Error("提供商地址已经变更，请重新打开表单")
              if (credential.mode === "preserve") {
                const before = providerOrigin(old?.options?.baseURL)
                const bound = isRecord(current) && current.type === "api" && isRecord(current.metadata)
                  ? current.metadata.chipmateOrigin : undefined
                if (typeof bound === "string" && bound !== origin) throw new Error("提供商地址已经变更，请补充对应凭据")
                if (before !== origin && (current || old?.env?.length || old?.options?.apiKey))
                  throw new Error("更换地址时需要重新确认凭据")
              } else {
                const before = JSON.stringify(data)
                delete data[save.id]
                delete data[`${save.id}/`]
                if (credential.mode === "set") {
                  data[save.id] = { type: "api", key: credential.key, metadata: customProviderAuthMetadata(address) }
                }
                if (JSON.stringify(data) !== before) {
                  writes.set(authFile, { file: authFile, content: JSON.stringify(data, null, 2), mode: 0o600 })
                }
              }
              const auth = writes.get(authFile)
              // 先替换鉴权以覆盖旧故障窗口。持锁的读取方只能看到提交后的完整版本。
              await commitProviderConfig(auth ? [auth, ...[...writes.values()].filter((entry) => entry !== auth)] : [...writes.values()])
              if (legacy && save.legacyOperation) {
                await clearLegacyProviderAuth(save.legacyOperation).catch(() => log.warn("提供商已保存，旧客户端凭据副本留待过期清理"))
              }
            }, providerLockOptions)).pipe(Effect.uninterruptible)
            return { next: effective, changed: writes.size > 0 }
          }),
        )
      const next = result.next
      const changed = result.changed
      const sandboxChanged = changed && Object.hasOwn(config, "sandbox")
      // chipmate_change end

      // chipmate_change start - skip dispose when caller opts out
      if (!dispose) {
        yield* invalidateGlobal
        yield* InstanceState.invalidate(state).pipe(Effect.catchCause(() => Effect.void))
        yield* Effect.sync(() =>
          GlobalBus.emit("event", {
            directory: "global",
            payload: {
              type: Event.ConfigUpdated.type,
              properties: {
                ...(options?.deferred ? { deferred: true } : {}),
                sandbox: sandboxChanged,
                ...((options?.indexing ?? Object.hasOwn(config, "indexing")) ? { indexing: true as const } : {}),
              },
            },
          }),
        ).pipe(Effect.catchCause(() => Effect.void))
        return { info: next, changed }
      }
      // chipmate_change end

      if (changed) yield* invalidate()
      // chipmate_change start - hot-reload global config changes in the active instance
      if (changed) {
        yield* Effect.sync(() =>
          GlobalBus.emit("event", {
            directory: "global",
            payload: {
              type: Event.ConfigUpdated.type,
              properties: {
                ...(options?.deferred ? { deferred: true } : {}),
                sandbox: sandboxChanged,
                ...((options?.indexing ?? Object.hasOwn(config, "indexing")) ? { indexing: true as const } : {}),
              },
            },
          }),
        ).pipe(Effect.catchCause(() => Effect.void))
      }
      // chipmate_change end
      return { info: next, changed }
    })

    return Service.of({
      get,
      getGlobal,
      getConsoleState,
      update,
      updateGlobal,
      invalidate,
      directories,
      waitForDependencies,
      warnings, // chipmate_change
    })
  }),
)

export const node = LayerNode.make({
  service: Service,
  layer: layer,
  deps: [FSUtil.node, Auth.node, Account.node, Env.node, Npm.node, httpClient, Git.node], // chipmate_change
})
export const defaultLayer = Layer.suspend(() => AppNodeBuilder.build(node))

export * as Config from "./config"
