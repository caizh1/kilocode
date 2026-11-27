import { Button } from "@chipmate/chipmate-ui/button"
import { useDialog } from "@chipmate/chipmate-ui/context/dialog"
import { Dialog } from "@chipmate/chipmate-ui/dialog"
import { IconButton } from "@chipmate/chipmate-ui/icon-button"
import { ProviderIcon } from "@chipmate/chipmate-ui/provider-icon"
import { Select } from "@chipmate/chipmate-ui/select"
import { Spinner } from "@chipmate/chipmate-ui/dynamic-spinner"
import { Switch } from "@chipmate/chipmate-ui/switch"
import { TextField } from "@chipmate/chipmate-ui/text-field"
import { showToast } from "@chipmate/chipmate-ui/toast"
import { For, Show, createEffect, createMemo, createSignal, onCleanup, type Component } from "solid-js"
import { createStore, reconcile } from "solid-js/store"
import { activateQuickAutocomplete, shouldActivateQuickAutocomplete } from "../../context/autocomplete-settings"
import { useConfig } from "../../context/config"
import { useLanguage } from "../../context/language"
import { useProvider } from "../../context/provider"
import { useSession } from "../../context/session"
import { useVSCode } from "../../context/vscode"
import type { ExtensionMessage, ProviderAuthState, ProviderConfig } from "../../types/messages"
import { createProviderAction } from "../../utils/provider-action"
import { MASKED_CUSTOM_PROVIDER_KEY, resolveCustomProviderKey } from "../../../../src/shared/custom-provider"
import {
  internalOfflineProviderDefaults,
  isInternalOfflineBuild,
  shouldUseQuickProviderMode,
  type InternalOfflineProviderDefaults,
} from "../../../../src/shared/internal-offline"
import {
  CUSTOM_PROVIDER_PACKAGE,
  isCustomProviderPackage,
  isDeepSeekV41Model,
  type CustomProviderPackage,
} from "../../../../src/shared/provider-model"
import { ModelCard } from "./CustomProviderModelCard"
import {
  isInternalModelHidden,
  partitionInternalModels,
  restoreInternalHiddenModels,
} from "../../utils/internal-model-policy"
import type {
  ChatTemplateArgsValue,
  EnableThinkingValue,
  Modalities,
  Modality,
  ModelEntry,
  OutputEffortValue,
  ReasoningEffortValue,
  ThinkingTypeValue,
  VariantEntry,
} from "./CustomProviderModelCard"
import {
  createAutocompleteModel,
  createReasoningModel,
  hasExtendedModelConfiguration,
  mergeDiscoveredModels,
  resolveQuickModels,
  validateCustomProvider,
} from "./CustomProviderValidation"
import type { FormErrors, FormState, HeaderRow } from "./CustomProviderValidation"
const DEBOUNCE_MS = 500
const SEARCH_DEBOUNCE_MS = 150

const PACKAGE_OPTIONS: Array<{ value: CustomProviderPackage; label: string }> = [
  { value: "@ai-sdk/openai-compatible", label: "OpenAI Compatible" },
  { value: "@ai-sdk/openai", label: "OpenAI Responses" },
  { value: "@ai-sdk/anthropic", label: "Anthropic Messages" },
]

/** Subsequence fuzzy match — "gpt4o" matches "gpt-4o-mini". */
function fuzzy(query: string, target: string) {
  const q = query.toLowerCase()
  const t = target.toLowerCase()
  let qi = 0
  for (let ti = 0; ti < t.length && qi < q.length; ti++) {
    if (t[ti] === q[qi]) qi++
  }
  return qi === q.length
}

type FetchedModel = { id: string; name: string }
type QuickAutocompleteStatusProps = {
  ready: boolean
  title: string
  description: string
}

const QuickAutocompleteStatus: Component<QuickAutocompleteStatusProps> = (props) => (
  <div
    aria-live="polite"
    style={{
      display: "flex",
      "flex-direction": "column",
      gap: "3px",
      padding: "12px",
      border: props.ready
        ? "1px solid color-mix(in srgb, var(--vscode-testing-iconPassed) 38%, transparent)"
        : "1px solid color-mix(in srgb, var(--vscode-editorWarning-foreground) 42%, transparent)",
      "border-radius": "12px",
      background: props.ready
        ? "color-mix(in srgb, var(--vscode-testing-iconPassed) 6%, transparent)"
        : "color-mix(in srgb, var(--vscode-editorWarning-foreground) 7%, transparent)",
    }}
  >
    <span style={{ "font-weight": "600", "overflow-wrap": "anywhere" }}>{props.title}</span>
    <span style={{ "font-size": "var(--chipmate-font-size-11)", color: "var(--text-weak-base)" }}>
      {props.description}
    </span>
  </div>
)

type RawModel = {
  name?: string
  reasoning?: boolean
  modalities?: { input?: unknown; output?: unknown }
  variants?: Record<string, Record<string, unknown>>
}

// Keep this aligned with the CLI provider schema; the UI only exposes image.
const MODES = new Set<Modality>(["text", "audio", "image", "video", "pdf"])

function list(raw: unknown): Modality[] | undefined {
  if (!Array.isArray(raw)) return
  const set = new Set<Modality>()
  raw.forEach((item) => {
    if (typeof item === "string" && MODES.has(item as Modality)) set.add(item as Modality)
  })
  return set.size ? [...set] : undefined
}

function modes(raw: unknown): Modalities {
  if (!raw || typeof raw !== "object") return {}
  const obj = raw as { input?: unknown; output?: unknown }
  const input = list(obj.input)
  const output = list(obj.output)
  return {
    ...(input ? { input } : {}),
    ...(output ? { output } : {}),
  }
}

