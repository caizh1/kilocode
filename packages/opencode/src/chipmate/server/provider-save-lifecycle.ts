import { isRecord } from "@/util/record"
import { Schema } from "effect"

export const ProviderCredential = Schema.Union([
  Schema.Struct({ mode: Schema.Literal("preserve") }),
  Schema.Struct({ mode: Schema.Literal("clear") }),
  Schema.Struct({ mode: Schema.Literal("set"), key: Schema.String, origin: Schema.String }),
])

export type ProviderSave = {
  id: string
  enable: boolean
  credential: typeof ProviderCredential.Type
  legacyOperation?: string
}

export const DEFER_HEADER = "x-chipmate-defer-instance-dispose"
export const LABEL_HEADER = "x-chipmate-provider-label"

export function labelOnly(input: unknown) {
  if (!isRecord(input) || Object.keys(input).length !== 1 || !isRecord(input.provider)) return false
  const entries = Object.entries(input.provider)
  if (entries.length !== 1) return false
  const [id, value] = entries[0]!
  return !["__proto__", "constructor", "prototype"].includes(id) &&
    isRecord(value) && Object.keys(value).length === 1 && typeof value.name === "string" && !!value.name.trim()
}

export function deferred(headers: Headers | Record<string, string | undefined>) {
  const value = headers instanceof Headers ? headers.get(DEFER_HEADER) : headers[DEFER_HEADER]
  return value === "1"
}

export function options(hot: boolean, defer: boolean) {
  if (!hot && !defer) return
  return { dispose: false, deferred: defer }
}
