/**
 * Provider action handlers extracted from ChipMateProvider to stay under max-lines.
 * These are pure async functions that operate on the SDK client — no vscode dependency.
 */
import type { Config, ChipMateClient } from "@chipmate/sdk/v2"
import {
  customProviderCredentialGuard,
  providerCredentialGuardMatches,
} from "@opencode-ai/core/chipmate/provider-auth"
import { validateProviderID as validateProviderIDShared } from "./shared/custom-provider"
import {
  providerOriginsDiffer,
  resolveCustomProviderAuth,
  sanitizeCustomProviderConfig,
  withCustomProviderDeletions,
} from "./shared/custom-provider"
import type { SanitizedProviderConfig } from "./shared/custom-provider"
import { isCustomProviderPackage, CHIPMATE_PROVIDER_ID, parseModelString } from "./shared/provider-model"
import { isInternalOfflineBuild, internalModelReference } from "./shared/internal-offline"
import { configFeatures } from "./features"
import * as MemoryDebug from "./services/memory-debug"

/**
 * Compute the default model selection from CLI config or explicit VS Code settings.
 * Pure function — takes cachedConfig and vscode settings as parameters.
 */
type AuthState = "api" | "oauth" | "wellknown"

/** API key retained extension-side for authenticated model fetches (#10139). */
export interface StoredProviderKey {
  key: string
  baseURL: string
}

function disabledWithout(list: string[] | undefined, id: string) {
  return (list ?? []).filter((item) => item !== id)
}

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value)
}

function customProvider(config: unknown) {
  return record(config) && isCustomProviderPackage(config.npm)
}

function resolveActivation<T extends { models: Record<string, unknown> }>(
  config: T,
  modelID?: string,
) {
  const value = config
  const model = modelID?.trim()
  if (model && !value.models[model]) {
    return { error: "The model selected for activation is not part of this provider" }
  }
  return { value, model }
}

function same(a: unknown, b: unknown): boolean {
  if (a === b) return true
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b)) return false
    if (a.length !== b.length) return false
    return a.every((value, index) => same(value, b[index]))
  }
  if (!record(a) || !record(b)) return false
  const akeys = Object.keys(a).sort()
  const bkeys = Object.keys(b).sort()
  if (akeys.length !== bkeys.length) return false
  return akeys.every((key, index) => key === bkeys[index] && same(a[key], b[key]))
}

/** Fetch provider availability and authentication state without exposing stored credentials. */
export async function fetchProviderData(client: ChipMateClient, dir: string, internal = isInternalOfflineBuild()) {
  const authRequest =
    typeof client.provider.auth === "function"
      ? client.provider
          .auth({ directory: dir }, { throwOnError: true })
          .then((r) => r.data ?? {})
          .catch(() => ({}))
      : Promise.resolve({})
  const chipmateRequest =
    !internal && client.chipmate?.authStatus
      ? client.chipmate
          .authStatus({ directory: dir }, { throwOnError: true })
          .then((r) => (r.data?.authenticated ? (r.data.type ?? null) : null))
          .catch(() => null)
      : Promise.resolve(null)

  const [{ data: response }, authMethods, chipmateAuth] = await Promise.all([
    client.provider.list({ directory: dir }, { throwOnError: true }),
    authRequest,
    chipmateRequest,
  ])
  const authStates: Record<string, AuthState> = {}
  const storedKeys: Record<string, StoredProviderKey> = {}
  const all = response.all.map((item) => {
    const raw = item as Record<string, unknown>
    if (typeof raw.id === "string" && typeof raw.key === "string" && raw.key) {
      authStates[raw.id] = "api"
      // Retain the key on the extension side so model fetches for an existing
      // provider can authenticate without the webview ever seeing the secret
      // (#10139). Only providers with a configured baseURL are retained — the
      // fetch handler requires a URL match before applying a stored key.
      const options = record(raw.options) ? raw.options : undefined
      const baseURL = options && typeof options.baseURL === "string" ? options.baseURL : undefined
      if (baseURL) storedKeys[raw.id] = { key: raw.key, baseURL }
    }
    if (!("key" in raw)) return item
    const next = { ...raw }
    delete next.key
    return next as (typeof response.all)[number]
  })
  if (!internal) {
    delete authStates[CHIPMATE_PROVIDER_ID]
    if (chipmateAuth) authStates[CHIPMATE_PROVIDER_ID] = chipmateAuth
  }
  return { response: { ...response, all }, authMethods, authStates, storedKeys }
}

