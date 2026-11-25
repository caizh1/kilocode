import { Button } from "@chipmate/chipmate-ui/button"
import { Card } from "@chipmate/chipmate-ui/card"
import { Collapsible } from "@chipmate/chipmate-ui/collapsible"
import { useDialog } from "@chipmate/chipmate-ui/context/dialog"
import { Icon } from "@chipmate/chipmate-ui/icon"
import { ProviderIcon } from "@chipmate/chipmate-ui/provider-icon"
import { Select } from "@chipmate/chipmate-ui/select"
import { Tag } from "@chipmate/chipmate-ui/tag"
import { showToast } from "@chipmate/chipmate-ui/toast"
import { Component, For, Show, createMemo, createSignal, onCleanup } from "solid-js"
import { useConfig } from "../../context/config"
import { useLanguage } from "../../context/language"
import { useProvider } from "../../context/provider"
import { useServer } from "../../context/server"
import { useVSCode } from "../../context/vscode"
import type { Provider, ProviderConfig } from "../../types/messages"
import CustomProviderDialog from "./CustomProviderDialog"
import ProviderConnectDialog from "./ProviderConnectDialog"
import ProviderSelectDialog from "./ProviderSelectDialog"
import { isPopularProvider, providerIcon, providerNoteKey, sortProviders } from "./provider-catalog"
import { configuredProviderRows, disabledProviderOptions, providersWithChipMateFallback, visibleConnectedIds } from "./provider-visibility"
import { isCustomProviderPackage, CHIPMATE_PROVIDER_ID } from "../../../../src/shared/provider-model"
import {
  internalOfflineProviderDefaults,
  isInternalOfflineBuild,
  type InternalOfflineProviderDefaults,
} from "../../../../src/shared/internal-offline"
import { createProviderAction } from "../../utils/provider-action"

type ProviderSource = "env" | "api" | "config" | "custom"
type ProviderOption = { value: string; label: string }

export interface ProvidersTabProps {
  /** Story/test override; production uses the compile-time build mode. */
  internal?: boolean
  /** Story/test override; production uses the injected internal defaults. */
  internalDefaults?: InternalOfflineProviderDefaults
}

