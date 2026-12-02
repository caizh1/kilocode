/**
 * ModelSelector component
 * Popover-based selector for choosing a provider/model in the chat prompt area.
 * Uses chipmate-ui Popover component (Phase 4.5 of UI implementation plan).
 *
 * ModelSelectorBase — reusable core that accepts value/onSelect props.
 * ModelSelector    — thin wrapper wired to session context for chat usage.
 */

import {
  createSignal,
  createMemo,
  createEffect,
  createUniqueId,
  onCleanup,
  Show,
  lazy,
  Suspense,
  createSelector,
  useContext,
  untrack,
} from "solid-js"
import type { Accessor, Component } from "solid-js"
import { Virtualizer, type VirtualizerHandle } from "virtua/solid"
import { PopupSelector } from "./PopupSelector"
import { ComposerEffort, type ComposerVariants } from "./ComposerEffort"
import { thinkingVariantLabel } from "./ThinkingSelector"
import { Button } from "@chipmate/chipmate-ui/button"
import { IconButton } from "@chipmate/chipmate-ui/icon-button"
import { Tag } from "@chipmate/chipmate-ui/tag"
import { Icon } from "@chipmate/chipmate-ui/icon"
import { Tooltip } from "@chipmate/chipmate-ui/tooltip"
import { useDialog } from "@chipmate/chipmate-ui/context/dialog"
import { useProvider } from "../../context/provider"
import type { EnrichedModel } from "../../context/provider"
import { useConfig } from "../../context/config"
import { useSession, SessionContext } from "../../context/session"
import { useLanguage } from "../../context/language"
import { useVSCode } from "../../context/vscode"
import type { ModelSelection } from "../../types/messages"
import { isEnterKeyCommitNotIme } from "../../utils/ime-enter"
import {
  CHIPMATE_GATEWAY_ID,
  isSmall,
  providerSortKey,
  isFree,
  isDataCollectedModel,
  hasByok,
  isAuto,
  freeDataLabel,
  autoSummary,
  buildTriggerLabel,
  sanitizeName,
} from "./model-selector-utils"
import { ModelPreview } from "./ModelPreview"
import { searchMatch } from "../../utils/search-match"
import { isInternalModelHidden } from "../../utils/internal-model-policy"
import { isCustomProviderPackage } from "../../../../src/shared/provider-model"
import { internalOfflineProviderDefaults } from "../../../../src/shared/internal-offline"

const CustomProviderDialog = lazy(() => import("../settings/CustomProviderDialog"))

// ---------------------------------------------------------------------------
// Row / group key helpers — single source of truth for key formatting
// ---------------------------------------------------------------------------

const CLEAR_KEY = "clear"
const FAVORITES_KEY = "favorites"
const AUTO_KEY = "auto"
const RECOMMENDED_KEY = "recommended"

function modelKey(providerID: string, modelID: string) {
  return `${providerID}/${modelID}`
}

function rowKey(kind: "model" | "favorite", providerID: string, modelID: string) {
  return `${kind}:${providerID}/${modelID}`
}

function groupKey(key: string) {
  return `group:${key}`
}

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

interface ModelRow {
  key: string
  kind: "clear" | "favorite" | "model"
  model?: EnrichedModel
}

interface ModelGroup {
  key: string
  label: string
  rows: ModelRow[]
}

interface ModelNode {
  key: string
  kind: "group" | "row"
  group?: ModelGroup
  row?: ModelRow
}

interface ScrollAnchor {
  key: string
  // Virtual content offset of the anchored row before the list mutates.
  // Works even when the row is scrolled out of the mounted window.
  offset: number | undefined
  scroll: number
}

// ---------------------------------------------------------------------------
// Reusable base component
// ---------------------------------------------------------------------------

export interface ModelSelectorBaseProps {
  /** 主输入框在同一浮层内切换档位和模型名单。 */
  composer?: ComposerVariants
  resetOverride?: () => void
  /** Current selection (null = nothing selected) */
  value: ModelSelection | null
  /** Called when the user picks a model */
  onSelect: (providerID: string, modelID: string) => void
  /** Called after a pick closes the popover */
  onPick?: () => void
  /** Called after Escape closes the popover without picking */
  onCancel?: () => void
  /** Popover placement — defaults to "top-start" */
  placement?: "top-start" | "bottom-start" | "bottom-end" | "top-end"
  /** Allow clearing the selection (shows a "Not set" option) */
  allowClear?: boolean
  /** Label shown for the clear option */
  clearLabel?: string
  /** Label shown when no model is selected without enabling a clear option. */
  emptyLabel?: string
  /** Include the chipmate-auto/small model in the list — defaults to false */
  includeAutoSmall?: boolean
  /** Override the provider catalog for constrained selectors. */
  models?: EnrichedModel[]
  /** Show favorites group and favorite buttons — defaults to true. */
  favorites?: boolean
  /** Delay outside dismissal while the popover opens inside a dialog. */
  deferDismiss?: boolean
  /** Render inline instead of through a portal when nested in a dialog. */
  portal?: boolean
  /** Accessible purpose of this model setting or selector. */
  label?: string
  /** Additional accessible context for this model setting. */
  description?: string
  /** Apply the prompt's custom-provider-only default group policy. */
  customProviderOnly?: boolean
  /** Configured custom provider IDs. Undefined while provider config is loading. */
  customProviderIDs?: readonly string[]
  /** Disable opening the selector while a host-owned transition is in progress. */
  disabled?: boolean
  /** Include the provider name in the trigger label for settings that choose across providers. */
  showProviderName?: boolean
  hideProviderInTrigger?: boolean
  /** Show a compact connected status indicator inside the trigger. */
  showConnectionStatus?: boolean
  /** Return a user-facing reason when a catalog item must remain visible but cannot be selected. */
  disabledModelReason?: (providerID: string, modelID: string) => string | undefined
  /** Optional action for a disabled item, such as opening Provider settings. */
  onDisabledModelSelect?: (providerID: string, modelID: string) => void
}