/**
 * Resolve the stored API key for a model fetch on an existing provider.
 * The key is only applied when the requested URL matches the provider's
 * configured baseURL, so a stored secret can never be redirected to a
 * different host (e.g. after the user edits the URL field).
 */
export function resolveStoredKey(
  storedKeys: Record<string, StoredProviderKey>,
  providerID: unknown,
  url: string,
): string | undefined {
  if (typeof providerID !== "string" || !providerID) return undefined
  const stored = storedKeys[providerID]
  if (!stored) return undefined
  const normalize = (value: string) => value.trim().replace(/\/+$/, "")
  return normalize(stored.baseURL) === normalize(url) ? stored.key : undefined
}

export function buildActionContext(
  client: ChipMateClient,
  post: (msg: unknown) => void,
  errFn: (err: unknown) => string,
  dir: string,
  refresh: () => Promise<void>,
  operationId?: string,
): ActionContext {
  return {
    client,
    postMessage: post,
    getErrorMessage: errFn,
    workspaceDir: dir,
    operationId,
    disposeGlobal: async (reason: string) => {
      // Wait for the server to finish disposing before refreshing providers.
      // Shared State.dispose() now has a hard per-disposer timeout, so this
      // wait is bounded without needing a client-side timeout here.
      const opts = operationId ? { headers: MemoryDebug.header(operationId) } : undefined
      await client.global.dispose(opts).catch((error: unknown) => {
        console.warn(`[ChipMate New] ChipMateProvider: global.dispose() after ${reason} failed:`, error)
      })
    },
    fetchAndSendProviders: refresh,
  }
}

function isModelSelection(r: unknown): r is { providerID: string; modelID: string } {
  return (
    !!r &&
    typeof r === "object" &&
    typeof (r as Record<string, unknown>).providerID === "string" &&
    typeof (r as Record<string, unknown>).modelID === "string"
  )
}

/** Validate and sanitize recent model selections from untrusted sources. */
export function validateRecents(raw: unknown): Array<{ providerID: string; modelID: string }> {
  if (!Array.isArray(raw)) return []
  return raw
    .filter(isModelSelection)
    .slice(0, 5)
    .map((r) => internalModelReference({ providerID: r.providerID, modelID: r.modelID }))
}

/** Validate and sanitize favorite model selections from untrusted sources. */
export function validateFavorites(raw: unknown): Array<{ providerID: string; modelID: string }> {
  if (!Array.isArray(raw)) return []
  return raw
    .filter(isModelSelection)
    .map((r) => internalModelReference({ providerID: r.providerID, modelID: r.modelID }))
}

/** Validate and sanitize per-mode model selections from untrusted sources. */
export function validateModelSelections(raw: unknown): Record<string, { providerID: string; modelID: string }> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {}
  const result: Record<string, { providerID: string; modelID: string }> = {}
  for (const [key, val] of Object.entries(raw as Record<string, unknown>)) {
    if (isModelSelection(val)) {
      result[key] = internalModelReference({ providerID: val.providerID, modelID: val.modelID })
    }
  }
  return result
}

export function computeDefaultSelection(
  cachedConfig: { config?: { model?: string } } | null,
  vscodePID: string,
  vscodeMID: string,
): { providerID: string; modelID: string } | null {
  const configured = parseModelString(cachedConfig?.config?.model)
  if (configured) return internalModelReference(configured)
  if (vscodePID && vscodeMID) return internalModelReference({ providerID: vscodePID, modelID: vscodeMID })
  return null
}

type PostMessage = (message: unknown) => void
type GetErrorMessage = (error: unknown) => string
type SetCachedConfig = (msg: unknown) => void
type AuthMetadata = Record<string, string>

