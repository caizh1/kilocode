import { AsyncLocalStorage } from "node:async_hooks"
import { LOGIN_WAIT_MS } from "./login-recovery"

/** 编辑器托管进程的模型请求只经过宿主提供的认证转发，不影响独立 CLI。 */
type Fetch = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>
export const aiPath =
  /\/(?:chat\/completions|completions|responses|messages|embeddings|rerank|models|images\/(?:generations|edits)|audio\/(?:transcriptions|translations|speech))\/?$/u
const qa = new AsyncLocalStorage<string>()

export function withQaModelCalls<T>(session: string | undefined, run: () => T): T {
  return session ? qa.run(session, run) : run()
}

export function relayFetch(
  fetcher: Fetch,
  relay: { url: string; key: string },
  feature = "runtime",
  required = false,
): Fetch {
  return async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input))
    const metadata = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined))
    if (
      (!required && !metadata.has("x-chipmate-feature") && !aiPath.test(url.pathname)) ||
      url.origin === new URL(relay.url).origin
    )
      return fetcher(input, init)
    const request = new Request(input, init)
    if (Number(request.headers.get("content-length") ?? 0) > 50 * 1024 * 1024)
      throw new Error("模型请求超过 50 MiB 上限")
    const headers = new Headers(request.headers)
    headers.set("x-chipmate-target", url.toString())
    headers.set("x-chipmate-relay", relay.key)
    if (!headers.has("x-chipmate-feature"))
      headers.set("x-chipmate-feature", feature === "runtime" ? url.pathname.split("/").slice(-2).join("/") : feature)
    const session = qa.getStore()
    if (session && !headers.has("x-chipmate-qa")) {
      headers.set("x-chipmate-qa", "session")
      headers.set("x-chipmate-session", encodeURIComponent(session))
    }
    headers.delete("host")
    const body = request.method !== "GET" && request.method !== "HEAD" ? await request.arrayBuffer() : undefined
    if (body && body.byteLength > 50 * 1024 * 1024) throw new Error("模型请求超过 50 MiB 上限")
    return fetcher(`${relay.url}/forward`, {
      method: request.method,
      headers,
      redirect: "error",
      signal: request.signal,
      ...(request.method !== "GET" && request.method !== "HEAD" ? { body } : {}),
    } as RequestInit)
  }
}
let installed = false
export function installAiRelay() {
  if (installed || process.env.CHIPMATE_PLATFORM !== "vscode") return
  const url = process.env.CHIPMATE_AI_RELAY_URL,
    key = process.env.CHIPMATE_AI_RELAY_KEY
  if (!url || !key) throw new Error("编辑器模型转发未初始化，请重新登录")
  const original = globalThis.fetch
  globalThis.fetch = Object.assign(relayFetch(original, { url, key }), original)
  installed = true
}
export async function requireEditorLogin() {
  if (process.env.CHIPMATE_PLATFORM !== "vscode") return
  const url = process.env.CHIPMATE_AI_RELAY_URL,
    key = process.env.CHIPMATE_AI_RELAY_KEY
  if (!url || !key) throw new Error("请先登录 LDAP")
  const response = await fetch(`${url}/status`, {
    headers: { "x-chipmate-relay": key },
    signal: AbortSignal.timeout(LOGIN_WAIT_MS + 1000),
  })
  if (!response.ok) throw new Error("LDAP 登录已失效，请重新登录")
}

/** 已知模型 SDK 的出口必须进入转发；不支持的协议由转发明确拒绝，不能静默直连。 */
export function editorModelFetch(fetcher: Fetch): Fetch {
  if (process.env.CHIPMATE_PLATFORM !== "vscode") return fetcher
  const url = process.env.CHIPMATE_AI_RELAY_URL,
    key = process.env.CHIPMATE_AI_RELAY_KEY
  if (!url || !key) throw new Error("请先登录 LDAP")
  return relayFetch(fetcher, { url, key }, "model", true)
}

export function auditSession(session: string) {
  return session.replace(/^(?:title-|branch-name:)(?=ses_)/u, "")
}
