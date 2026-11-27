import { createEffect, createSignal, onCleanup, type Accessor } from "solid-js"
import type {
  ColleagueInbox,
  ColleagueProgress,
  ColleagueRequest,
  ColleagueShareState,
} from "../../../../src/shared/colleague-messaging"
import { useVSCode } from "../../context/vscode"

type Action<T = ColleagueRequest> = T extends ColleagueRequest ? Omit<T, "type" | "id"> : never

export class RequestError extends Error {
  constructor(
    readonly status: number | undefined,
    message: string,
    readonly shareState?: ColleagueShareState,
  ) {
    super(message)
  }
}

export function createColleagueClient(account: Accessor<string | undefined>) {
  const vscode = useVSCode()
  const pending = new Map<
    string,
    {
      finish: (error?: Error, value?: unknown) => void
      progress: (value: ColleagueProgress) => void
    }
  >()
  const [inbox, setInbox] = createSignal<ColleagueInbox>()
  const [ready, setReady] = createSignal(false)
  const [connected, setConnected] = createSignal(false)
  const [revision, setRevision] = createSignal(0)
  let refresh = 0

  const unsubscribe = vscode.onMessage((event) => {
    if (event.type !== "colleagueResponse") return
    const entry = pending.get(event.id)
    if ("progress" in event) {
      entry?.progress(event.progress)
      return
    }
    entry?.finish(
      event.ok ? undefined : new RequestError(event.status, event.error, event.shareState),
      event.ok ? event.value : undefined,
    )
  })

  function request<T>(action: Action, signal?: AbortSignal, onProgress?: (value: ColleagueProgress) => void) {
    const scope = account()
    if (!scope || signal?.aborted) return Promise.reject(new Error("当前聊天已关闭"))
    const id = crypto.randomUUID()
    return new Promise<T>((resolve, reject) => {
      const cancel = () => {
        vscode.postMessage({ type: "colleagueCancel", id }, { scope })
        finish(new Error("聊天操作已取消"))
      }
      const timeout = () => {
        vscode.postMessage({ type: "colleagueCancel", id, keepPartial: true }, { scope })
        finish(new Error("聊天服务暂时没有响应，请重试"))
      }
      let timer = setTimeout(timeout, 125_000)
      function finish(error?: Error, value?: unknown) {
        clearTimeout(timer)
        signal?.removeEventListener("abort", cancel)
        pending.delete(id)
        if (error || account() !== scope) reject(error ?? new Error("登录账号已切换"))
        else resolve(value as T)
      }
      pending.set(id, {
        finish,
        progress: (value) => {
          if (signal?.aborted || account() !== scope) return
          clearTimeout(timer)
          timer = setTimeout(timeout, 125_000)
          onProgress?.(value)
        },
      })
      signal?.addEventListener("abort", cancel, { once: true })
      vscode.postMessage({ ...action, type: "colleagueRequest", id }, { scope })
    })
  }

  async function update(signal?: AbortSignal) {
    const seq = ++refresh
    const value = await request<ColleagueInbox>({ action: "inbox" }, signal)
    if (!signal?.aborted && seq === refresh) {
      setInbox(value)
      setConnected(true)
      setReady(true)
      setRevision((value) => value + 1)
    }
    return value
  }

  createEffect(() => {
    const scope = account()
    setInbox(undefined)
    setReady(false)
    setConnected(false)
    const lifetime = new AbortController()
    onCleanup(() => lifetime.abort())
    if (!scope) return
    void (async () => {
      while (!lifetime.signal.aborted) {
        try {
          const state = await update(lifetime.signal)
          let version = state.version
          while (!lifetime.signal.aborted && version === state.version) {
            const change = await request<{ version: string }>({ action: "updates", version }, lifetime.signal)
            version = change.version
          }
        } catch (error) {
          if (lifetime.signal.aborted) return
          setConnected(false)
          if (error instanceof RequestError && error.status === 404) {
            setReady(false)
            setInbox(undefined)
          }
          await new Promise<void>((resolve) => {
            const timer = setTimeout(done, error instanceof RequestError && error.status === 404 ? 30_000 : 1_500)
            function done() {
              clearTimeout(timer)
              lifetime.signal.removeEventListener("abort", done)
              resolve()
            }
            lifetime.signal.addEventListener("abort", done, { once: true })
          })
        }
      }
    })()
  })

  onCleanup(() => {
    unsubscribe()
    for (const entry of pending.values()) entry.finish(new Error("聊天界面已关闭"))
  })
  return { account, request, update, inbox, ready, connected, revision }
}

export type ColleagueClient = ReturnType<typeof createColleagueClient>