interface ActionContext {
  client: ChipMateClient
  postMessage: PostMessage
  getErrorMessage: GetErrorMessage
  workspaceDir: string
  operationId?: string
  disposeGlobal: (reason: string) => Promise<void>
  fetchAndSendProviders: () => Promise<void>
}

function postError(
  ctx: ActionContext,
  requestId: string,
  providerID: string,
  action: "connect" | "disconnect" | "authorize",
  message: string,
) {
  ctx.postMessage({ type: "providerActionError", requestId, providerID, action, message })
}

function validateID(
  ctx: ActionContext,
  requestId: string,
  providerID: string,
  action: "connect" | "disconnect" | "authorize",
): string | null {
  const result = validateProviderIDShared(providerID)
  if ("value" in result) return result.value
  postError(ctx, requestId, providerID, action, result.error)
  return null
}

function cleanMetadata(input?: Record<string, unknown>): AuthMetadata | undefined {
  const entries = Object.entries(input ?? {})
    .map(([key, value]) => [key, typeof value === "string" ? value.trim() : ""] as const)
    .filter(([key, value]) => key !== "" && value !== "")
  if (entries.length === 0) return undefined
  return Object.fromEntries(entries)
}

async function configs(ctx: ActionContext) {
  const [{ data: global }, { data: merged }] = await Promise.all([
    ctx.client.global.config.get({ throwOnError: true }),
    ctx.client.config.get({ directory: ctx.workspaceDir }, { throwOnError: true }),
  ])
  return { global: global ?? {}, merged: merged ?? {} }
}

async function refreshConfig(ctx: ActionContext, setCachedConfig: SetCachedConfig) {
  const [{ data: config }, { data: global }] = await Promise.all([
    ctx.client.config.get({ directory: ctx.workspaceDir }, { throwOnError: true }),
    ctx.client.global.config.get({ throwOnError: true }),
  ])
  if (!config) return
  const features = configFeatures(config)
  setCachedConfig({ type: "configLoaded", config, globalConfig: global, features })
  ctx.postMessage({ type: "configUpdated", config, globalConfig: global, features })
  return config
}

async function saveGlobal(ctx: ActionContext, config: Config) {
  await ctx.client.global.config.update({ config }, { throwOnError: true })
}

async function saveProject(ctx: ActionContext, config: Config) {
  await ctx.client.config.update({ config, directory: ctx.workspaceDir }, { throwOnError: true })
}

async function removeAuth(ctx: ActionContext, id: string, configured: boolean) {
  try {
    await ctx.client.auth.remove({ providerID: id }, { throwOnError: true })
  } catch (err) {
    if (!configured) throw err
    console.warn(`[ChipMate New] auth.remove failed for configured provider ${id} (non-fatal):`, err)
  }
}

async function removeCustom(ctx: ActionContext, id: string, global: Config, merged: Config) {
  const cfg = global.provider?.[id]
  const effective = merged.provider?.[id]
  const tasks = []
  if (customProvider(cfg)) {
    tasks.push(
      saveGlobal(ctx, {
        provider: { [id]: null },
        disabled_providers: disabledWithout(global.disabled_providers, id),
      }),
    )
  }
  if (customProvider(effective)) {
    tasks.push(saveProject(ctx, { provider: { [id]: null } }))
  }
  await Promise.all(tasks)
}

async function disableConfigured(ctx: ActionContext, id: string, config: Config) {
  const disabled = config.disabled_providers ?? []
  if (disabled.includes(id)) return
  await saveGlobal(ctx, { disabled_providers: [...disabled, id] })
}

async function enableConfigured(ctx: ActionContext, id: string, config: Config) {
  const disabled = disabledWithout(config.disabled_providers, id)
  if (disabled.length === (config.disabled_providers ?? []).length) return
  await saveGlobal(ctx, { disabled_providers: disabled })
}