export const ModelSelectorBase: Component<ModelSelectorBaseProps> = (props) => {
  const { providers, connected, models, findModel } = useProvider()
  const language = useLanguage()
  const vscode = useVSCode()
  const dialog = useDialog()
  // Session context is optional — ModelSelectorBase is also used in Settings
  // where SessionProvider may not be mounted.
  const session = useContext(SessionContext)
  const uid = createUniqueId()
  const listID = `${uid}-models`
  const previewID = `${uid}-preview`
  const descriptionID = `${uid}-description`
  const optionID = (key: string) => `${uid}-option-${encodeURIComponent(key)}`
  const allowed = (model: EnrichedModel) =>
    !isInternalModelHidden({
      providerID: model.providerID,
      providerName: model.providerName,
      modelID: model.id,
      modelName: model.name,
    })
  const selection = createMemo(() => {
    const value = props.value
    if (!value) return null
    const provider = providers()[value.providerID]
    const model = provider?.models[value.modelID]
    const supplied = props.models?.find((item) => item.providerID === value.providerID && item.id === value.modelID)
    if (
      isInternalModelHidden({
        providerID: value.providerID,
        providerName: supplied?.providerName ?? provider?.name,
        modelID: value.modelID,
        modelName: supplied?.name ?? model?.name,
      })
    )
      return null
    return value
  })
  const activeModel = createMemo(() => {
    const value = selection()
    const items = props.models
    if (items) return items.find((m) => m.providerID === value?.providerID && m.id === value?.modelID && allowed(m))
    const model = findModel(value)
    return model && allowed(model) ? model : undefined
  })

  const [open, setOpen] = createSignal(false)
  const [page, setPage] = createSignal<"models" | "effort">("models")
  const supportsEffort = () => (props.composer?.list().length ?? 0) > 1
  const effortPage = () => page() === "effort" && supportsEffort()
  const effortLabel = () => {
    const value = props.composer?.current()
    return value ? thinkingVariantLabel(value, language.t("prompt.thinking.variant.none")) : ""
  }
  function changeOpen(next: boolean) {
    if (next) {
      setComposerDetails(false)
      setPage(supportsEffort() ? "effort" : "models")
    }
    setOpen(next)
  }
  function showEffort() {
    setPage("effort")
  }
  let previousScope = props.composer?.scope()
  createEffect(() => {
    const scope = props.composer?.scope()
    if (scope === previousScope) return
    previousScope = scope
    setOpen(false)
  })
  const [composerDetails, setComposerDetails] = createSignal(false)
  const expanded = () => (props.composer ? composerDetails() : vscode.getModelSelectorExpanded())
  const setExpanded = (value: boolean) => {
    if (props.composer) setComposerDetails(value)
    else vscode.setModelSelectorExpanded(value)
  }
  const [search, setSearch] = createSignal("")
  const [debouncedSearch, setDebouncedSearch] = createSignal("")
  const [selectedKey, setSelectedKey] = createSignal(CLEAR_KEY)
  const [browsing, setBrowsing] = createSignal(false)
  const [navigating, setNavigating] = createSignal(false)
  const [preActiveKey, setPreActiveKey] = createSignal<string | null>(null)
  const [previewKey, setPreviewKey] = createSignal<string | null>(null)
  const [previewHeight, setPreviewHeight] = createSignal(500)
  // Per-group collapse state. Not persisted; the reusable base starts open,
  // while the prompt policy seeds configured custom providers once.
  const [collapsed, setCollapsed] = createSignal<Set<string>>(new Set())
  const [seeded, setSeeded] = createSignal(false)
  // Snapshot of the active model key captured when the popover opens.
  // Used to reorder favorites so the current model appears first — but only
  // based on the state at open-time, not reactively, to avoid list jumps
  // when the user picks a different model while the popover is still open.
  const [openSnapshot, setOpenSnapshot] = createSignal<string | null>(null)

  let searchRef: HTMLInputElement | undefined
  let searchWrapperRef: HTMLDivElement | undefined
  let splitterRef: HTMLDivElement | undefined
  let listRef: HTMLDivElement | undefined
  let bodyRef: HTMLDivElement | undefined
  let previewTimer: ReturnType<typeof setTimeout> | undefined
  const [virtualizer, setVirtualizer] = createSignal<VirtualizerHandle>()
  const [pointer, setPointer] = createSignal(true)

  function onSplitterMouseDown(e: MouseEvent) {
    e.preventDefault()
    const startY = e.clientY
    const startH = previewHeight()
    const body = bodyRef

    function onMove(e: MouseEvent) {
      if (!body) return
      const delta = e.clientY - startY
      // Subtract fixed chrome (search wrapper + splitter) so the list always
      // retains at least 80px, rather than the preview consuming that space.
      const chrome = (searchWrapperRef?.offsetHeight ?? 0) + (splitterRef?.offsetHeight ?? 0)
      const max = body.offsetHeight - chrome - 80
      setPreviewHeight(Math.max(80, Math.min(max, startH + delta)))
    }

    function onUp() {
      window.removeEventListener("mousemove", onMove)
      window.removeEventListener("mouseup", onUp)
    }

    window.addEventListener("mousemove", onMove)
    window.addEventListener("mouseup", onUp)
  }

  // Only show models from ChipMate Gateway or connected providers.
  // chipmate-auto/small is excluded unless includeAutoSmall is explicitly true.
  const visibleModels = createMemo(() => {
    const visible = (props.models ?? models()).filter(allowed)
    if (props.models) return visible
    const c = connected()
    return visible.filter((m) => {
      if (!props.includeAutoSmall && isSmall(m)) return false
      return m.providerID === CHIPMATE_GATEWAY_ID || c.includes(m.providerID)
    })
  })

  const hasProviders = () => visibleModels().length > 0
  const setup = () =>
    props.customProviderOnly === true && props.customProviderIDs !== undefined && props.customProviderIDs.length === 0
  const canOpen = () => !props.disabled && (hasProviders() || setup() || ((props.allowClear ?? false) && !!selection()))

  // Debounce search input to avoid re-filtering on every keystroke
  createEffect(() => {
    const q = search()
    if (props.composer) {
      setDebouncedSearch(q)
      return
    }
    const t = setTimeout(() => setDebouncedSearch(q), 250)
    onCleanup(() => clearTimeout(t))
  })

  // Flat filtered list for keyboard navigation
  const filtered = createMemo(() => {
    const q = debouncedSearch().trim()
    if (!q) {
      return visibleModels()
    }
    return visibleModels().filter(
      (m) => searchMatch(q, m.name) || searchMatch(q, m.id) || searchMatch(q, m.providerName),
    )
  })

  // Live set of favorited keys — drives star icon visual state (filled vs outline).
  // Toggling never changes the list structure, so no items jump.
  const favoriteKeys = createMemo(() => {
    if (props.favorites === false) return new Set<string>()
    if (!session) return new Set<string>()
    return new Set(session.favoriteModels().map((f) => modelKey(f.providerID, f.modelID)))
  })

  const favoriteModels = createMemo(() => {
    if (props.favorites === false) return []
    if (!session || debouncedSearch()) return []
    const map = new Map(visibleModels().map((m) => [modelKey(m.providerID, m.id), m]))
    const list = session
      .favoriteModels()
      .map((f) => map.get(modelKey(f.providerID, f.modelID)))
      .filter((m): m is EnrichedModel => !!m)
    const snap = openSnapshot()
    if (!snap) return list
    const idx = list.findIndex((m) => modelKey(m.providerID, m.id) === snap)
    if (idx <= 0) return list
    const item = list[idx]
    if (!item) return list
    return [item, ...list.slice(0, idx), ...list.slice(idx + 1)]
  })

  const groups = createMemo<ModelGroup[]>(() => {
    const autos: EnrichedModel[] = []
    const recommended: EnrichedModel[] = []
    const map = new Map<string, EnrichedModel[]>()

    for (const m of filtered()) {
      if (isAuto(m)) {
        autos.push(m)
        continue
      }
      if (m.recommendedIndex !== undefined) {
        recommended.push(m)
        continue
      }
      const list = map.get(m.providerID) ?? []
      list.push(m)
      map.set(m.providerID, list)
    }

    autos.sort(
      (a, b) => (a.recommendedIndex ?? Infinity) - (b.recommendedIndex ?? Infinity) || a.name.localeCompare(b.name),
    )
    recommended.sort((a, b) => (a.recommendedIndex ?? Infinity) - (b.recommendedIndex ?? Infinity))

    const result: ModelGroup[] = []

    const favorites = favoriteModels()

    if (favorites.length > 0) {
      result.push({
        key: FAVORITES_KEY,
        label: language.t("model.group.favorites"),
        rows: favorites.map((m) => ({
          key: rowKey("favorite", m.providerID, m.id),
          kind: "favorite",
          model: m,
        })),
      })
    }

    if (autos.length > 0) {
      result.push({
        key: AUTO_KEY,
        label: language.t("model.group.auto"),
        rows: autos.map((m) => ({
          key: rowKey("model", m.providerID, m.id),
          kind: "model",
          model: m,
        })),
      })
    }

    if (recommended.length > 0) {
      result.push({
        key: RECOMMENDED_KEY,
        label: language.t("model.group.recommended"),
        rows: recommended.map((m) => ({
          key: rowKey("model", m.providerID, m.id),
          kind: "model",
          model: m,
        })),
      })
    }

    const rest: ModelGroup[] = [...map.entries()]
      .sort(([a], [b]) => providerSortKey(a) - providerSortKey(b))
      .map(([id, list]) => {
        list.sort((a, b) => a.name.localeCompare(b.name))
        return {
          key: id,
          label: list[0]?.providerName ?? id,
          rows: list.map((m) => ({
            key: rowKey("model", m.providerID, m.id),
            kind: "model",
            model: m,
          })),
        }
      })

    return [...result, ...rest]
  })

  // Prompt-only policy: initialize once after both model and config data are
  // available. Later user toggles remain local and are never overwritten.
  createEffect(() => {
    if (seeded() || !props.customProviderOnly) return
    const ids = props.customProviderIDs
    const list = groups()
    if (ids === undefined || list.length === 0) return
    const open = new Set(ids)
    setCollapsed(new Set(list.filter((group) => !open.has(group.key)).map((group) => group.key)))
    setSeeded(true)
  })

  // Collapse state is honored even during search so users can skip past
  // large providers (e.g. ChipMate Gateway) without scrolling through every match.
  const flat = () => !!props.composer && groups().length === 1 && !collapsed().has(groups()[0].key)
  const isGroupOpen = (key: string) => !collapsed().has(key)

  function toggleGroup(key: string) {
    const target = groupKey(key)
    setSelectedKey(target)
    setBrowsing(true)
    setNavigating(true)
    setCollapsed((prev) => {
      const next = new Set(prev)
      if (next.has(key)) next.delete(key)
      else next.add(key)
      return next
    })
    scrollSelectedIntoView()
  }

  const rows = createMemo<ModelRow[]>(() => {
    const c = collapsed()
    const list = groups().flatMap((g) => (c.has(g.key) ? [] : g.rows))
    if (!props.allowClear) return list
    return [{ key: CLEAR_KEY, kind: "clear" }, ...list]
  })

  const nodes = createMemo<ModelNode[]>(() => {
    const result: ModelNode[] = []
    if (props.allowClear) result.push({ key: CLEAR_KEY, kind: "row", row: { key: CLEAR_KEY, kind: "clear" } })
    for (const group of groups()) {
      if (!flat()) result.push({ key: groupKey(group.key), kind: "group", group })
      if (!isGroupOpen(group.key)) continue
      result.push(...group.rows.map((row) => ({ key: row.key, kind: "row" as const, row, group })))
    }
    return result
  })
  const nodeMap = createMemo(() => new Map(nodes().map((node) => [node.key, node] as const)))
  const nodeIndex = createMemo(() => new Map(nodes().map((node, i) => [node.key, i] as const)))
  const rowMap = createMemo(() => new Map(rows().map((row) => [row.key, row] as const)))
  const mounted = createMemo(() => {
    const map = nodeIndex()
    const indexes = [selectedKey(), preActiveKey(), previewKey()]
      .map((key) => (key ? map.get(key) : undefined))
      .filter((idx): idx is number => idx !== undefined)
    return [...new Set(indexes)]
  })
  const canonicalKey = (m: EnrichedModel) => rowKey("model", m.providerID, m.id)
  const favoriteKey = (m: EnrichedModel) => rowKey("favorite", m.providerID, m.id)
  const defaultKey = () => nodes()[0]?.key ?? CLEAR_KEY
  const activeKey = (m?: EnrichedModel | null) => {
    if (!m) return props.allowClear ? CLEAR_KEY : defaultKey()
    const key = modelKey(m.providerID, m.id)
    const favorite = favoriteKey(m)
    if (!debouncedSearch() && favoriteKeys().has(key) && rowMap().has(favorite)) return favorite
    return canonicalKey(m)
  }
  const chosen = (row: ModelRow) => {
    if (row.kind === "clear") return !selection()?.providerID
    if (!row.model || !isActive(row.model)) return false
    return activeKey(row.model) === row.key
  }
  const activeOptionID = () => (browsing() && nodeMap().has(selectedKey()) ? optionID(selectedKey()) : undefined)
  const [anchor, setAnchor] = createSignal<ScrollAnchor | null>(null)

  const previewModel = createMemo(() => rowMap().get(previewKey() ?? "")?.model ?? null)
  const preview = createMemo(() => previewModel() ?? activeModel() ?? null)
  const previewable = createMemo(() => {
    if (!props.customProviderOnly) return true
    return props.customProviderIDs !== undefined && props.customProviderIDs.length > 0
  })
  const details = createMemo(() => expanded() && previewable() && !!preview())

  const isSelected = createSelector(selectedKey)
  const isPreActive = createSelector(preActiveKey)

  // When the visible tree changes, preserve virtual focus only while its
  // active descendant remains rendered. Collapsing a group moves focus to
  // its heading before removing the child nodes.
  createEffect(() => {
    nodes() // track
    setSelectedKey((prev) => {
      if (nodeMap().has(prev)) return prev
      const next = untrack(() => activeKey(activeModel()))
      return nodeMap().has(next) ? next : defaultKey()
    })
    setPreActiveKey((prev) => (prev && rowMap().has(prev) ? prev : null))
    setPreviewKey((prev) => (prev && rowMap().has(prev) ? prev : null))
  })

  createEffect(() => {
    const saved = anchor()
    nodes()
    if (!saved) return
    requestAnimationFrame(() => {
      const handle = virtualizer()
      const idx = nodeIndex().get(saved.key)
      if (handle && idx !== undefined && saved.offset !== undefined) {
        // Keep the anchored row pinned to the same viewport position after
        // rows above it appear or disappear, even while it is virtualized out.
        handle.scrollTo(handle.getItemOffset(idx) - (saved.offset - saved.scroll))
      } else {
        handle?.scrollTo(saved.scroll)
      }
      setAnchor(null)
    })
  })

  // Reset selection when the search filter changes. Uses canonicalKey
  // directly (not activeKey) to avoid a reactive dependency on favoriteKeys,
  // which would cause star/unstar to reset selection mid-interaction.
  // Falls back to defaultKey when the active model is filtered out.
  createEffect(() => {
    const list = filtered()
    untrack(() => {
      const active = activeModel()
      const canon = active ? canonicalKey(active) : null
      const match = list[0]
      const first = match ? canonicalKey(match) : null
      const next =
        canon && rowMap().has(canon)
          ? canon
          : first && rowMap().has(first)
            ? first
            : props.allowClear
              ? CLEAR_KEY
              : defaultKey()
      setSelectedKey(next)
      setBrowsing(!!debouncedSearch() && nodeMap().has(next))
      setNavigating(false)
      setPreActiveKey(next)
      setPreviewKey(next)
    })
  })

  createEffect(() => {
    if (open() && !effortPage()) {
      const active = activeModel()
      const snap = active ? modelKey(active.providerID, active.id) : null
      setOpenSnapshot(snap)
      // Defer key resolution to next microtask so favoriteModels/groups/rows
      // recompute with the snapshot before we try to resolve the key.
      queueMicrotask(() => {
        const next = activeKey(activeModel())
        setSelectedKey(next ?? defaultKey())
        setBrowsing(true)
        setNavigating(false)
        setPreActiveKey(next)
        setPreviewKey(next)
        requestAnimationFrame(() => {
          if (open() && !effortPage()) {
            searchRef?.focus()
            scrollRow(next ?? CLEAR_KEY, "center")
          }
        })
      })
      return
    }
    setOpenSnapshot(null)
    setBrowsing(false)
    setNavigating(false)
    setSearch("")
    setDebouncedSearch("")
    clearTimeout(previewTimer)
  })

  // Register before the popover mounts so programmatic slash-command opens
  // always restore the prompt before the popover's own Escape handler runs.
  const onTrigger = () => {
    setPage("models")
    setOpen(true)
  }
  const onVariantTrigger = () => changeOpen(true)
  const onEscape = (e: KeyboardEvent) => {
    if (!open() || e.key !== "Escape") return
    e.preventDefault()
    e.stopImmediatePropagation()
    if (props.composer && !effortPage() && supportsEffort()) showEffort()
    else cancel()
  }
  window.addEventListener("openModelPicker", onTrigger)
  if (props.composer) window.addEventListener("openVariantPicker", onVariantTrigger)
  window.addEventListener("keydown", onEscape, true)
  onCleanup(() => {
    window.removeEventListener("openModelPicker", onTrigger)
    window.removeEventListener("openVariantPicker", onVariantTrigger)
    window.removeEventListener("keydown", onEscape, true)
    clearTimeout(previewTimer)
  })

  function pick(model: EnrichedModel) {
    if (props.disabledModelReason?.(model.providerID, model.id)) {
      props.onDisabledModelSelect?.(model.providerID, model.id)
      return
    }
    props.onSelect(model.providerID, model.id)
    if (supportsEffort()) {
      showEffort()
      return
    }
    setOpen(false)
    props.onPick?.()
  }

  function pickClear() {
    setSelectedKey(CLEAR_KEY)
    setPreActiveKey(CLEAR_KEY)
    setPreviewKey(CLEAR_KEY)
    props.onSelect("", "")
    setOpen(false)
    props.onPick?.()
  }

  function cancel() {
    if (!open()) return
    setOpen(false)
    props.onCancel?.()
  }

  function configure() {
    setOpen(false)
    if (internalOfflineProviderDefaults()) {
      dialog.show(() => (
        <Suspense fallback={<p role="status">{language.t("common.loading")}</p>}>
          <CustomProviderDialog />
        </Suspense>
      ))
      return
    }
    vscode.postMessage({ type: "openSettingsPanel", tab: "providers" })
  }

  function setRow(key: string) {
    setSelectedKey(key)
    setPreActiveKey(key)
  }

  function schedulePreview(key: string | null) {
    clearTimeout(previewTimer)
    previewTimer = setTimeout(() => setPreviewKey(key), 200)
  }

  function scrollRow(key: string | null | undefined, block: ScrollLogicalPosition = "nearest") {
    if (!key) return
    const idx = nodeIndex().get(key)
    if (idx === undefined) return
    const align = block === "center" || block === "start" || block === "end" ? block : "nearest"
    virtualizer()?.scrollToIndex(idx, { align })
  }

  function activate(key: string) {
    setSelectedKey(key)
    setBrowsing(true)
    setNavigating(true)
    const row = nodeMap().get(key)?.row
    setPreActiveKey(row?.model ? key : null)
    schedulePreview(row?.model ? key : null)
    scrollSelectedIntoView()
  }

  function move(step: number) {
    const list = nodes()
    if (list.length === 0) return
    const idx = nodeIndex().get(selectedKey()) ?? (step > 0 ? -1 : list.length)
    const next = Math.max(0, Math.min(idx + step, list.length - 1))
    const key = list[next]?.key
    if (key) activate(key)
  }

  function edge(index: number) {
    const key = nodes()[index]?.key
    if (key) activate(key)
  }

  function horizontal(step: -1 | 1) {
    const node = nodeMap().get(selectedKey())
    if (!node) return
    if (node.kind === "group" && node.group) {
      if (step === -1 && isGroupOpen(node.group.key)) {
        toggleGroup(node.group.key)
        return
      }
      if (step === 1 && !isGroupOpen(node.group.key)) {
        toggleGroup(node.group.key)
        return
      }
      if (step === 1) {
        const key = node.group.rows[0]?.key
        if (key) activate(key)
      }
      return
    }
    if (step === -1 && node.group) activate(groupKey(node.group.key))
  }

  function selectRow(row: ModelRow) {
    if (row.kind === "clear") {
      pickClear()
      return
    }
    if (!row.model) return
    if (props.disabledModelReason?.(row.model.providerID, row.model.id)) {
      props.onDisabledModelSelect?.(row.model.providerID, row.model.id)
      return
    }
    setRow(row.key)
    setPreviewKey(row.key)
    pick(row.model)
  }

  function toggleFavorite(model: EnrichedModel, row: ModelRow) {
    if (!session) return
    const canon = canonicalKey(model)
    // When unfavoriting from the top duplicate, the favorite row will
    // disappear — anchor to the canonical provider row instead so the
    // scroll restore finds an element that still exists after rerender.
    const key = row.kind === "favorite" ? canon : row.key
    const idx = nodeIndex().get(key)
    setAnchor({
      key,
      offset: idx !== undefined ? virtualizer()?.getItemOffset(idx) : undefined,
      scroll: listRef?.scrollTop ?? 0,
    })
    if (row.kind === "favorite") {
      setRow(canon)
      setPreviewKey(canon)
    }
    session.toggleFavorite(model.providerID, model.id)
  }

  function handleKeyDown(e: KeyboardEvent) {
    const list = nodes()

    if (e.key === "Escape") {
      e.preventDefault()
      cancel()
      return
    }

    if (list.length === 0) return

    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault()
      setPointer(false)
      move(e.key === "ArrowDown" ? 1 : -1)
      return
    }

    if (navigating() && (e.key === "ArrowLeft" || e.key === "ArrowRight")) {
      e.preventDefault()
      setPointer(false)
      horizontal(e.key === "ArrowLeft" ? -1 : 1)
      return
    }

    if (navigating() && (e.key === "Home" || e.key === "End")) {
      e.preventDefault()
      setPointer(false)
      edge(e.key === "Home" ? 0 : list.length - 1)
      return
    }

    if (isEnterKeyCommitNotIme(e)) {
      const node = nodeMap().get(selectedKey())
      if (!node) return
      e.preventDefault()
      if (node.kind === "group" && node.group) {
        toggleGroup(node.group.key)
        return
      }
      if (node.row) selectRow(node.row)
    }
  }

  function scrollSelectedIntoView() {
    requestAnimationFrame(() => {
      scrollRow(preActiveKey() ?? selectedKey(), "nearest")
    })
  }

  function isActive(model: EnrichedModel): boolean {
    const m = activeModel()
    return m !== undefined && m.providerID === model.providerID && m.id === model.id
  }

  const triggerLabel = () => {
    const active = activeModel()
    if (props.hideProviderInTrigger && active) return sanitizeName(active.name)
    if (props.showProviderName && active) return `${active.providerName} · ${active.name}`
    return buildTriggerLabel(
      activeModel()?.name,
      activeModel()?.providerID,
      activeModel()?.providerName,
      selection(),
      props.allowClear ?? false,
      props.clearLabel ?? "",
      hasProviders(),
      {
        select: language.t("dialog.model.select.title"),
        noProviders: language.t("dialog.model.noProviders"),
        notSet: language.t("dialog.model.notSet"),
      },
      props.emptyLabel,
    )
  }
  const label = () => props.label ?? language.t("dialog.model.select.title")
  const controlLabel = () =>
    `${props.composer ? language.t("prompt.modelAndEffort") : label()}: ${triggerLabel()}${effortLabel() ? " " + effortLabel() : ""}`
  const searchLabel = () => `${controlLabel()}. ${language.t("dialog.model.search.placeholder")}`
  const describedBy = () => (props.description ? descriptionID : undefined)
  // Keep the search field and first result in place while the filtered list changes.
  const listHeight = createMemo((previous: number) => {
    if (!props.composer) return 300
    if (search().trim() && previous) return previous
    return Math.min(300, Math.max(setup() ? 124 : 60, nodes().length * 29 + 34))
  }, 0)
  const freeLabel = () => language.t("model.tag.free")
  const dataLabel = () => freeDataLabel(language.t("model.tag.free"), language.t("model.tag.dataCollected"))
  const autoLabel = (model: EnrichedModel) => autoSummary(model)
  const activeCollectsData = () => {
    const model = activeModel()
    if (!model) return false
    return isDataCollectedModel(model)
  }

  return (
    <>
      <Show when={props.description}>
        <span id={descriptionID} class="model-selector-assistive">
          {props.description}
        </span>
      </Show>
      <PopupSelector
        expanded={!effortPage() && details()}
        preferredWidth={props.composer ? 254 : 350}
        preferredExpandedWidth={450}
        preferredHeight={listHeight()}
        preferredExpandedHeight={800}
        minHeight={props.composer ? 75 : 200}
        gutter={props.composer ? 5 : 4}
        placement={props.placement ?? "top-start"}
        deferDismiss={props.deferDismiss}
        portal={props.portal}
        open={open()}
        onOpenChange={changeOpen}
        triggerAs={Button}
        triggerProps={{
          variant: "secondary",
          size: "normal",
          class: props.composer ? "composer-model-trigger" : "prompt-selector-trigger prompt-selector-trigger--model",
          "data-ui": props.composer ? "qa-composer-model" : undefined,
          get disabled() {
            return !canOpen()
          },
          get title() {
            return activeModel() ? `${activeModel()!.name} · ${activeModel()!.id}` : triggerLabel()
          },
          get ["aria-label"]() {
            return controlLabel()
          },
          get ["aria-describedby"]() {
            return describedBy()
          },
        }}
        trigger={
          <>
            <Show when={props.showConnectionStatus && activeModel()}>
              <span class="model-selector-trigger-status" aria-hidden="true" />
            </Show>
            <span class="model-selector-trigger-label">{triggerLabel()}</span>
            <Show when={effortLabel()}>
              <span class="composer-selected-effort">{effortLabel()}</span>
            </Show>
            <Show when={!props.composer && activeCollectsData()}>
              <Tooltip value={dataLabel()} placement="top">
                <span class="model-selector-trigger-free-data" aria-label={dataLabel()}>
                  <Icon name="book-open-check" size="small" />
                </span>
              </Tooltip>
            </Show>
            <Show when={!props.composer}>
              <svg
                class="model-selector-trigger-chevron"
                width="10"
                height="10"
                viewBox="0 0 16 16"
                fill="currentColor"
              >
                <path d="M8 4l4 5H4l4-5z" />
              </svg>
            </Show>
          </>
        }
        class={`model-selector-popover${props.composer ? " composer-model-popover" : ""}${!effortPage() && details() ? " model-selector-popover--expanded" : ""}`}
      >
        {(bodyH) => {
          createEffect(() => {
            if (!details()) return
            const h = bodyH()
            if (h === undefined) return
            const chrome = (searchWrapperRef?.offsetHeight ?? 0) + (splitterRef?.offsetHeight ?? 0)
            setPreviewHeight((h - chrome) / 2)
          })
          return (
            <Show
              when={effortPage() ? props.composer : undefined}
              fallback={
                <div
                  onKeyDown={handleKeyDown}
                  data-navigating={navigating() ? "true" : undefined}
                  class={`model-selector-body${details() ? " model-selector-body--expanded" : ""}`}
                  style={{ height: `${bodyH()}px` }}
                  ref={bodyRef}
                >
                  <div class="model-selector-search-wrapper" ref={searchWrapperRef}>
                    <input
                      ref={searchRef}
                      data-autofocus
                      class="model-selector-search"
                      type="text"
                      role="combobox"
                      aria-label={searchLabel()}
                      aria-describedby={describedBy()}
                      aria-autocomplete="list"
                      aria-haspopup="tree"
                      aria-expanded={open()}
                      aria-controls={listID}
                      aria-activedescendant={activeOptionID()}
                      placeholder={language.t(
                        props.composer ? "dialog.model.select.title" : "dialog.model.search.placeholder",
                      )}
                      value={search()}
                      onInput={(e) => {
                        setBrowsing(false)
                        setNavigating(false)
                        setSearch(e.currentTarget.value)
                      }}
                      onMouseDown={(e) => {
                        const input = e.currentTarget
                        if (
                          input.selectionStart !== input.selectionEnd ||
                          input.selectionStart !== input.value.length
                        ) {
                          setBrowsing(false)
                          setNavigating(false)
                        }
                      }}
                    />
                    <Show when={props.composer && props.resetOverride}>
                      <Button
                        class="composer-model-reset"
                        size="small"
                        variant="ghost"
                        aria-label={language.t("prompt.action.resetModel")}
                        title={language.t("prompt.action.resetModel")}
                        onClick={() => {
                          props.resetOverride?.()
                          cancel()
                        }}
                      >
                        <span class="codicon codicon-discard" aria-hidden="true" />
                      </Button>
                    </Show>
                    <Show when={previewable() && preview()}>
                      <Tooltip
                        value={expanded() ? language.t("dialog.model.collapse") : language.t("dialog.model.expand")}
                        placement="top"
                      >
                        <IconButton
                          icon={expanded() ? "collapse" : "expand"}
                          size="small"
                          variant="ghost"
                          aria-label={
                            expanded() ? language.t("dialog.model.collapse") : language.t("dialog.model.expand")
                          }
                          aria-expanded={expanded()}
                          aria-controls={previewID}
                          onClick={() => {
                            if (expanded()) {
                              setPreActiveKey(null)
                              setPreviewKey(null)
                            }
                            setExpanded(!expanded())
                            requestAnimationFrame(() => {
                              searchRef?.focus()
                              scrollRow(preActiveKey() ?? selectedKey(), "nearest")
                            })
                          }}
                        />
                      </Tooltip>
                    </Show>
                  </div>

                  <Show when={setup()}>
                    <div class="model-selector-setup" role="note">
                      <span>{language.t("settings.providers.custom.description")}</span>
                      <Button
                        type="button"
                        variant="secondary"
                        size="small"
                        class="model-selector-setup-action"
                        onClick={configure}
                      >
                        <Icon name="settings-gear" size="small" />
                        <span>{language.t("dialog.model.manage")}</span>
                      </Button>
                    </div>
                  </Show>

                  <div id={listID} class="model-selector-list" role="tree" aria-label={label()} ref={listRef}>
                    <Show when={groups().length === 0}>
                      <div class="model-selector-empty" role="status" aria-live="polite">
                        {language.t("dialog.model.empty")}
                      </div>
                    </Show>

                    <Show when={nodes().length > 0}>
                      <Virtualizer
                        ref={setVirtualizer}
                        data={nodes()}
                        keepMounted={mounted()}
                        bufferSize={120}
                        itemSize={30}
                      >
                        {
                          // eslint-disable-next-line complexity
                          (node) => {
                            if (node.kind === "group" && node.group) {
                              const group = node.group
                              const key = groupKey(group.key)
                              const shown = () => isGroupOpen(group.key)
                              return (
                                <div
                                  id={optionID(key)}
                                  class={`model-selector-group-label${props.allowClear || group.key !== groups()[0]?.key ? " model-selector-group-label--divided" : ""}${isSelected(key) ? " selected" : ""}${isSelected(key) && !pointer() ? " keyboard-focused" : ""}`}
                                  role="treeitem"
                                  aria-level={1}
                                  aria-expanded={shown()}
                                  onMouseDown={(e) => e.preventDefault()}
                                  onClick={() => toggleGroup(group.key)}
                                  onMouseMove={() => setPointer(true)}
                                  onMouseEnter={() => {
                                    if (pointer()) setSelectedKey(key)
                                  }}
                                >
                                  <svg
                                    class={`model-selector-group-chevron${shown() ? "" : " model-selector-group-chevron--collapsed"}`}
                                    width="10"
                                    height="10"
                                    viewBox="0 0 16 16"
                                    fill="currentColor"
                                    aria-hidden="true"
                                  >
                                    <path d="M4 6l4 5 4-5H4z" />
                                  </svg>
                                  <span>{group.label}</span>
                                  <Show when={!shown() && !!debouncedSearch()}>
                                    <span class="model-selector-group-match-dot" aria-hidden="true" />
                                  </Show>
                                </div>
                              )
                            }

                            const row = node.row
                            if (!row) return null
                            if (row.kind === "clear") {
                              return (
                                <div
                                  id={optionID(CLEAR_KEY)}
                                  class={`model-selector-item${isSelected(CLEAR_KEY) && !pointer() ? " keyboard-focused" : ""}${isSelected(CLEAR_KEY) ? " selected" : ""}${!selection()?.providerID ? " active" : ""}`}
                                  role="treeitem"
                                  aria-level={1}
                                  aria-selected={!selection()?.providerID}
                                  onClick={() => pickClear()}
                                  onMouseMove={() => setPointer(true)}
                                  onMouseEnter={() => {
                                    if (pointer()) setSelectedKey(CLEAR_KEY)
                                  }}
                                >
                                  <span
                                    class="model-selector-item-name"
                                    style={{ "font-style": "italic", opacity: 0.7 }}
                                  >
                                    {props.clearLabel ?? language.t("dialog.model.notSet")}
                                  </span>
                                </div>
                              )
                            }
                            if (!row.model) return null

                            const model = row.model
                            const disabledReason = () => props.disabledModelReason?.(model.providerID, model.id)
                            const hovered = () => isSelected(row.key)
                            const preActive = () => isPreActive(row.key)
                            const starred = () => favoriteKeys().has(modelKey(model.providerID, model.id))
                            const showSelect = () => expanded() && preActive() && !isActive(model) && !disabledReason()
                            const starLabel = () =>
                              `${starred() ? language.t("model.favorite.remove") : language.t("model.favorite.add")}: ${sanitizeName(model.name)}`
                            return (
                              <div
                                role="presentation"
                                class={`model-selector-row${hovered() || preActive() ? " selected" : ""}${disabledReason() ? " model-selector-row--disabled" : ""}`}
                              >
                                <div
                                  id={optionID(row.key)}
                                  class={`model-selector-item${(hovered() && !pointer()) || preActive() ? " keyboard-focused" : ""}${hovered() || preActive() ? " selected" : ""}${chosen(row) ? " active" : ""}`}
                                  role="treeitem"
                                  aria-level={2}
                                  aria-selected={chosen(row)}
                                  aria-disabled={disabledReason() ? "true" : undefined}
                                  onClick={() => {
                                    if (props.composer || !expanded()) {
                                      selectRow(row)
                                      return
                                    }
                                    setRow(row.key)
                                    setPreviewKey(row.key)
                                    searchRef?.focus()
                                  }}
                                  onDblClick={() => {
                                    if (expanded()) selectRow(row)
                                  }}
                                  onMouseMove={() => setPointer(true)}
                                  onMouseEnter={() => {
                                    if (pointer()) setSelectedKey(row.key)
                                  }}
                                >
                                  <span class="model-selector-item-check" aria-hidden="true">
                                    <Show when={chosen(row)}>
                                      <Icon name="check" size="small" />
                                    </Show>
                                  </span>
                                  <div class="model-selector-item-left">
                                    <span class="model-selector-item-name">
                                      {(() => {
                                        const full = sanitizeName(model.name)
                                        const sep = full.indexOf(": ")
                                        if (sep < 0) return <span class="model-selector-item-name-main">{full}</span>
                                        return (
                                          <>
                                            <span class="model-selector-item-name-provider">{full.slice(0, sep)}</span>
                                            <span class="model-selector-item-name-main">{full.slice(sep + 2)}</span>
                                          </>
                                        )
                                      })()}
                                    </span>
                                    <Show when={isAuto(model)}>
                                      <Tooltip value={autoLabel(model)} placement="top">
                                        <span class="model-selector-auto-icon" aria-label={autoLabel(model)}>
                                          <Icon name="models" size="small" />
                                        </span>
                                      </Tooltip>
                                    </Show>
                                    <Show when={isFree(model) || hasByok(model) || isDataCollectedModel(model)}>
                                      <span class="model-selector-free-data">
                                        <Show when={isFree(model) && !hasByok(model)}>
                                          <span class="model-selector-data-badge">
                                            <Tag data-variant="member">{freeLabel()}</Tag>
                                          </span>
                                        </Show>
                                        <Show when={hasByok(model)}>
                                          <span class="model-selector-data-badge model-selector-data-badge--byok">
                                            <Tag data-variant="member">BYOK</Tag>
                                          </span>
                                        </Show>
                                        <Show when={isDataCollectedModel(model)}>
                                          <Tooltip value={dataLabel()} placement="top">
                                            <span class="model-selector-free-data-icon" aria-label={dataLabel()}>
                                              <Icon name="book-open-check" size="small" />
                                            </span>
                                          </Tooltip>
                                        </Show>
                                      </span>
                                    </Show>
                                    <Show when={props.hideProviderInTrigger || row.kind === "favorite"}>
                                      <span class="model-selector-item-provider-tag">{model.providerName}</span>
                                    </Show>
                                    <Show when={disabledReason()}>
                                      {(reason) => <span class="model-selector-item-disabled-reason">{reason()}</span>}
                                    </Show>
                                  </div>
                                </div>
                                <Show when={session && props.favorites !== false}>
                                  <button
                                    type="button"
                                    class={`model-selector-star${starred() ? " model-selector-star--active" : ""}`}
                                    aria-label={starLabel()}
                                    aria-pressed={starred()}
                                    onMouseDown={(e) => e.preventDefault()}
                                    onClick={(e) => {
                                      e.stopPropagation()
                                      toggleFavorite(model, row)
                                      searchRef?.focus()
                                    }}
                                  >
                                    <Icon name={starred() ? "star-filled" : "star"} size="small" />
                                  </button>
                                </Show>
                                <Show when={showSelect()}>
                                  <button
                                    type="button"
                                    class="model-selector-item-select-btn"
                                    aria-label={`${language.t("dialog.model.select")}: ${sanitizeName(model.name)}`}
                                    onClick={() => selectRow(row)}
                                  >
                                    {language.t("dialog.model.select")}
                                  </button>
                                </Show>
                              </div>
                            )
                          }
                        }
                      </Virtualizer>
                    </Show>
                  </div>

                  <Show when={details()}>
                    <div class="model-selector-splitter" ref={splitterRef} onMouseDown={onSplitterMouseDown} />
                  </Show>
                  <div
                    id={previewID}
                    aria-hidden={!details()}
                    class={`model-selector-preview${details() ? " model-selector-preview--visible" : ""}`}
                    style={details() ? { height: `${previewHeight()}px` } : {}}
                  >
                    <Show when={details()}>
                      <ModelPreview model={preview()} models={visibleModels()} />
                    </Show>
                  </div>
                </div>
              }
            >
              {(variants) => (
                <ComposerEffort variants={variants()} model={triggerLabel()} openModels={() => setPage("models")} />
              )}
            </Show>
          )
        }}
      </PopupSelector>
    </>
  )
}

