export const CHIPMATE_PROVIDER_ID = "chipmate"
export const CHIPMATE_AUTO_FREE_ID = "chipmate-auto/free"
export const CHIPMATE_AUTO_FREE_NAME = "ChipMate Auto Free"
export const CUSTOM_PROVIDER_PACKAGES = ["@ai-sdk/openai-compatible", "@ai-sdk/openai", "@ai-sdk/anthropic"] as const
export type CustomProviderPackage = (typeof CUSTOM_PROVIDER_PACKAGES)[number]
export const CUSTOM_PROVIDER_PACKAGE: CustomProviderPackage = "@ai-sdk/openai-compatible"
export const PROVIDER_ID_PATTERN = /^[a-z0-9][a-z0-9-_]*$/

export function isDeepSeekV41Model(id: string) {
  return /(?:^|\/)\s*deepseek[\s_-]+(?:flash|v4\.1[\s_-]+flash(?:[\s_-]+1017)?)\s*$/i.test(id)
}

// Legacy/static fallback for provider objects created before backend metadata is available.
export const PROVIDER_PRIORITY = [
  CHIPMATE_PROVIDER_ID,
  "anthropic",
  "deepseek",
  "openai",
  "google",
  "openrouter",
  "vercel",
] as const

export function isCustomProviderPackage(value: unknown): value is CustomProviderPackage {
  return CUSTOM_PROVIDER_PACKAGES.includes(value as CustomProviderPackage)
}

export function parseModelString(raw: string | undefined | null) {
  if (!raw) return null
  const slash = raw.indexOf("/")
  if (slash <= 0 || slash >= raw.length - 1) return null
  return { providerID: raw.slice(0, slash), modelID: raw.slice(slash + 1) }
}

export function modelSelection(providerID: string | undefined, modelID: string | undefined) {
  if (!providerID || !modelID) return null
  return { providerID, modelID }
}

export function providerOrderIndex(providerID: string, order = PROVIDER_PRIORITY) {
  const index = order.indexOf(providerID.toLowerCase() as (typeof PROVIDER_PRIORITY)[number])
  return index >= 0 ? index : order.length
}

export function createChipMateFallbackProvider() {
  return {
    id: CHIPMATE_PROVIDER_ID,
    name: "ChipMate Gateway",
    source: "custom" as const,
    env: ["CHIPMATE_API_KEY"],
    metadata: {
      noteKey: "settings.providers.note.chipmate",
      icon: CHIPMATE_PROVIDER_ID,
      priority: 0,
    },
    models: {},
  }
}