export async function connectProvider(
  ctx: ActionContext,
  requestId: string,
  providerID: string,
  apiKey: string,
  metadata?: Record<string, unknown>,
) {
  const id = validateID(ctx, requestId, providerID, "connect")
  if (!id) return
  try {
    const meta = cleanMetadata(metadata)
    const auth = meta ? { type: "api" as const, key: apiKey, metadata: meta } : { type: "api" as const, key: apiKey }
    await ctx.client.auth.set({ providerID: id, auth }, { throwOnError: true })
    await ctx.disposeGlobal(`provider connect (${id})`)
    await ctx.fetchAndSendProviders()
    ctx.postMessage({ type: "providerConnected", requestId, providerID: id })
  } catch (error) {
    postError(ctx, requestId, providerID, "connect", ctx.getErrorMessage(error) || "Failed to connect provider")
  }
}

export async function authorizeProviderOAuth(
  ctx: ActionContext,
  requestId: string,
  providerID: string,
  method: number,
) {
  const id = validateID(ctx, requestId, providerID, "authorize")
  if (!id) return
  try {
    const { data: authorization } = await ctx.client.provider.oauth.authorize(
      { providerID: id, method, directory: ctx.workspaceDir },
      { throwOnError: true },
    )
    if (!authorization) {
      postError(ctx, requestId, providerID, "authorize", "Failed to start provider authorization")
      return
    }
    ctx.postMessage({ type: "providerOAuthReady", requestId, providerID: id, authorization })
  } catch (error) {
    postError(
      ctx,
      requestId,
      providerID,
      "authorize",
      ctx.getErrorMessage(error) || "Failed to start provider authorization",
    )
  }
}

export async function completeProviderOAuth(
  ctx: ActionContext,
  requestId: string,
  providerID: string,
  method: number,
  code?: string,
) {
  const id = validateID(ctx, requestId, providerID, "connect")
  if (!id) return
  try {
    await ctx.client.provider.oauth.callback(
      { providerID: id, method, code, directory: ctx.workspaceDir },
      { throwOnError: true },
    )
    await ctx.disposeGlobal(`provider oauth (${id})`)
    await ctx.fetchAndSendProviders()
    ctx.postMessage({ type: "providerConnected", requestId, providerID: id })
  } catch (error) {
    postError(
      ctx,
      requestId,
      providerID,
      "connect",
      ctx.getErrorMessage(error) || "Failed to complete provider authorization",
    )
  }
}

async function disconnectFixedInternalProvider(ctx: ActionContext, requestId: string, id: string) {
  await removeAuth(ctx, id, true)
  await ctx.disposeGlobal(`internal provider credential removal (${id})`)
  await ctx.fetchAndSendProviders()
  ctx.postMessage({ type: "providerDisconnected", requestId, providerID: id })
  return true
}

async function disconnectConfiguredProvider(
  ctx: ActionContext,
  requestId: string,
  id: string,
  setCachedConfig: SetCachedConfig,
  internal: boolean,
) {
  const config = await configs(ctx)
  const cfg = config.global.provider?.[id]
  const effective = config.merged.provider?.[id]
  const configured = !!cfg || !!effective
  const custom = customProvider(cfg) || customProvider(effective)
  const { response } = await fetchProviderData(ctx.client, ctx.workspaceDir, internal)
  const active = response.all.find((item) => item.id === id)
  const oauth = active?.source === "custom" && configured && !custom

  // Config-sourced providers may not have auth store entries because
  // credentials can come from config or env, so auth removal is non-fatal.
  await removeAuth(ctx, id, configured)

  if (id === "chipmate") {
    ctx.postMessage({ type: "profileData", data: null })
  }

  if (custom) {
    await removeCustom(ctx, id, config.global, config.merged)
  }

  // Config-sourced built-in providers stay "connected" after auth.remove
  // because the server rebuilds state from config. Add to disabled_providers
  // so the server excludes them while preserving config for re-enable.
  if (configured && !oauth && !custom) {
    await disableConfigured(ctx, id, config.global)
  }

  if (oauth) {
    await enableConfigured(ctx, id, config.global)
  }

  if (configured) await refreshConfig(ctx, setCachedConfig)

  await ctx.disposeGlobal(`provider disconnect (${id})`)
  await ctx.fetchAndSendProviders()
  ctx.postMessage({ type: "providerDisconnected", requestId, providerID: id })
  return true
}