// ---------------------------------------------------------------------------
// Chat-specific wrapper (backwards-compatible default export)
// ---------------------------------------------------------------------------

interface ModelSelectorProps {
  sessionID?: Accessor<string | undefined>
  combined?: boolean
}

export const ModelSelector: Component<ModelSelectorProps> = (props) => {
  const session = useSession()
  const config = useConfig()
  const language = useLanguage()
  const id = () => props.sessionID?.()
  const custom = createMemo(() => {
    if (config.loading()) return
    return Object.entries(config.config().provider ?? {})
      .filter(([, value]) => isCustomProviderPackage(value.npm))
      .map(([key]) => key)
  })

  return (
    <ModelSelectorBase
      composer={
        props.combined
          ? {
              list: () => session.variantList(id()),
              current: () => session.currentVariant(id()),
              select: (value) => session.selectVariant(value, id()),
              scope: id,
            }
          : undefined
      }
      resetOverride={
        props.combined && session.hasModelOverride(id()) ? () => session.clearModelOverride(id()) : undefined
      }
      placement={props.combined ? "top-end" : "top-start"}
      value={session.selected(id())}
      emptyLabel={language.t("dialog.model.noneSelected")}
      onSelect={(providerID, modelID) => {
        session.selectModel(providerID, modelID, id())
      }}
      onPick={() => {
        requestAnimationFrame(() => window.dispatchEvent(new CustomEvent("focusPrompt", { detail: { restore: true } })))
      }}
      onCancel={() => {
        requestAnimationFrame(() => window.dispatchEvent(new CustomEvent("focusPrompt", { detail: { restore: true } })))
      }}
      customProviderOnly
      hideProviderInTrigger
      customProviderIDs={custom()}
    />
  )
}
