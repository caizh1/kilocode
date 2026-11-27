import { mkdir, readdir, readFile, stat, unlink } from "node:fs/promises"
import path from "node:path"
import { Global } from "@opencode-ai/core/global"
import { Filesystem } from "@/util/filesystem"
import { isRecord } from "@/util/record"
import { withProviderConfigState } from "./config-transaction"
import type { ProviderSave } from "../server/provider-save-lifecycle"

type Staged = { id: string; credential: Exclude<ProviderSave["credential"], { mode: "preserve" }> }
const ttl = 10 * 60_000
const directory = () => path.join(Global.Path.data, ".provider-auth-pending")
const matches = (operation: string | undefined): operation is string =>
  typeof operation === "string" && /^custom-provider:[a-f\d]{12,16}$/.test(operation)

export const isLegacyProviderSave = (operation: string | undefined, deferred: boolean): operation is string =>
  deferred && matches(operation)

function missing(error: unknown) {
  if (!error || typeof error !== "object" || !("code" in error) || error.code !== "ENOENT") throw error
}

function file(operation: string) {
  if (!matches(operation)) throw new Error("提供商保存编号无效")
  return path.join(directory(), operation.slice("custom-provider:".length) + ".json")
}

export function stageLegacyProviderAuth(operation: string, value: Staged) {
  return withProviderConfigState(async () => {
    const dir = directory()
    await mkdir(dir, { recursive: true, mode: 0o700 })
    for (const name of await readdir(dir)) {
      if (!/^[a-f\d]{12,16}\.json$/.test(name)) continue
      const candidate = path.join(dir, name)
      const info = await stat(candidate).catch(missing)
      if (info && Date.now() - info.mtimeMs > ttl) await unlink(candidate).catch(missing)
    }
    await Filesystem.write(file(operation), JSON.stringify(value), 0o600, true)
  })
}

/** 调用者必须在全局写锁内读取并验证收件者。 */
export async function stagedLegacyProviderAuth(operation: string, id: string) {
  const target = file(operation)
  const info = await stat(target).catch(missing)
  if (!info) return
  if (Date.now() - info.mtimeMs > ttl) throw new Error("提供商凭据保存已过期，请重新提交")
  const content = await readFile(target, "utf8")
  let value: unknown
  try {
    value = JSON.parse(content)
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error
    throw new Error("未提交的提供商凭据格式无效")
  }
  if (!isRecord(value) || value.id !== id || !isRecord(value.credential))
    throw new Error("提供商凭据与配置目标不匹配")
  const item = value.credential
  if (item.mode === "clear") return { mode: "clear" } as const
  if (item.mode === "set" && typeof item.key === "string" && typeof item.origin === "string")
    return { mode: "set", key: item.key, origin: item.origin } as const
  throw new Error("未提交的提供商凭据格式无效")
}

export async function clearLegacyProviderAuth(operation: string) {
  await unlink(file(operation)).catch(missing)
}