export async function disconnectProvider(
  ctx: ActionContext,
  requestId: string,
  providerID: string,
  cachedConfigMessage: unknown,
  setCachedConfig: SetCachedConfig,
  internal = isInternalOfflineBuild(),
) {
  const id = validateID(ctx, requestId, providerID, "disconnect")
  if (!id) return
  try {
    if (internal && id === CHIPMATE_PROVIDER_ID) return await disconnectFixedInternalProvider(ctx, requestId, id)
    return await disconnectConfiguredProvider(ctx, requestId, id, setCachedConfig, internal)
  } catch (error) {
    postError(ctx, requestId, providerID, "disconnect", ctx.getErrorMessage(error) || "Failed to disconnect provider")
  }
}

async function changedOriginCredentialError(input: {
  ctx: ActionContext
  id: string
  merged: Config
  provider: SanitizedProviderConfig
  apiKey?: string
  apiKeyChanged: boolean
}) {
  const effective = (input.merged.provider as Record<string, unknown> | undefined)?.[input.id]
  const options = record(effective) && record(effective.options) ? effective.options : undefined
  if (!providerOriginsDiffer(options?.baseURL, input.provider.options.baseURL)) return
  if (input.apiKeyChanged && (input.apiKey?.trim() || input.provider.env?.length)) return

  const existingEnv = record(effective) && Array.isArray(effective.env) && effective.env.length > 0
  // 禁用项不一定出现在已加载提供商中，必须直接核对存储；读取失败不能当成无凭据。
  const [{ data: auth }, { authStates }] = await Promise.all([
    input.ctx.client.auth.get({ providerID: input.id }, { throwOnError: true }),
    fetchProviderData(input.ctx.client, input.ctx.workspaceDir),
  ])
  if (!existingEnv && !options?.apiKey && auth?.type !== "api" && authStates[input.id] !== "api") return
  return "A new API key or environment credential is required when the provider URL origin changes"
}

function customProviderPatch(
  global: Config,
  merged: Config | undefined,
  id: string,
  next: SanitizedProviderConfig,
  reset: boolean,
  modelChanges?: Record<string, unknown>,
) {
  const previous = merged?.provider?.[id]
  const patch = withCustomProviderDeletions(global.provider?.[id], next, reset)
  const inline = !reset ? previous?.options?.apiKey : undefined
  const expected = {
    env: next.env ?? (!reset ? previous?.env : undefined),
    models: credentialGuardModels(previous, next, reset, modelChanges),
  }
  return {
    ...patch,
    models: modelChanges ? providerModelPatch(modelChanges, reset ? global.provider?.[id]?.models : undefined) : patch.models,
    // 首次写入的全局项也可能覆盖项目配置，必须显式声明不再使用环境凭据。
    ...(reset ? { env: next.env ?? [] } : {}),
    options: {
      ...patch.options,
      chipmateCredentialGuard: customProviderCredentialGuard({ ...next.options, apiKey: inline }, expected),
    },
  }
}

type ProviderSettings = NonNullable<NonNullable<Config["provider"]>[string]>

function credentialGuardModels(previous: ProviderSettings | null | undefined, next: SanitizedProviderConfig, reset: boolean, edits?: Record<string, unknown>) {
  const models = previous?.models ?? {}
  const ids = Object.keys(edits ? models : next.models).filter((id) => edits?.[id] !== null)
  return Object.fromEntries(ids.map((id) => [id, { headers: reset ? undefined : models[id]?.headers }]))
}

function providerModelPatch(edits: Record<string, unknown>, resets?: ProviderSettings["models"]) {
  const models = { ...edits }
  for (const [id, previous] of Object.entries(resets ?? {})) {
    if (previous?.headers === undefined || models[id] === null) continue
    models[id] = { ...(record(models[id]) ? models[id] : {}), headers: null }
  }
  return models as SanitizedProviderConfig["models"]
}

function customProviderConfigurationMatches(config: Config | undefined, id: string) {
  const provider = config?.provider?.[id]
  return providerCredentialGuardMatches(provider?.options, provider ?? undefined)
}

type LabelEdit = "only" | "unchanged"

