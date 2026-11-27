import { randomUUID } from "node:crypto"

type Credentials = { server: string; userId: string; token: string; expiresAt: number; renewalId: string; familyId?: string | undefined }

export class EnterprisePresence {
  private disposed = false
  private connection?: {
    credentials: Credentials
    window: string
    timer: ReturnType<typeof setInterval>
    request?: AbortController
  }

  update(credentials: Credentials) {
    if (this.disposed) return
    const current = this.connection
    if (current && current.credentials.server === credentials.server &&
      current.credentials.userId === credentials.userId && current.credentials.renewalId === credentials.renewalId &&
      current.credentials.familyId === credentials.familyId) {
      current.credentials = credentials
      return
    }
    void this.close()
    const window = randomUUID()
    this.connection = { credentials, window, timer: setInterval(() => this.heartbeat(), 30_000) }
    this.connection.timer.unref()
    this.heartbeat()
  }

  dispose() {
    this.disposed = true
    return this.close()
  }

  async close() {
    const current = this.connection
    if (!current) return
    this.connection = undefined
    clearInterval(current.timer)
    current.request?.abort()
    if (current.credentials.expiresAt > Date.now())
      await this.send(current.credentials, current.window, "DELETE")
  }

  private heartbeat() {
    const current = this.connection
    if (!current || current.request || current.credentials.expiresAt <= Date.now()) return
    const request = new AbortController()
    current.request = request
    void this.send(current.credentials, current.window, "POST", request.signal).finally(() => {
      delete current.request
    })
  }

  private async send(credentials: Credentials, window: string, method: "POST" | "DELETE", signal?: AbortSignal) {
    try {
      const response = await fetch(`${credentials.server}/api/v1/ai/presence/${window}`, {
        method,
        headers: { authorization: `Bearer ${credentials.token}` },
        redirect: "error",
        signal: AbortSignal.any([AbortSignal.timeout(5_000), ...(signal ? [signal] : [])]),
      })
      await response.body?.cancel()
    } catch {
      // 正常心跳在下一个周期重试。离线请求丢失时由服务端租期收敛。
    }
  }
}
