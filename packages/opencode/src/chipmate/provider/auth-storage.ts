import { readFile } from "node:fs/promises"
import { Flock } from "@opencode-ai/core/util/flock"
import { ProviderStateError } from "@opencode-ai/core/chipmate/diagnostics/errors"
import { Effect } from "effect"
import { Filesystem } from "@/util/filesystem"
import { isRecord } from "@/util/record"
import { providerAuthFile, providerLockOptions, readConsistentProviderState, withProviderConfigState } from "./config-transaction"
import type { Config } from "@/config/config"

export function providerOrigin(value: unknown) {
  if (typeof value !== "string" || !/^https?:\/\//.test(value)) return
  try {
    const address = new URL(value)
    if (address.username || address.password) return
    return address.origin
  } catch (error) {
    if (!(error instanceof TypeError)) throw error
  }
}

/** 换源时丢弃未重新确认的请求头、环境凭据和内联密钥。 */
export function providerPatchForOrigin(config: Config.Info, previous: Config.Info, id: string): Config.Info {
  const patch = config.provider?.[id]
  const old = previous.provider?.[id]
  const origin = providerOrigin(patch?.options?.baseURL)
  if (!patch || !old || !origin || origin === providerOrigin(old.options?.baseURL)) return config

  const headers = isRecord(patch.options?.headers) ? { ...patch.options.headers } : {}
  const stored = isRecord(old.options?.headers) ? old.options.headers : {}
  for (const [name, value] of Object.entries(stored)) {
    if (!Object.hasOwn(headers, name) || headers[name] === value) headers[name] = null
  }
  const models: Record<string, unknown> = { ...patch.models }
  for (const [name, model] of Object.entries(old.models ?? {})) {
    if (!model?.headers || models[name] === null) continue
    const edit = models[name]
    models[name] = { ...(isRecord(edit) ? edit : {}), headers: null }
  }
  return {
    ...config,
    provider: { [id]: { ...patch, models, env: patch.env ?? [],
      options: { ...patch.options, apiKey: null, headers } } },
  } as unknown as Config.Info
}

function environmentAuth() {
  if (!process.env.CHIPMATE_AUTH_CONTENT) return
  try {
    const value: unknown = JSON.parse(process.env.CHIPMATE_AUTH_CONTENT)
    return isRecord(value) ? value : undefined
  } catch (error) {
    // 无效的临时覆盖沿用磁盘来源。不得把可能包含凭据的 JSON 解析错误写入日志。
    if (!(error instanceof SyntaxError)) throw error
  }
}

export async function readProviderAuth(file = providerAuthFile(), options?: { persistent?: boolean }) {
  const injected = environmentAuth()
  if (injected) {
    if (options?.persistent) throw new Error("当前进程使用注入的凭据，无法保存磁盘凭据")
    return injected
  }
  const content = await readFile(file, "utf8").catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error
  })
  try {
    const value: unknown = content === undefined ? {} : JSON.parse(content)
    if (isRecord(value)) return value
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error
  }
  throw new Error("提供商鉴权存储格式无效")
}

/** 单文件替换是原子的。跨文件保存用事务日志和前后版本校验，普通读取无需占写锁。 */
export function readCommittedProviderAuth() {
  return readConsistentProviderState(Effect.tryPromise({
    try: () => readProviderAuth(),
    catch: () => new ProviderStateError("PROVIDER_AUTH_READ_FAILED"),
  }))
}

export async function updateProviderAuth(file: string, change: (data: Record<string, unknown>) => void, signal?: AbortSignal) {
  const update = () => Flock.withLock(`provider-auth:${file}`, async () => {
    const previous = await readProviderAuth(file)
    change(previous)
    await Filesystem.write(file, JSON.stringify(previous, null, 2), 0o600, true)
  }, { ...providerLockOptions, signal })
  return file === providerAuthFile() ? withProviderConfigState(update, signal) : update()
}