function changedFields(before: Record<string, unknown>, after: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries([...new Set([...Object.keys(before), ...Object.keys(after)])].flatMap((key) => {
    const oldValue = Object.hasOwn(before, key) ? before[key] : undefined
    const newValue = Object.hasOwn(after, key) ? after[key] : undefined
    if (same(oldValue, newValue)) return []
    return [[key, record(oldValue) && record(newValue) ? changedFields(oldValue, newValue) : newValue ?? null]]
  }))
}

function providerDraftEdits(global: Config, id: string, baseline: unknown, next: SanitizedProviderConfig, apiKeyChanged: boolean) {
  const parsed = sanitizeCustomProviderConfig(baseline)
  if (!global.provider?.[id] || !("value" in parsed)) return {}
  const before = parsed.value
  const models = changedFields(before.models, next.models)
  const fields = changedFields(before, next)
  if (apiKeyChanged || !same(before.options, next.options) || !same(before.env, next.env) ||
      Object.values(models).includes(null) || global.disabled_providers?.includes(id)) return { models, fields }
  return { models, fields, presentation: fields as ProviderSettings }
}

function renameOnly(label: LabelEdit | undefined, keyChanged: boolean, model?: string) {
  return label === "only" && !keyChanged && !model
}

function enabledGlobalProvider(global: Config, id: string) {
  return !!global.provider?.[id] && !global.disabled_providers?.includes(id)
}

function providerEditFields(patch: ReturnType<typeof customProviderPatch>, global: Config, id: string, label?: LabelEdit) {
  if (label !== "unchanged" || !global.provider?.[id]) return patch
  const { name: _staleLabel, ...fields } = patch
  return fields
}

async function refreshEditedProviders(ctx: ActionContext) {
  try {
    await ctx.fetchAndSendProviders()
  } catch (error) {
    console.warn("[ChipMate] 供应商配置已提交，刷新模型列表失败", ctx.getErrorMessage(error))
  }
}

async function savePresentation(ctx: ActionContext, operation: string, id: string, fields: ProviderSettings) {
  if (!Object.keys(fields).length) return
  await ctx.client.global.provider.save(
    { operation, providerID: id, config: { provider: { [id]: fields } }, enable: false, credential: { mode: "preserve" } },
    { throwOnError: true },
  )
}

function editedProviderFields(patch: ReturnType<typeof providerEditFields>, fields: Record<string, unknown> | undefined, reset: boolean) {
  if (!fields) return patch
  const options = record(fields.options) ? fields.options : {}
  return {
    ...("name" in fields && "name" in patch ? { name: patch.name } : {}),
    ...("npm" in fields ? { npm: patch.npm } : {}),
    ...("env" in fields || reset ? { env: patch.env } : {}),
    ...(patch.models && Object.keys(patch.models).length ? { models: patch.models } : {}),
    options: {
      ...options,
      ...(reset ? { apiKey: null } : {}),
      chipmateCredentialGuard: patch.options.chipmateCredentialGuard,
    },
  } as ProviderSettings
}

async function commitProviderEdit(input: {
  ctx: ActionContext
  id: string
  operation: string
  global: Config
  merged: Config
  provider: SanitizedProviderConfig
  apiKey?: string
  apiKeyChanged: boolean
  model?: string
  label?: LabelEdit
  edits: ReturnType<typeof providerDraftEdits>
}) {
  const { ctx, id, operation, global, merged, provider, apiKey, apiKeyChanged, model, label, edits } = input
  const changedAddress = !edits.fields || (record(edits.fields.options) && "baseURL" in edits.fields.options)
  if (changedAddress) {
    const error = await changedOriginCredentialError(input)
    if (error) return error
  }
  const reset = apiKeyChanged || (changedAddress &&
    providerOriginsDiffer(merged.provider?.[id]?.options?.baseURL, provider.options.baseURL))
  const patch = customProviderPatch(global, merged, id, provider, reset, edits.models)
  const changes = editedProviderFields(providerEditFields(patch, global, id, label), edits.fields, reset)
  const auth = resolveCustomProviderAuth(apiKey, apiKeyChanged)
  await ctx.client.global.provider.save({
    operation,
    providerID: id,
    enable: true,
    config: { provider: { [id]: changes }, ...(model ? { model: `${id}/${model}` } : {}) },
    credential: auth.mode === "set" ? { ...auth, origin: new URL(provider.options.baseURL).origin } : auth,
  }, { throwOnError: true })
}

