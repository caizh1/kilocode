/** 登录恢复只等待凭据，不重放模型请求。 */
export const LOGIN_WAIT_MS = 30_000

export class LoginRecoveryError extends Error {
  constructor(readonly code: "LDAP_RETRY" | "LDAP_REQUIRED" | "LDAP_WAIT_TIMEOUT", message: string) {
    super(message)
    this.name = "LoginRecoveryError"
  }
}

export function cancellable<T>(pending: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return pending
  if (signal.aborted) {
    // 调用方传入的异步操作已经启动。取消后仍需消费迟到的拒绝，避免扩展宿主收到未处理异常。
    void pending.catch(() => undefined)
    signal.throwIfAborted()
  }
  return new Promise<T>((resolve, reject) => {
    const abort = () => { signal.removeEventListener("abort", abort); reject(signal.reason) }
    signal.addEventListener("abort", abort, { once: true })
    void pending.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort))
  })
}

export function pause(ms: number, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted()
  return new Promise((resolve, reject) => {
    const abort = () => { clearTimeout(timer); reject(signal.reason) }
    const timer = setTimeout(() => { signal.removeEventListener("abort", abort); resolve() }, ms)
    signal.addEventListener("abort", abort, { once: true })
  })
}