const ProvidersTab: Component<ProvidersTabProps> = (props) => {
  const dialog = useDialog()
  const { config, updateConfig } = useConfig()
  const provider = useProvider()
  const language = useLanguage()
  const server = useServer()
  const vscode = useVSCode()
  const action = createProviderAction(vscode)
  const internal = props.internal ?? isInternalOfflineBuild()
  const internalDefaults = props.internalDefaults ?? internalOfflineProviderDefaults(internal)
  const [disabled, setDisabled] = createSignal<ProviderOption | undefined>()

  onCleanup(action.dispose)

  const providers = createMemo(() => providersWithChipMateFallback(provider.providers(), internal))
  const chipmateLoggedIn = createMemo(() => !!provider.authStates()[CHIPMATE_PROVIDER_ID])
  const internalChipMate = createMemo<Provider | undefined>(() => {
    if (!internal) return
    const current = provider.providers()[CHIPMATE_PROVIDER_ID]
    if (current) return current
    if (!internalDefaults) return
    return {
      id: CHIPMATE_PROVIDER_ID,
      name: internalDefaults.name,
      source: "config",
      env: [],
      models: {
        [internalDefaults.modelID]: {
          id: internalDefaults.modelID,
          name: internalDefaults.modelID,
        },
      },
    }
  })

  const connectedIds = createMemo(() => visibleConnectedIds(provider.connected(), provider.authStates(), internal))
  const chipmateConnected = createMemo(
    () =>
      connectedIds().includes(CHIPMATE_PROVIDER_ID) &&
      (internal || !(config().disabled_providers ?? []).includes(CHIPMATE_PROVIDER_ID)),
  )
  const connectedChipMate = createMemo<Provider | undefined>(() => {
    if (!chipmateConnected()) return undefined
    return internal ? internalChipMate() : providers()[CHIPMATE_PROVIDER_ID]
  })
  const connectedProviders = createMemo(() => {
    const all = providers()
    return connectedIds()
      .filter((id) => id !== CHIPMATE_PROVIDER_ID)
      .map((id) => all[id])
      .filter((item): item is Provider => !!item)
  })
  const hasConnectedProviders = createMemo(() => !!connectedChipMate() || connectedProviders().length > 0)

  const savedProviders = createMemo(() =>
    configuredProviderRows(config().provider, connectedProviders().map((item) => item.id), config().disabled_providers),
  )

  const popularProviders = createMemo(() => {
    if (internal) return []
    const connected = new Set(provider.connected())
    const disabled = new Set(config().disabled_providers ?? [])
    const all = Object.values(provider.providers())
    return sortProviders(
      all.filter(
        (item) =>
          item.id !== CHIPMATE_PROVIDER_ID &&
          isPopularProvider(item) &&
          !connected.has(item.id) &&
          !disabled.has(item.id),
      ),
    )
  })

  const disabledProviders = createMemo(() => config().disabled_providers ?? [])
  const disabledIds = createMemo(() => new Set(disabledProviders()))
  const disabledOptions = createMemo(() => disabledProviderOptions(providers(), disabledProviders(), internal))

  function source(item: Provider): ProviderSource | undefined {
    if (!("source" in item)) return
    const value = (item as Provider & { source?: string }).source
    if (value === "env" || value === "api" || value === "config" || value === "custom") return value
    return
  }

  function sourceTag(item: Provider) {
    if (item.id === "anaconda-desktop") return language.t("settings.providers.tag.local")
    const current = source(item)
    if (current === "env") return language.t("settings.providers.tag.environment")
    if (current === "api") return language.t("provider.connect.method.apiKey")
    if (current === "config") {
      const cfg = config().provider?.[item.id]
      if (isCustomProviderPackage(cfg?.npm)) return language.t("settings.providers.tag.custom")
      return language.t("settings.providers.tag.config")
    }
    if (item.id === "openai" && current === "custom") return language.t("settings.providers.tag.chatgpt")
    if (current === "custom") return language.t("settings.providers.tag.custom")
    return language.t("settings.providers.tag.other")
  }

  function canDisconnect(item: Provider) {
    return source(item) !== "env"
  }

  function isCustom(item: Provider) {
    const cfg = config().provider?.[item.id]
    return isCustomProviderPackage(cfg?.npm)
  }

  function editProvider(item: Provider) {
    const cfg = config().provider?.[item.id]
    if (!cfg) return
    dialog.show(() => <CustomProviderDialog existing={{ providerID: item.id, name: cfg.name || item.name, config: cfg }} />)
  }

  function editInternalProvider() {
    const item = internalChipMate()
    if (!item) return
    const configured = config().provider?.[CHIPMATE_PROVIDER_ID]
    const fallback: ProviderConfig | undefined = internalDefaults
      ? {
          name: internalDefaults.name,
          npm: internalDefaults.npm,
          options: { baseURL: internalDefaults.baseURL },
          models: {
            [internalDefaults.modelID]: {
              name: internalDefaults.modelID,
              reasoning: true,
            },
          },
        }
      : undefined
    const value = configured ?? fallback
    if (!value) return
    dialog.show(() => (
      <CustomProviderDialog existing={{ providerID: CHIPMATE_PROVIDER_ID, name: item.name, config: value }} />
    ))
  }

  function disconnect(providerID: string, name: string) {
    action.send(
      { type: "disconnectProvider", providerID },
      {
        onDisconnected: () => {
          showToast({
            variant: "success",
            icon: "circle-check",
            title: language.t("provider.disconnect.toast.disconnected.title", { provider: name }),
            description: language.t("provider.disconnect.toast.disconnected.description", { provider: name }),
          })
        },
        onError: (message) => {
          showToast({ title: language.t("common.requestFailed"), description: message.message })
        },
      },
    )
  }

  function disableProvider(providerID: string) {
    const current = disabledProviders()
    if (!providerID || current.includes(providerID)) return
    updateConfig({ disabled_providers: [...current, providerID] })
  }

  function enableProvider(index: number) {
    const next = [...disabledProviders()]
    next.splice(index, 1)
    updateConfig({ disabled_providers: next })
  }

  function configuredName(item: Provider) {
    const saved = config().provider?.[item.id]
    return isCustomProviderPackage(saved?.npm) && saved?.name ? saved.name : item.name
  }

  function displayName(item: Provider) {
    const name = configuredName(item)
    const duplicate = Object.values(providers()).some((other) => other.id !== item.id && configuredName(other) === name)
    return duplicate ? `${name}（${item.id}）` : name
  }

  function disabledName(id: string) {
    const item = providers()[id]
    return item ? displayName(item) : id
  }

  function connectProvider(item: Provider) {
    if (item.id === CHIPMATE_PROVIDER_ID) {
      // Route ChipMate Gateway sign-in through the Profile view so the user sees
      // the full device-auth UI (URL, QR, code, timer, cancel). Triggering
      // `startLogin()` from here alone would run the flow silently with no
      // way to recover if the browser is dismissed.
      server.goToLogin()
      return
    }
    dialog.show(() => <ProviderConnectDialog providerID={item.id} />)
  }

  function connectChatGPT(item: Provider) {
    dialog.show(() => <ProviderConnectDialog providerID={item.id} oauthOnly />)
  }

  function chatgpt(item: Provider) {
    if (item.id !== "openai") return false
    if (source(item) === "custom") return false
    return (provider.authMethods()[item.id] ?? []).some((method) => method.type === "oauth")
  }

  function addCustomProvider() {
    dialog.show(() => <CustomProviderDialog setupMode={internal ? "additional" : "primary"} />)
  }

  function customProviderEntry() {
    return (
      <div
        style={{
          display: "flex",
          "flex-wrap": "wrap",
          "align-items": "center",
          "justify-content": "space-between",
          gap: "16px",
          "min-height": "56px",
          padding: "12px 0",
          "border-bottom": internal ? "none" : "1px solid var(--border-weak-base)",
        }}
      >
        <div style={{ display: "flex", "flex-direction": "column", "min-width": 0 }}>
          <div style={{ display: "flex", "flex-wrap": "wrap", "align-items": "center", gap: "12px" }}>
            <ProviderIcon id="synthetic" width={20} height={20} />
            <span
              style={{
                "font-size": "var(--chipmate-font-size-14)",
                "font-weight": "500",
                color: "var(--vscode-foreground)",
              }}
            >
              {language.t("provider.custom.title")}
            </span>
            <Tag>{language.t("settings.providers.tag.custom")}</Tag>
          </div>
          <span
            style={{
              "font-size": "var(--chipmate-font-size-12)",
              color: "var(--text-weak-base, var(--vscode-descriptionForeground))",
              "padding-left": "32px",
            }}
          >
            {language.t("settings.providers.custom.description")}
          </span>
        </div>
        <Button size="large" variant="secondary" icon="plus-small" onClick={addCustomProvider}>
          {language.t("common.connect")}
        </Button>
      </div>
    )
  }

  function publicChipMateEntry(border = false) {
    return (
      <div
        style={{
          display: "flex",
          "flex-wrap": "wrap",
          "align-items": "center",
          gap: "12px",
          "min-height": "56px",
          padding: "12px 0",
          "border-bottom": border ? "1px solid var(--border-weak-base)" : "none",
        }}
      >
        <ProviderIcon id={providerIcon(CHIPMATE_PROVIDER_ID)} width={20} height={20} />
        <span
          style={{
            "font-size": "var(--chipmate-font-size-14)",
            "font-weight": "500",
            color: "var(--vscode-foreground)",
          }}
        >
          ChipMate Gateway
        </span>
        <Show
          when={chipmateLoggedIn()}
          fallback={
            <Button size="small" variant="secondary" onClick={() => server.goToLogin()}>
              {language.t("common.signIn")}
            </Button>
          }
        >
          <Tag>{language.t("settings.providers.tag.gateway")}</Tag>
        </Show>
      </div>
    )
  }

  function internalChipMateEntry(item: Provider, border = false) {
    return (
      <div
        style={{
          display: "flex",
          "flex-wrap": "wrap",
          "align-items": "center",
          "justify-content": "space-between",
          gap: "16px",
          "min-height": "56px",
          padding: "12px 0",
          "border-bottom": border ? "1px solid var(--border-weak-base)" : "none",
        }}
      >
        <div style={{ display: "flex", "align-items": "center", gap: "12px", "min-width": 0 }}>
          <ProviderIcon id={providerIcon(item)} width={20} height={20} />
          <span
            style={{
              "font-size": "var(--chipmate-font-size-14)",
              "font-weight": "500",
              color: "var(--vscode-foreground)",
              overflow: "hidden",
              "text-overflow": "ellipsis",
              "white-space": "nowrap",
            }}
          >
            {displayName(item)}
          </span>
          <Tag>
            {chipmateLoggedIn()
              ? language.t("provider.connect.method.apiKey")
              : language.t("settings.providers.tag.config")}
          </Tag>
        </div>
        <Button size="large" variant="secondary" onClick={editInternalProvider}>
          {language.t(chipmateLoggedIn() ? "common.edit" : "settings.providers.tag.config")}
        </Button>
      </div>
    )
  }

  return (
    <div>
      <Show when={!internal && !disabledIds().has(CHIPMATE_PROVIDER_ID) && !connectedChipMate()}>
        {/* Signed-out Gateway remains available without being counted as connected. */}
        <Card>{publicChipMateEntry()}</Card>
      </Show>

      <Show when={!connectedChipMate() && internalChipMate()}>
        {(item) => <Card>{internalChipMateEntry(item())}</Card>}
      </Show>

      <Show when={savedProviders().length > 0}>
        <h4 style={{ "margin-top": "16px", "margin-bottom": "8px" }}>{language.t("settings.providers.section.configured")}</h4>
        <Card>
          <For each={savedProviders()}>
            {([id, saved]) => (
              <div style={{ display: "flex", "align-items": "center", "justify-content": "space-between", gap: "8px", "min-width": "0" }}>
                <span>{saved.name || id}</span>
                <Show when={providers()[id]}>
                  {(item) => (
                    <Show when={canDisconnect(item())}>
                      <Button size="large" variant="ghost" onClick={() => editProvider(item())}>
                        {language.t("provider.custom.edit.title")}
                      </Button>
                    </Show>
                  )}
                </Show>
              </div>
            )}
          </For>
        </Card>
      </Show>

      {/* Connected providers, with ChipMate first when it is actually connected. */}
      <h4 style={{ "margin-top": "16px", "margin-bottom": "8px" }}>
        {language.t("settings.providers.section.connected")}
      </h4>
      <Card>
        <Show
          when={hasConnectedProviders()}
          fallback={
            <div
              style={{
                padding: "16px 0",
                "font-size": "var(--chipmate-font-size-14)",
                color: "var(--text-weak-base, var(--vscode-descriptionForeground))",
              }}
            >
              {language.t("settings.providers.connected.empty")}
            </div>
          }
        >
          <Show when={connectedChipMate()}>
            {(item) =>
              internal
                ? internalChipMateEntry(item(), connectedProviders().length > 0)
                : publicChipMateEntry(connectedProviders().length > 0)
            }
          </Show>
          <For each={connectedProviders()}>
            {(item, index) => (
              <div
                style={{
                  display: "flex",
                  "flex-wrap": "wrap",
                  "align-items": "center",
                  "justify-content": "space-between",
                  gap: "16px",
                  "min-height": "56px",
                  padding: "12px 0",
                  "border-bottom":
                    index() < connectedProviders().length - 1 ? "1px solid var(--border-weak-base)" : "none",
                }}
              >
                <div style={{ display: "flex", "align-items": "center", gap: "12px", "min-width": 0 }}>
                  <ProviderIcon id={providerIcon(item)} width={20} height={20} />
                  <span
                    style={{
                      "font-size": "var(--chipmate-font-size-14)",
                      "font-weight": "500",
                      color: "var(--vscode-foreground)",
                      overflow: "hidden",
                      "text-overflow": "ellipsis",
                      "white-space": "nowrap",
                    }}
                  >
                    {displayName(item)}
                  </span>
                  <Tag>{sourceTag(item)}</Tag>
                </div>
                <div style={{ display: "flex", "align-items": "center", gap: "4px" }}>
                  <Show when={!canDisconnect(item)}>
                    <span
                      style={{
                        "font-size": "var(--chipmate-font-size-14)",
                        color: "var(--text-base, var(--vscode-descriptionForeground))",
                        "padding-right": "12px",
                      }}
                    >
                      {language.t("settings.providers.connected.environmentDescription")}
                    </span>
                  </Show>
                  <Show when={chatgpt(item)}>
                    <Button size="large" variant="ghost" onClick={() => connectChatGPT(item)}>
                      {language.t("settings.providers.action.signInChatGPT")}
                    </Button>
                  </Show>
                  <Show when={item.id === "anaconda-desktop"}>
                    <Button size="large" variant="ghost" onClick={() => connectProvider(item)}>
                      {language.t("provider.anaconda.action.manage")}
                    </Button>
                  </Show>
                  <Show when={canDisconnect(item)}>
                    <Show when={isCustom(item)}>
                      <Button size="large" variant="ghost" onClick={() => editProvider(item)}>
                        {language.t("provider.custom.edit.title")}
                      </Button>
                    </Show>
                    <Button size="large" variant="ghost" onClick={() => disconnect(item.id, item.name)}>
                      {language.t(isCustom(item) ? "common.delete" : "common.disconnect")}
                    </Button>
                  </Show>
                </div>
              </div>
            )}
          </For>
        </Show>
      </Card>

      <Show when={internal}>
        <h4 style={{ "margin-top": "24px", "margin-bottom": "8px" }}>{language.t("provider.custom.title")}</h4>
        <Card>{customProviderEntry()}</Card>
      </Show>

      <Show when={!internal}>
        {/* Popular providers */}
        <h4 style={{ "margin-top": "24px", "margin-bottom": "8px" }}>
          {language.t("settings.providers.section.popular")}
        </h4>
        <Card>
          <For each={popularProviders()}>
            {(item) => {
              const noteKey = providerNoteKey(item)
              return (
                <div
                  style={{
                    display: "flex",
                    "flex-wrap": "wrap",
                    "align-items": "center",
                    "justify-content": "space-between",
                    gap: "16px",
                    "min-height": "56px",
                    padding: "12px 0",
                    "border-bottom": "1px solid var(--border-weak-base)",
                  }}
                >
                  <div style={{ display: "flex", "flex-direction": "column", "min-width": 0 }}>
                    <div style={{ display: "flex", "align-items": "center", gap: "12px" }}>
                      <ProviderIcon id={providerIcon(item)} width={20} height={20} />
                      <span
                        style={{
                          "font-size": "var(--chipmate-font-size-14)",
                          "font-weight": "500",
                          color: "var(--vscode-foreground)",
                        }}
                      >
                        {displayName(item)}
                      </span>
                    </div>
                    <Show when={noteKey}>
                      {(key) => (
                        <span
                          style={{
                            "font-size": "var(--chipmate-font-size-12)",
                            color: "var(--text-weak-base, var(--vscode-descriptionForeground))",
                            "padding-left": "32px",
                          }}
                        >
                          {language.t(key())}
                        </span>
                      )}
                    </Show>
                  </div>
                  <Button size="large" variant="secondary" icon="plus-small" onClick={() => connectProvider(item)}>
                    {language.t("common.connect")}
                  </Button>
                </div>
              )
            }}
          </For>

          {customProviderEntry()}

          {/* Show more providers — prominent entry point to the full catalog */}
          <button
            type="button"
            onClick={() => dialog.show(() => <ProviderSelectDialog />)}
            style={{
              display: "flex",
              "align-items": "center",
              "justify-content": "space-between",
              gap: "16px",
              width: "100%",
              "min-height": "56px",
              padding: "12px 0",
              background: "none",
              border: "none",
              cursor: "pointer",
              "text-align": "left",
              color: "var(--vscode-foreground)",
              font: "inherit",
            }}
          >
            <div style={{ display: "flex", "align-items": "center", gap: "12px", "min-width": 0 }}>
              <Icon name="providers" size="small" />
              <span
                style={{
                  "font-size": "var(--chipmate-font-size-14)",
                  "font-weight": "500",
                }}
              >
                {language.t("dialog.provider.viewAll")}
              </span>
            </div>
            <Icon name="chevron-right" size="small" />
          </button>
        </Card>
      </Show>

      {/* Disabled providers — collapsed by default to keep the focus on active providers */}
      <div style={{ "margin-top": "24px" }}>
        <Collapsible variant="ghost">
          <Collapsible.Trigger>
            <span
              style={{
                "font-size": "var(--chipmate-font-size-12)",
                "font-weight": "500",
                color: "var(--text-weak-base, var(--vscode-descriptionForeground))",
              }}
            >
              {language.t("settings.providers.disabled")}
            </span>
            <Collapsible.Arrow />
          </Collapsible.Trigger>
          <Collapsible.Content>
            <Card style={{ "margin-top": "8px" }}>
              <div
                style={{
                  "font-size": "var(--chipmate-font-size-12)",
                  color: "var(--text-weak-base, var(--vscode-descriptionForeground))",
                  "padding-bottom": "8px",
                  "border-bottom": "1px solid var(--border-weak-base)",
                }}
              >
                {language.t("settings.providers.disabled.description")}
              </div>
              <div
                style={{
                  display: "flex",
                  gap: "8px",
                  "align-items": "center",
                  padding: "8px 0",
                  "border-bottom": disabledProviders().length > 0 ? "1px solid var(--border-weak-base)" : "none",
                }}
              >
                <div style={{ flex: 1 }}>
                  <Select
                    options={disabledOptions()}
                    current={disabled()}
                    value={(item) => item.value}
                    label={(item) => item.label}
                    onSelect={(item) => setDisabled(item)}
                    variant="secondary"
                    triggerVariant="settings"
                    placeholder={language.t("settings.providers.select.placeholder")}
                  />
                </div>
                <Button
                  variant="secondary"
                  onClick={() => {
                    const item = disabled()
                    if (!item) return
                    disableProvider(item.value)
                    setDisabled(undefined)
                  }}
                  disabled={!disabled()}
                >
                  {language.t("common.add")}
                </Button>
              </div>
              <For each={disabledProviders()}>
                {(id, index) => (
                  <div
                    style={{
                      display: "flex",
                      "flex-wrap": "wrap",
                      "align-items": "center",
                      "justify-content": "space-between",
                      gap: "16px",
                      "min-height": "56px",
                      padding: "12px 0",
                      "border-bottom":
                        index() < disabledProviders().length - 1 ? "1px solid var(--border-weak-base)" : "none",
                    }}
                  >
                    <div style={{ display: "flex", "align-items": "center", gap: "12px", "min-width": 0 }}>
                      <ProviderIcon id={providerIcon(id)} width={20} height={20} />
                      <span
                        style={{
                          "font-size": "var(--chipmate-font-size-14)",
                          "font-weight": "500",
                          color: "var(--vscode-foreground)",
                          overflow: "hidden",
                          "text-overflow": "ellipsis",
                          "white-space": "nowrap",
                        }}
                      >
                        {disabledName(id)}
                      </span>
                      <Tag>{language.t("settings.providers.disabled")}</Tag>
                    </div>
                    <Button size="large" variant="ghost" onClick={() => enableProvider(index())}>
                      {language.t("settings.providers.disabled.enable")}
                    </Button>
                  </div>
                )}
              </For>
            </Card>
          </Collapsible.Content>
        </Collapsible>
      </div>
    </div>
  )
}

export default ProvidersTab