export async function saveCustomProvider(
  ctx: ActionContext,
  requestId: string,
  providerID: string,
  provider: Record<string, unknown>,
  apiKey: string | undefined,
  apiKeyChanged: boolean,
  cachedConfigMessage: unknown,
  setCachedConfig: (msg: unknown) => void,
  activateModelID?: string,
  label?: LabelEdit,
  baseline?: unknown,
) {
  const id = validateID(ctx, requestId, providerID, "connect")
  if (!id) return

  const sanitized = sanitizeCustomProviderConfig(provider)
  if ("error" in sanitized) {
    postError(ctx, requestId, providerID, "connect", sanitized.error)
    return
  }

  const activation = resolveActivation(sanitized.value, activateModelID)
  if (activation.error || !activation.value) {
    postError(ctx, requestId, providerID, "connect", activation.error ?? "Invalid model activation")
    return
  }
  const normalized = activation.value

  const operation = ctx.operationId ?? MemoryDebug.operation("custom-provider", requestId)
  const started = performance.now()
  const record = (phase: "preflight" | "commit" | "readback") => {
    void MemoryDebug.append({ event: "provider.custom.save." + phase, operationId: operation,
      data: { elapsed: Math.round(performance.now() - started) } })
  }
  void MemoryDebug.append({
    event: "provider.custom.save.begin",
    operationId: operation,
    data: { provider: MemoryDebug.hash(id), apiKeyChanged, configKeys: Object.keys(provider) },
  })

  try {
    const readProject = () => ctx.client.config.get({ directory: ctx.workspaceDir }, { throwOnError: true })
    const rename = renameOnly(label, apiKeyChanged, activateModelID)
    const [{ data: global }, project] = await Promise.all([
      ctx.client.global.config.get({ throwOnError: true }),
      rename ? null : readProject(),
    ])
    const globalConfig = global ?? {}
    const edits = providerDraftEdits(globalConfig, id, baseline, normalized, apiKeyChanged)
    const labelOnly = rename && enabledGlobalProvider(globalConfig, id)
    const presentation = labelOnly ? { name: normalized.name } : edits.presentation
    // 普通模型字段与名称可独立保存，避免覆盖别窗刚保存的路由、模型或凭据。
    const displayOnly = presentation && !activateModelID
    if (displayOnly) {
      record("preflight")
      await savePresentation(ctx, operation, id, presentation)
    } else {
      const { data: merged } = project ?? await readProject()
      record("preflight")
      const credentialError = await commitProviderEdit({
        ctx, id, operation, global: globalConfig, merged: merged ?? {}, provider: normalized,
        apiKey, apiKeyChanged, model: activation.model, label, edits,
      })
      if (credentialError) {
        postError(ctx, requestId, providerID, "connect", credentialError)
        return
      }
    }
    record("commit")
    const current = await refreshConfig(ctx, setCachedConfig)
    record("readback")
    if (!displayOnly && !customProviderConfigurationMatches(current, id)) {
      postError(
        ctx,
        requestId,
        providerID,
        "connect",
        "其他配置覆盖了已保存的地址或鉴权信息，已停止此提供商的请求。请检查项目配置后重新保存。",
      )
      await refreshEditedProviders(ctx)
      return
    }
    void MemoryDebug.append({
      event: "provider.custom.save.end",
      operationId: operation,
      data: { provider: MemoryDebug.hash(id) },
    })
    ctx.postMessage({ type: "providerConnected", requestId, providerID: id })
    await refreshEditedProviders(ctx)
  } catch (error) {
    void MemoryDebug.append({
      event: "provider.custom.save.failed",
      operationId: operation,
      data: { provider: MemoryDebug.hash(id), error: ctx.getErrorMessage(error) },
    })
    postError(ctx, requestId, providerID, "connect", ctx.getErrorMessage(error) || "Failed to save custom provider")
  }
}