function parseVariant([name, cfg]: [string, Record<string, unknown>]): VariantEntry {
  return {
    name,
    enableThinking: typeof cfg.enable_thinking === "boolean" ? cfg.enable_thinking : undefined,
    thinking:
      typeof cfg.thinking === "object" && cfg.thinking !== null
        ? ((cfg.thinking as { type?: string }).type as ThinkingTypeValue)
        : undefined,
    splitReasoning: typeof cfg.reasoning_split === "boolean" ? cfg.reasoning_split : undefined,
    reasoningEffort:
      typeof cfg.reasoningEffort === "string" ? (cfg.reasoningEffort as ReasoningEffortValue) : undefined,
    outputEffort: typeof cfg.effort === "string" ? (cfg.effort as OutputEffortValue) : undefined,
    chatTemplateArgs:
      typeof cfg.chat_template_args === "object" && cfg.chat_template_args !== null
        ? ((cfg.chat_template_args as { enable_thinking?: boolean }).enable_thinking as ChatTemplateArgsValue)
        : undefined,
  }
}

function initModels(cfg: ProviderConfig | undefined, placeholder = true): ModelEntry[] {
  const empty = { id: "", name: "", reasoning: false, supportsImages: false, modalities: {}, variants: [] }
  if (!cfg?.models || typeof cfg.models !== "object") return [{ ...empty }]
  const entries = Object.entries(cfg.models)
  if (entries.length === 0) return placeholder ? [{ ...empty }] : []
  return entries.map(([id, model]) => {
    const raw = model as RawModel
    const modalities = modes(raw.modalities)
    const input = modalities.input ?? []
    return {
      id,
      name: raw.name ?? id,
      reasoning:
        raw.reasoning ?? ((cfg.npm ?? CUSTOM_PROVIDER_PACKAGE) === CUSTOM_PROVIDER_PACKAGE && isDeepSeekV41Model(id)),
      supportsImages: input.includes("image"),
      modalities,
      variants: Object.entries(raw.variants ?? {}).map(parseVariant),
    }
  })
}

function initHeaders(cfg: ProviderConfig | undefined): HeaderRow[] {
  const opts = cfg?.options as { headers?: Record<string, string> } | undefined
  const headers = opts?.headers
  if (!headers || typeof headers !== "object") return [{ key: "", value: "" }]
  const entries = Object.entries(headers)
  if (entries.length === 0) return [{ key: "", value: "" }]
  return entries.map(([key, value]) => ({ key, value }))
}

type ExistingProvider = {
  providerID: string
  name: string
  config: ProviderConfig
}

function configuredModelName(model: unknown, modelID: string): string {
  if (!model || typeof model !== "object") return modelID
  const name = (model as { name?: unknown }).name
  return typeof name === "string" ? name : modelID
}

function partitionExistingModels(existing: ExistingProvider | undefined, internal: boolean) {
  const models = (existing?.config.models ?? {}) as Record<string, unknown>
  return partitionInternalModels(
    {
      providerID: existing?.providerID,
      providerName: existing?.name,
      models,
      modelName: configuredModelName,
    },
    internal,
  )
}

function resolveAuth(existing: ExistingProvider | undefined, states: Record<string, ProviderAuthState>) {
  if (!existing || existing.config.env?.length) return
  return states[existing.providerID]
}

function formModels(existing: ExistingProvider | undefined, internal: boolean) {
  if (existing) {
    const visible = partitionExistingModels(existing, internal).visible
    return initModels({ ...existing.config, models: visible }, false)
  }
  return initModels(undefined)
}

function initForm(
  existing: ExistingProvider | undefined,
  auth: ProviderAuthState | undefined,
  defaults: InternalOfflineProviderDefaults | undefined,
  internal: boolean,
): FormState {
  const npm = existing?.config?.npm
  return {
    providerID: existing?.providerID ?? defaults?.providerID ?? "",
    name: existing?.name ?? defaults?.name ?? "",
    npm: isCustomProviderPackage(npm) ? npm : CUSTOM_PROVIDER_PACKAGE,
    baseURL: (existing?.config?.options as { baseURL?: string } | undefined)?.baseURL ?? defaults?.baseURL ?? "",
    apiKey: resolveCustomProviderKey(auth),
    models: formModels(existing, internal),
    headers: initHeaders(existing?.config),
    saving: false,
  }
}

export interface CustomProviderDialogProps {
  onBack?: () => void
  /** When set, the dialog opens in edit mode with pre-filled values. */
  existing?: ExistingProvider
  /** Additional providers must not inherit the fixed internal ChipMate defaults. */
  setupMode?: "primary" | "additional"
  /** Story/test override; production callers use compile-time internal defaults. */
  defaults?: InternalOfflineProviderDefaults
}

