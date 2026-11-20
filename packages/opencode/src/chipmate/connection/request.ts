import { assertNetwork } from "@chipmate/sandbox"
import { redact } from "../pr-autopilot/forge"

export type Access = {
  id: string
  origin: string
  paths: string[]
  token: string
  signal: AbortSignal
  directory?: string
  account?: string
}
const sessions = new Map<string, Access>()

export function attach(session: string, access: Access) {
  sessions.set(session, access)
  return () => {
    if (sessions.get(session) === access) sessions.delete(session)
  }
}

export function active(session: string) {
  return sessions.has(session)
}

export async function withAccess<T>(session: string, action: (access: Access) => Promise<T>) {
  const access = sessions.get(session)
  if (!access || access.signal.aborted) throw new Error("当前会话连接不可用")
  return action(access)
}

export function applies(session: string, input: string) {
  const access = sessions.get(session)
  return !!access && new URL(input).origin === access.origin
}

export function authorize(access: Access, input: string, connection?: string) {
  const url = new URL(input)
  if (access.signal.aborted) throw new Error("连接所属执行已停止")
  if (connection && connection !== access.id) throw new Error("该连接未授权给当前会话")
  if (
    url.origin !== access.origin ||
    url.username ||
    url.password ||
    url.hash ||
    url.pathname.split("/").some((part) => {
      const decoded = decodeURIComponent(part)
      return decoded === "." || decoded === ".." || /[\\/]/.test(decoded)
    }) ||
    !access.paths.some((prefix) => url.pathname === prefix || url.pathname.startsWith(`${prefix}/`))
  )
    throw new Error("请求超出当前连接授权的 API 范围")
  return url
}

export async function request(session: string, input: string, connection: string | undefined, signal: AbortSignal) {
  const access = sessions.get(session)
  if (!access) throw new Error("当前会话没有可用连接，请在代码托管连接中检查凭证")
  const url = authorize(access, input, connection)
  const response = await fetch(url, {
    method: "GET",
    redirect: "manual",
    headers: { authorization: `token ${access.token}`, accept: "application/json, text/plain" },
    signal: AbortSignal.any([signal, access.signal, AbortSignal.timeout(120_000)]),
  })
  const chunks: Uint8Array[] = []
  let size = 0
  const reader = response.body?.getReader()
  if (reader) {
    try {
      for (;;) {
        const next = await reader.read()
        if (next.done) break
        size += next.value.byteLength
        if (size > 32 * 1024 * 1024) throw new Error("响应超过 32 MiB，请按页或作业分段请求")
        chunks.push(next.value)
      }
    } finally {
      await reader.cancel()
    }
  }
  const body = new TextDecoder().decode(Buffer.concat(chunks))
  const headers = Object.fromEntries(
    ["content-type", "link", "x-total-count", "retry-after"].flatMap((key) => {
      const value = response.headers.get(key)
      return value ? [[key, redact(value, access.token)]] : []
    }),
  )
  return {
    title: `HTTP ${response.status} ${url.pathname}`,
    metadata: { status: response.status, headers, connection: access.id },
    output: JSON.stringify({ status: response.status, headers, body: redact(body, access.token) }),
  }
}

export const network = (url: string) => assertNetwork(url, "webfetch")