const CustomProviderDialog = (props: CustomProviderDialogProps) => {
  const dialog = useDialog()
  const { config, settings } = useConfig()
  const provider = useProvider()
  const session = useSession()
  const language = useLanguage()
  const vscode = useVSCode()
  const action = createProviderAction(vscode)
  onCleanup(action.dispose)

  const internal = isInternalOfflineBuild()
  const editing = () => !!props.existing
  const defaults = props.setupMode === "additional" ? undefined : (props.defaults ?? internalOfflineProviderDefaults())
  const eligible = () =>
    shouldUseQuickProviderMode(defaults, props.existing?.providerID) &&
    !hasExtendedModelConfiguration(props.existing, defaults)
  const [advanced, setAdvanced] = createSignal(!eligible())
  const quick = () => eligible() && !advanced()

  const auth = resolveAuth(props.existing, provider.authStates())
  const hiddenModels = partitionExistingModels(props.existing, internal).hidden
  const initial = initForm(props.existing, auth, defaults, internal)
  const original = structuredClone(initial)
  const [form, setForm] = createStore<FormState>(initial)

  const [errors, setErrors] = createStore<FormErrors>({
    providerID: undefined,
    name: undefined,
    baseURL: undefined,
    apiKey: undefined,
    models: form.models.map((m) => ({ variants: m.variants.map(() => ({})) })),
    headers: form.headers.map(() => ({})),
  })
  const [apiTouched, setApiTouched] = createSignal(false)

  // ── Fetch models state ──────────────────────────────────────────────

  const [fetching, setFetching] = createSignal(false)
  const [fetchError, setFetchError] = createSignal<string>()
  const [fetchedModels, setFetchedModels] = createSignal<FetchedModel[]>()
  const [selected, setSelected] = createSignal<Set<string>>(new Set())
  const [fetchStatus, setFetchStatus] = createSignal<string>()
  const [quickModel, setQuickModel] = createSignal<FetchedModel>()
  const [quickAutocomplete, setQuickAutocomplete] = createSignal<FetchedModel>()
  let modelList: HTMLDivElement | undefined
  const autocompleteStatus = createMemo(() => {
    const model = quickAutocomplete()
    if (!model) {
      return {
        ready: false,
        title: language.t("provider.custom.quick.autocomplete.missing", {
          model: defaults?.autocompleteModelID ?? "",
        }),
        description: language.t("provider.custom.quick.autocomplete.qaOnly"),
      }
    }
    return {
      ready: true,
      title: language.t("provider.custom.quick.autocomplete.ready", { model: model.id }),
      description: shouldActivateQuickAutocomplete(settings())
        ? language.t("provider.custom.quick.autocomplete.enable")
        : language.t("provider.custom.quick.autocomplete.preserve"),
    }
  })

  // Search within fetched models
  const [search, setSearch] = createSignal("")
  const [debouncedSearch, setDebouncedSearch] = createSignal("")

  createEffect(() => {
    const q = search()
    const timer = setTimeout(() => setDebouncedSearch(q), SEARCH_DEBOUNCE_MS)
    onCleanup(() => clearTimeout(timer))
  })

  const filtered = createMemo(() => {
    const models = fetchedModels()
    if (!models) return []
    const q = debouncedSearch()
    if (!q) return models
    return models.filter((m) => fuzzy(q, m.id) || fuzzy(q, m.name))
  })

  // ── Auto-fetch on debounce ──────────────────────────────────────────

  // Dedicated signals for the URL and API key drive the auto-fetch effect.
  // We avoid reading form.baseURL / form.apiKey inside createEffect because
  // SolidJS store proxies track at the property level — any store write
  // (including setForm("models", ...)) invalidates effects that read from
  // the same store, causing unwanted re-runs that wipe the model picker.
  const [fetchPackage, setFetchPackage] = createSignal(form.npm)
  const [fetchURL, setFetchURL] = createSignal(form.baseURL)
  const [fetchKey, setFetchKey] = createSignal("")
  let fetchVersion = 0
  let unsubscribe: (() => void) | undefined
  onCleanup(() => {
    fetchVersion++
    unsubscribe?.()
  })

  createEffect(() => {
    const npm = fetchPackage()
    const url = fetchURL()
    const key = fetchKey()
    void key // subscribe to key changes without using the value here

    // 输入变化立即废弃旧响应，包括清空密钥和改为无效地址的情况。
    fetchVersion++
    unsubscribe?.()
    unsubscribe = undefined
    setFetching(false)
    setFetchedModels(undefined)
    setFetchError(undefined)
    setFetchStatus(undefined)
    setQuickModel(undefined)
    setQuickAutocomplete(undefined)
    setSearch("")
    if (quick()) {
      setForm("models", [])
      setErrors("models", [])
    }

    if (npm === "@ai-sdk/anthropic" || !/^https?:\/\//.test(url.trim())) return
    if (quick() && !key.trim() && (!props.existing || apiTouched())) return

    const version = fetchVersion
    const timer = setTimeout(() => {
      if (version === fetchVersion) doFetch()
    }, DEBOUNCE_MS)
    onCleanup(() => clearTimeout(timer))
  })

  // ── Core fetch logic ────────────────────────────────────────────────

  function doFetch() {
    // Snapshot all values from signals/store before entering async.
    // This avoids reading the store proxy inside callbacks, which could
    // subscribe to unrelated store properties and cause re-render loops.
    const url = fetchURL().trim()
    const raw = fetchKey().trim()
    const env = raw.match(/^\{env:([^}]+)\}$/)?.[1]?.trim()
    const apiKey = raw && !env ? raw : undefined
    // When editing an existing provider with the key field untouched, the
    // webview has no key to send — keys are stripped before provider data
    // reaches it. Send the providerID so the extension can authenticate the
    // fetch with the stored key (#10139). Anything typed into the field
    // (a key or {env:VAR} syntax) takes precedence.
    const providerID = !raw && !apiTouched() && props.existing ? props.existing.providerID : undefined
    const policyProviderID = form.providerID.trim()
    const policyProviderName = form.name.trim()
    const existing = new Set(form.models.map((m) => m.id.trim().toLowerCase()).filter(Boolean))

    const hdrs = form.headers
      .map((h) => ({ key: h.key.trim(), value: h.value.trim() }))
      .filter((h) => !!h.key && !!h.value)
    const headers = hdrs.length > 0 ? Object.fromEntries(hdrs.map((h) => [h.key, h.value])) : undefined

    // Bump version so any in-flight response from a previous fetch is ignored
    fetchVersion++
    const version = fetchVersion
    unsubscribe?.()

    setFetching(true)
    setFetchError(undefined)
    setFetchedModels(undefined)
    setFetchStatus(undefined)
    setSearch("")
    setQuickModel(undefined)
    setQuickAutocomplete(undefined)

    const rid = crypto.randomUUID()

    const unsub = vscode.onMessage((msg: ExtensionMessage) => {
      if (msg.type !== "customProviderModelsFetched") return
      if (!("requestId" in msg) || msg.requestId !== rid) return
      unsub()
      if (unsubscribe === unsub) unsubscribe = undefined

      // Stale response — a newer fetch was triggered while this one was in-flight
      if (version !== fetchVersion) return

      setFetching(false)

      if (msg.error) {
        setFetchError(msg.auth ? language.t("provider.custom.models.fetch.authError") : msg.error)
        return
      }

      const models = (msg.models ?? []).filter(
        (model) =>
          !isInternalModelHidden(
            {
              providerID: policyProviderID,
              providerName: policyProviderName,
              modelID: model.id,
              modelName: model.name,
            },
            internal,
          ),
      )
      if (models.length === 0) {
        setFetchError(language.t("provider.custom.models.fetch.empty"))
        return
      }

      if (quick() && defaults) {
        const resolved = resolveQuickModels(models, defaults.modelID, defaults.autocompleteModelID)
        const model = resolved.exact ?? resolved.candidates[0]
        setQuickAutocomplete(resolved.autocomplete)
        if (model) {
          const qwen = resolved.autocomplete
          const configured = [
            createReasoningModel(model.id, model.name || model.id),
            ...(qwen ? [createAutocompleteModel(qwen.id, qwen.name || qwen.id)] : []),
          ]
          setForm("models", configured)
          setErrors(
            "models",
            configured.map(() => ({ variants: [] })),
          )
          setQuickModel(model)
          setFetchStatus(language.t("provider.custom.quick.models.selected", { model: model.id }))
          if (resolved.candidates.length > 1) {
            setSelected(new Set([model.id]))
            setFetchedModels(resolved.candidates)
          }
          return
        }

        setFetchError(language.t("provider.custom.quick.models.missing"))
        return
      }

      // Filter using the snapshot taken at fetch time (trimmed, case-insensitive)
      const fresh = models.filter((m) => !existing.has(m.id.trim().toLowerCase()))

      if (fresh.length === 0) {
        setFetchStatus(language.t("provider.custom.models.fetch.allExist"))
        return
      }

      // Pre-select all and show the picker
      setSelected(new Set(fresh.map((m) => m.id)))
      setFetchedModels(fresh)
    })
    unsubscribe = unsub

    vscode.postMessage({
      type: "fetchCustomProviderModels",
      requestId: rid,
      baseURL: url,
      apiKey,
      providerID,
      headers,
    })
  }

  // ── Model picker actions ────────────────────────────────────────────

  function toggleModel(id: string) {
    if (quick()) {
      setSelected((value) => (value.has(id) ? new Set<string>() : new Set([id])))
      setQuickModel(undefined)
      return
    }
    const next = new Set(selected())
    if (next.has(id)) next.delete(id)
    else next.add(id)
    setSelected(next)
  }

  function selectAll() {
    const next = new Set(selected())
    for (const m of filtered()) next.add(m.id)
    setSelected(next)
  }

  function deselectAll() {
    const next = new Set(selected())
    for (const m of filtered()) next.delete(m.id)
    setSelected(next)
  }

  function count() {
    return selected().size
  }

  function addSelected() {
    const models = fetchedModels()
    if (!models) return
    const sel = selected()
    const picked = models.filter((m) => sel.has(m.id))
    if (picked.length === 0) return

    if (quick()) {
      const model = picked[0]
      if (!model) return
      const qwen = quickAutocomplete()
      const configured = [
        createReasoningModel(model.id, model.name || model.id),
        ...(qwen ? [createAutocompleteModel(qwen.id, qwen.name || qwen.id)] : []),
      ]
      setForm("models", configured)
      setErrors(
        "models",
        configured.map(() => ({ variants: [] })),
      )
      setQuickModel(model)
      setFetchedModels(undefined)
      setSelected(new Set<string>())
      setFetchStatus(language.t("provider.custom.quick.models.selected", { model: model.id }))
      return
    }

    const result = mergeDiscoveredModels(form.models, picked, form.npm)
    const merged = result.models
    const toAdd = result.added

    if (toAdd.length > 0) {
      setForm("models", reconcile(merged))
      setErrors("models", reconcile(merged.map((m) => ({ variants: m.variants.map(() => ({})) }))))
      queueMicrotask(() => modelList?.scrollIntoView({ behavior: "smooth", block: "start" }))
    }

    // Keep the picker open with the un-picked models so the user can keep adding.
    // Remove every selected model, including ones skipped as duplicates, so the
    // user isn't re-prompted to add them. Only close when nothing is left.
    const pickedIds = new Set(picked.map((m) => m.id))
    const remaining = models.filter((m) => !pickedIds.has(m.id))

    if (toAdd.length > 0) {
      // Count only models actually added, not duplicates that were skipped.
      setFetchStatus(language.t("provider.custom.models.fetch.added", { count: String(toAdd.length) }))
    } else if (remaining.length === 0) {
      // Nothing added and nothing left in the picker; every fetched model exists.
      setFetchStatus(language.t("provider.custom.models.fetch.allExist"))
    } else {
      // The selected models already existed but other fetched models remain;
      // avoid implying everything was added. Dropping them from the picker is
      // the feedback. Clear any stale status from a prior add.
      setFetchStatus(undefined)
    }

    if (remaining.length === 0) {
      setFetchedModels(undefined)
      setSearch("")
    } else {
      setFetchedModels(remaining)
      setSelected(new Set<string>())
    }
  }

  function cancelFetch() {
    setFetchedModels(undefined)
    setSearch("")
  }

  // ── Form helpers ────────────────────────────────────────────────────

  function goBack() {
    if (props.onBack) {
      props.onBack()
      return
    }
    dialog.close()
  }

  function addModel() {
    setForm("models", (v) => [
      ...v,
      { id: "", name: "", reasoning: false, supportsImages: false, modalities: {}, variants: [] },
    ])
    setErrors("models", (v) => [...v, { variants: [] }])
  }

  function removeModel(index: number) {
    if (form.models.length <= 1) return
    setForm("models", (v) => v.filter((_, i) => i !== index))
    setErrors("models", (v) => v.filter((_, i) => i !== index))
  }

  function addHeader() {
    setForm("headers", (v) => [...v, { key: "", value: "" }])
    setErrors("headers", (v) => [...v, {}])
  }

  function removeHeader(index: number) {
    if (form.headers.length <= 1) {
      setForm("headers", [{ key: "", value: "" }])
      setErrors("headers", [{}])
      return
    }
    setForm("headers", (v) => v.filter((_, i) => i !== index))
    setErrors("headers", (v) => v.filter((_, i) => i !== index))
  }

  function addVariant(mi: number) {
    const blank: VariantEntry = {
      name: "",
      enableThinking: undefined,
      thinking: undefined,
      splitReasoning: undefined,
      reasoningEffort: undefined,
      outputEffort: undefined,
      chatTemplateArgs: undefined,
    }
    setForm("models", mi, "variants", (v) => [...v, blank])
    setErrors("models", mi, "variants", (v) => [...(v ?? []), {}])
  }

  function removeVariant(mi: number, vi: number) {
    setForm("models", mi, "variants", (v) => v.filter((_, i) => i !== vi))
    setErrors("models", mi, "variants", (v) => (v ?? []).filter((_, i) => i !== vi))
  }

  function validate(value = form, keyChanged = apiTouched()) {
    return validateCustomProvider({
      form: value,
      t: language.t,
      editing: editing(),
      disabledProviders: config().disabled_providers ?? [],
      existingProviderIDs: new Set(Object.keys(provider.providers())),
      existingEnv: props.existing?.config?.env,
      existingBaseURL: (props.existing?.config?.options as { baseURL?: string } | undefined)?.baseURL,
      existingHasCredential: auth === "api" || !!props.existing?.config?.env?.length,
      apiKeyChanged: keyChanged,
    })
  }

  function save(e: SubmitEvent) {
    e.preventDefault()
    if (form.saving) return
    if (quick() && !quickModel()) return

    const checked = validate()
    setErrors(reconcile(checked.errors))
    const result = checked.result
    if (!result) return
    const active = quick() ? quickModel() : undefined
    const autocomplete = quick() ? quickAutocomplete() : undefined
    const savedConfig = {
      ...result.config,
      models: restoreInternalHiddenModels(result.config.models, hiddenModels),
    }
    const before = editing() ? validate(original, false).result?.config : undefined
    const label = before && before.name === result.name ? "unchanged" :
      before && !active && !apiTouched() &&
      JSON.stringify({ ...before, name: result.name }) === JSON.stringify(result.config) ? "only" : undefined

    setForm("saving", true)

    action.send(
      {
        type: "saveCustomProvider",
        providerID: result.providerID,
        config: savedConfig,
        apiKey: apiTouched() ? result.key : undefined,
        apiKeyChanged: apiTouched(),
        label,
        ...(before ? { baseline: { ...before, models: restoreInternalHiddenModels(before.models, hiddenModels) } } : {}),
        ...(active ? { activateModelID: active.id } : {}),
      },
      {
        onConnected: () => {
          const model = active
          if (model && defaults) {
            session.selectModel(result.providerID, model.id)
            session.selectVariant(defaults.variant)
          }

          const complete = () => {
            setForm("saving", false)
            dialog.close()
            showToast({
              variant: "success",
              icon: "circle-check",
              title: language.t("provider.connect.toast.connected.title", { provider: result.name }),
              description: language.t("provider.connect.toast.connected.description", { provider: result.name }),
            })
          }

          if (!active || !defaults) {
            complete()
            return
          }
          if (!autocomplete) {
            setForm("saving", false)
            dialog.close()
            showToast({
              title: language.t("provider.custom.quick.autocomplete.missingToast.title"),
              description: language.t("provider.custom.quick.autocomplete.missingToast.description"),
            })
            return
          }
          void activateQuickAutocomplete(vscode, {
            providerID: result.providerID,
            modelID: autocomplete.id,
          }).then(complete, (error) => {
            setForm("saving", false)
            dialog.close()
            showToast({
              title: language.t("provider.custom.quick.autocomplete.failedToast.title"),
              description: language.t("provider.custom.quick.autocomplete.failedToast.description", {
                error: error instanceof Error ? error.message : String(error),
              }),
            })
          })
        },
        onError: (message) => {
          setForm("saving", false)
          showToast({ title: language.t("common.requestFailed"), description: message.message })
        },
      },
    )
  }

  // ── Render ──────────────────────────────────────────────────────────

  return (
    <Dialog
      title={
        <IconButton
          tabIndex={-1}
          icon="arrow-left"
          variant="ghost"
          onClick={goBack}
          aria-label={language.t("common.goBack")}
        />
      }
      transition
    >
      <div
        style={{
          display: "flex",
          "flex-direction": "column",
          gap: "24px",
          padding: "0 10px 12px 10px",
          "overflow-y": "auto",
          "max-height": quick() ? "78vh" : "60vh",
        }}
      >
        <div style={{ padding: "0 10px", display: "flex", gap: "16px", "align-items": "center" }}>
          <ProviderIcon id="synthetic" width={20} height={20} />
          <div
            style={{
              "font-size": "var(--chipmate-font-size-16)",
              "font-weight": "500",
              color: "var(--vscode-foreground)",
            }}
          >
            {editing() ? language.t("provider.custom.edit.title") : language.t("provider.custom.title")}
          </div>
        </div>

        <form
          onSubmit={save}
          style={{ padding: "0 10px 24px 10px", display: "flex", "flex-direction": "column", gap: "24px" }}
        >
          <Show when={!quick()}>
            <>
              <div style={{ "font-size": "var(--chipmate-font-size-14)", color: "var(--text-base)" }}>
                {language.t("provider.custom.description.prefix")}
                {language.t("provider.custom.description.link")}
                {language.t("provider.custom.description.suffix")}
              </div>

              <div style={{ display: "flex", "flex-direction": "column", gap: "16px" }}>
                <TextField
                  autofocus={!editing()}
                  label={language.t("provider.custom.field.providerID.label")}
                  placeholder={language.t("provider.custom.field.providerID.placeholder")}
                  description={language.t("provider.custom.field.providerID.description")}
                  value={form.providerID}
                  onChange={(v) => setForm("providerID", v)}
                  validationState={errors.providerID ? "invalid" : undefined}
                  error={errors.providerID}
                  disabled={editing()}
                />
                <TextField
                  label={language.t("provider.custom.field.name.label")}
                  placeholder={language.t("provider.custom.field.name.placeholder")}
                  value={form.name}
                  onChange={(v) => setForm("name", v)}
                  validationState={errors.name ? "invalid" : undefined}
                  error={errors.name}
                />
                <div style={{ display: "flex", "flex-direction": "column", gap: "4px" }}>
                  <label
                    style={{
                      "font-size": "var(--chipmate-font-size-12)",
                      "font-weight": "500",
                      color: "var(--text-weak-base)",
                    }}
                  >
                    {language.t("provider.custom.field.package.label")}
                  </label>
                  <Select
                    options={PACKAGE_OPTIONS}
                    current={PACKAGE_OPTIONS.find((option) => option.value === form.npm)}
                    value={(option) => option.value}
                    label={(option) => option.label}
                    onSelect={(option) => {
                      if (!option) return
                      setForm("npm", option.value)
                      setFetchPackage(option.value)
                    }}
                    variant="secondary"
                    triggerVariant="settings"
                  />
                </div>
                <TextField
                  label={language.t("provider.custom.field.baseURL.label")}
                  placeholder={language.t("provider.custom.field.baseURL.placeholder")}
                  value={form.baseURL}
                  onChange={(v) => {
                    setForm("baseURL", v)
                    setFetchURL(v)
                  }}
                  validationState={errors.baseURL ? "invalid" : undefined}
                  error={errors.baseURL}
                />
                <TextField
                  type="password"
                  label={language.t("provider.custom.field.apiKey.label")}
                  placeholder={language.t("provider.custom.field.apiKey.placeholder")}
                  description={language.t("provider.custom.field.apiKey.description")}
                  value={form.apiKey}
                  onChange={(v) => {
                    const key = !apiTouched() && form.apiKey === MASKED_CUSTOM_PROVIDER_KEY ? v.replace(/^\*+/, "") : v
                    setApiTouched(true)
                    setForm("apiKey", key)
                    setFetchKey(key)
                  }}
                  validationState={errors.apiKey ? "invalid" : undefined}
                  error={errors.apiKey}
                />
              </div>

              {/* Models */}
              <div ref={modelList} style={{ display: "flex", "flex-direction": "column", gap: "12px" }}>
                <div style={{ display: "flex", "align-items": "center", gap: "8px" }}>
                  <label
                    style={{
                      "font-size": "var(--chipmate-font-size-12)",
                      "font-weight": "500",
                      color: "var(--text-weak-base)",
                    }}
                  >
                    {language.t("provider.custom.models.label")}
                  </label>
                  <Show when={fetching()}>
                    <Spinner style={{ width: "12px", height: "12px" }} />
                  </Show>
                </div>
                <For each={form.models}>
                  {(m, i) => (
                    <ModelCard
                      m={m}
                      i={i}
                      errors={errors.models[i()] ?? {}}
                      t={language.t}
                      canRemove={form.models.length > 1}
                      onChangeId={(v) => setForm("models", i(), "id", v)}
                      onChangeName={(v) => setForm("models", i(), "name", v)}
                      onChangeReasoning={(v) => setForm("models", i(), "reasoning", v)}
                      onChangeSupportsImages={(v) => setForm("models", i(), "supportsImages", v)}
                      onRemove={() => removeModel(i())}
                      onAddVariant={() => addVariant(i())}
                      onRemoveVariant={(vi) => removeVariant(i(), vi)}
                      onChangeVariantName={(vi, val) => setForm("models", i(), "variants", vi, "name", val)}
                      onChangeVariantEnableThinking={(vi, val) =>
                        setForm("models", i(), "variants", vi, "enableThinking", val)
                      }
                      onChangeVariantThinking={(vi, val) => setForm("models", i(), "variants", vi, "thinking", val)}
                      onChangeVariantSplitReasoning={(vi, val) =>
                        setForm("models", i(), "variants", vi, "splitReasoning", val)
                      }
                      onChangeVariantReasoningEffort={(vi, val) =>
                        setForm("models", i(), "variants", vi, "reasoningEffort", val)
                      }
                      onChangeVariantOutputEffort={(vi, val) =>
                        setForm("models", i(), "variants", vi, "outputEffort", val)
                      }
                      onChangeVariantChatTemplateArgs={(vi, val) =>
                        setForm("models", i(), "variants", vi, "chatTemplateArgs", val)
                      }
                    />
                  )}
                </For>
                <Button type="button" size="small" variant="ghost" icon="plus-small" onClick={addModel}>
                  {language.t("provider.custom.models.add")}
                </Button>

                {/* Fetch error */}
                <Show when={fetchError()}>
                  {(err) => (
                    <span
                      style={{
                        "font-size": "var(--chipmate-font-size-12)",
                        color: "var(--vscode-errorForeground, #f14c4c)",
                      }}
                    >
                      {err()}
                    </span>
                  )}
                </Show>

                {/* Fetch status (success/info messages) */}
                <Show when={!fetchError() && fetchStatus()}>
                  {(status) => (
                    <span
                      style={{
                        "font-size": "var(--chipmate-font-size-12)",
                        color: "var(--text-weak-base, var(--vscode-descriptionForeground))",
                      }}
                    >
                      {status()}
                    </span>
                  )}
                </Show>

                {/* Model selection picker */}
                <Show when={fetchedModels()}>
                  {(models) => (
                    <div
                      style={{
                        border: "1px solid var(--border-weak-base, var(--vscode-panel-border))",
                        "border-radius": "6px",
                        padding: "12px",
                        display: "flex",
                        "flex-direction": "column",
                        gap: "8px",
                      }}
                    >
                      {/* Header with count + toggle */}
                      <div
                        style={{
                          display: "flex",
                          "justify-content": "space-between",
                          "align-items": "center",
                        }}
                      >
                        <span
                          style={{
                            "font-size": "var(--chipmate-font-size-12)",
                            "font-weight": "500",
                            color: "var(--text-weak-base)",
                          }}
                        >
                          <Show
                            when={debouncedSearch()}
                            fallback={language.t("provider.custom.models.fetch.found", {
                              count: String(models().length),
                            })}
                          >
                            {language.t("provider.custom.models.fetch.showing", {
                              shown: String(filtered().length),
                              total: String(models().length),
                            })}
                          </Show>
                        </span>
                        <div style={{ display: "flex", gap: "8px" }}>
                          <Button type="button" size="small" variant="ghost" onClick={selectAll}>
                            {language.t("provider.custom.models.fetch.selectAll")}
                          </Button>
                          <Button type="button" size="small" variant="ghost" onClick={deselectAll}>
                            {language.t("provider.custom.models.fetch.deselectAll")}
                          </Button>
                        </div>
                      </div>

                      {/* Search */}
                      <Show when={models().length > 10}>
                        <TextField
                          label={language.t("provider.custom.models.fetch.search")}
                          hideLabel
                          placeholder={language.t("provider.custom.models.fetch.search")}
                          value={search()}
                          onChange={setSearch}
                        />
                      </Show>

                      {/* Model list */}
                      <div
                        style={{
                          "max-height": "200px",
                          "overflow-y": "auto",
                          display: "flex",
                          "flex-direction": "column",
                          gap: "2px",
                        }}
                      >
                        <For each={filtered()}>
                          {(m) => (
                            <label
                              style={{
                                display: "flex",
                                "align-items": "center",
                                gap: "8px",
                                padding: "4px 2px",
                                cursor: "pointer",
                                "font-size": "var(--chipmate-font-size-13)",
                                color: "var(--text-base, var(--vscode-foreground))",
                              }}
                            >
                              <input
                                type="checkbox"
                                checked={selected().has(m.id)}
                                onChange={() => toggleModel(m.id)}
                                style={{ cursor: "pointer" }}
                              />
                              {m.id}
                            </label>
                          )}
                        </For>
                      </div>

                      {/* Actions */}
                      <div style={{ display: "flex", gap: "8px", "margin-top": "4px" }}>
                        <Button
                          type="button"
                          size="small"
                          variant="primary"
                          onClick={addSelected}
                          disabled={count() === 0}
                        >
                          {language.t("provider.custom.models.fetch.add", { count: String(count()) })}
                        </Button>
                        <Button type="button" size="small" variant="ghost" onClick={cancelFetch}>
                          {language.t("common.cancel")}
                        </Button>
                      </div>
                    </div>
                  )}
                </Show>
              </div>

              {/* Headers */}
              <div style={{ display: "flex", "flex-direction": "column", gap: "12px" }}>
                <label
                  style={{
                    "font-size": "var(--chipmate-font-size-12)",
                    "font-weight": "500",
                    color: "var(--text-weak-base)",
                  }}
                >
                  {language.t("provider.custom.headers.label")}
                </label>
                <For each={form.headers}>
                  {(h, i) => (
                    <div style={{ display: "flex", gap: "8px", "align-items": "start" }}>
                      <div style={{ flex: 1 }}>
                        <TextField
                          label={language.t("provider.custom.headers.key.label")}
                          hideLabel
                          placeholder={language.t("provider.custom.headers.key.placeholder")}
                          value={h.key}
                          onChange={(v) => setForm("headers", i(), "key", v)}
                          validationState={errors.headers[i()]?.key ? "invalid" : undefined}
                          error={errors.headers[i()]?.key}
                        />
                      </div>
                      <div style={{ flex: 1 }}>
                        <TextField
                          label={language.t("provider.custom.headers.value.label")}
                          hideLabel
                          placeholder={language.t("provider.custom.headers.value.placeholder")}
                          value={h.value}
                          onChange={(v) => setForm("headers", i(), "value", v)}
                          validationState={errors.headers[i()]?.value ? "invalid" : undefined}
                          error={errors.headers[i()]?.value}
                        />
                      </div>
                      <IconButton
                        type="button"
                        icon="trash"
                        variant="ghost"
                        onClick={() => removeHeader(i())}
                        disabled={form.headers.length <= 1 && !h.key && !h.value}
                        aria-label={language.t("provider.custom.headers.remove")}
                        style={{ "margin-top": "6px" }}
                      />
                    </div>
                  )}
                </For>
                <Button type="button" size="small" variant="ghost" icon="plus-small" onClick={addHeader}>
                  {language.t("provider.custom.headers.add")}
                </Button>
              </div>
            </>
          </Show>

          <Show when={quick()}>
            <div
              style={{
                display: "flex",
                "flex-direction": "column",
                gap: "18px",
                padding: "18px",
                border: "1px solid var(--border-weak-base, var(--vscode-panel-border))",
                "border-radius": "16px",
                background: "color-mix(in srgb, var(--vscode-editor-background) 82%, transparent)",
                "box-shadow": "inset 0 1px 0 color-mix(in srgb, var(--vscode-foreground) 12%, transparent)",
              }}
            >
              <div style={{ display: "flex", "flex-direction": "column", gap: "6px" }}>
                <strong style={{ "font-size": "var(--chipmate-font-size-16)", color: "var(--vscode-foreground)" }}>
                  {language.t("provider.custom.quick.title")}
                </strong>
                <span style={{ "font-size": "var(--chipmate-font-size-13)", color: "var(--text-weak-base)" }}>
                  {language.t("provider.custom.quick.description")}
                </span>
              </div>

              <TextField
                autofocus
                type="password"
                label={language.t("provider.custom.field.apiKey.label")}
                placeholder={language.t("provider.custom.field.apiKey.placeholder")}
                value={form.apiKey}
                onChange={(v) => {
                  const key = !apiTouched() && form.apiKey === MASKED_CUSTOM_PROVIDER_KEY ? v.replace(/^\*+/, "") : v
                  setApiTouched(true)
                  setForm("apiKey", key)
                  setFetchKey(key)
                }}
                validationState={errors.apiKey ? "invalid" : undefined}
                error={errors.apiKey}
              />

              <div
                aria-live="polite"
                style={{
                  display: "flex",
                  "align-items": "center",
                  gap: "8px",
                  "min-width": "0",
                  "font-size": "var(--chipmate-font-size-12)",
                  color: fetchError()
                    ? "var(--vscode-errorForeground, #f14c4c)"
                    : "var(--text-weak-base, var(--vscode-descriptionForeground))",
                }}
              >
                <Show when={fetching()}>
                  <Spinner style={{ width: "12px", height: "12px", "flex-shrink": 0 }} />
                </Show>
                <span style={{ "overflow-wrap": "anywhere" }}>
                  {fetching()
                    ? language.t("provider.custom.models.fetching")
                    : (fetchError() ?? fetchStatus() ?? language.t("provider.custom.quick.models.waiting"))}
                </span>
              </div>

              <Show when={fetchedModels()}>
                {(models) => (
                  <div style={{ display: "flex", "flex-direction": "column", gap: "8px" }}>
                    <For each={models()}>
                      {(model) => (
                        <label
                          style={{
                            display: "flex",
                            "align-items": "center",
                            gap: "8px",
                            padding: "8px 10px",
                            border: "1px solid var(--border-weak-base, var(--vscode-panel-border))",
                            "border-radius": "10px",
                            cursor: "pointer",
                            "min-width": "0",
                          }}
                        >
                          <input
                            type="radio"
                            name="chipmate-model"
                            checked={selected().has(model.id)}
                            onChange={() => toggleModel(model.id)}
                          />
                          <span style={{ "overflow-wrap": "anywhere", "min-width": "0" }}>{model.id}</span>
                        </label>
                      )}
                    </For>
                    <Button
                      type="button"
                      size="small"
                      variant="secondary"
                      onClick={addSelected}
                      disabled={count() !== 1}
                    >
                      {language.t("provider.custom.quick.models.confirm")}
                    </Button>
                  </div>
                )}
              </Show>

              <Show when={quickModel()}>
                {(model) => (
                  <div
                    style={{
                      display: "grid",
                      "grid-template-columns": "minmax(0, 1fr) auto",
                      gap: "12px",
                      "align-items": "center",
                      padding: "12px",
                      border: "1px solid color-mix(in srgb, var(--vscode-testing-iconPassed) 45%, transparent)",
                      "border-radius": "12px",
                      background: "color-mix(in srgb, var(--vscode-testing-iconPassed) 7%, transparent)",
                    }}
                  >
                    <div style={{ display: "flex", "flex-direction": "column", gap: "3px", "min-width": "0" }}>
                      <span style={{ "font-weight": "600", "overflow-wrap": "anywhere" }}>{model().name}</span>
                      <span
                        style={{
                          "font-size": "var(--chipmate-font-size-11)",
                          color: "var(--text-weak-base)",
                          "overflow-wrap": "anywhere",
                        }}
                      >
                        {model().id}
                      </span>
                    </div>
                    <span style={{ color: "var(--vscode-testing-iconPassed)", "font-weight": "600" }}>
                      {language.t("provider.custom.quick.models.ready")}
                    </span>
                  </div>
                )}
              </Show>

              <Show when={quickModel()}>
                <QuickAutocompleteStatus {...autocompleteStatus()} />
              </Show>

              <div
                style={{
                  display: "flex",
                  "align-items": "center",
                  "justify-content": "space-between",
                  gap: "12px",
                  "flex-wrap": "wrap",
                  padding: "4px 2px",
                }}
              >
                <div style={{ display: "flex", "flex-direction": "column", gap: "2px" }}>
                  <span style={{ "font-weight": "500" }}>{language.t("provider.custom.quick.reasoning.title")}</span>
                  <span style={{ "font-size": "var(--chipmate-font-size-11)", color: "var(--text-weak-base)" }}>
                    {language.t("provider.custom.quick.reasoning.description")}
                  </span>
                </div>
                <Switch checked disabled hideLabel>
                  {language.t("provider.custom.quick.reasoning.title")}
                </Switch>
              </div>

              <Button type="button" size="small" variant="ghost" icon="settings-gear" onClick={() => setAdvanced(true)}>
                {language.t("provider.custom.quick.advanced")}
              </Button>
            </div>
          </Show>

          <Button type="submit" size="large" variant="primary" disabled={form.saving || (quick() && !quickModel())}>
            {form.saving
              ? language.t("common.saving")
              : quick()
                ? language.t("provider.custom.quick.save")
                : language.t("common.submit")}
          </Button>
        </form>
      </div>
    </Dialog>
  )
}

export default CustomProviderDialog
