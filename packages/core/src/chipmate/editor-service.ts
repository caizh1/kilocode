import { cancellable, LOGIN_WAIT_MS, LoginRecoveryError } from "./login-recovery"
import { createServer, type IncomingMessage, type ServerResponse } from "node:http"
import { timingSafeEqual, createHash } from "node:crypto"
import { AiRelay } from "./ai-relay-server"
import { AiStatistics } from "./ai-statistics"
import { isLoggedOut } from "./ldap-logout"

export type EditorCredentials = {
  token: string
  server: string
  userId: string
  name?: string
  generation: number
  expiresAt: number
  renewalId?: string
}
type Client = { id: string; pid: number; updated: number; credentials: EditorCredentials }
export type EditorClientDeparture = "host-exited" | "logged-out" | "heartbeat-expired" | "detached" | "service-stopped"

export function editorAccount(server: string, userId: string) {
  return createHash("sha256").update(JSON.stringify([server.replace(/\/$/u, ""), userId])).digest("hex")
}

/** 后端持有转发与统计；窗口只登记内存凭据和连接身份，不持有共享进程的生命线。 */
export class EditorService {
  private readonly clients = new Map<string, Client>()
  private readonly departed = new Set<(client: string, reason: EditorClientDeparture) => void>()
  onClientLeft(listener: (client: string, reason: EditorClientDeparture) => void) { this.departed.add(listener) }
  private removeClient(id: string, reason: EditorClientDeparture) {
    if (!this.clients.delete(id)) return
    for (const listener of this.departed) listener(id, reason)
    this.notify()
  }
  private readonly statistics: AiStatistics
  private readonly relay: AiRelay
  private timer?: ReturnType<typeof setInterval>
  private startupDeadline = 0
  private emptySince?: number
  private closing = false
  private readonly updates = new Set<() => void>()
  connected(id: string | undefined) {
    const client = id ? this.clients.get(id) : undefined
    return Boolean(client && !this.closing && !this.loggedOut(client.credentials))
  }
  private loggedOut(credentials: EditorCredentials) {
    return Boolean(this.options.loginStorage && credentials.renewalId &&
      isLoggedOut(this.options.loginStorage, credentials.server, credentials.renewalId))
  }
  private valid(credentials: EditorCredentials) {
    return credentials.expiresAt > Date.now() && !this.loggedOut(credentials)
  }
  private notify() { for (const listener of this.updates) listener() }
  private async credentials(signal?: AbortSignal): Promise<EditorCredentials> {
    const current = () => [...this.clients.values()].reverse().find((client) => this.valid(client.credentials))?.credentials
    const ready = current()
    if (ready && !this.closing) return ready
    if (this.closing || !this.clients.size) throw new LoginRecoveryError("LDAP_REQUIRED", "请先登录 LDAP")
    const timeout = AbortSignal.timeout(LOGIN_WAIT_MS)
    const active = signal ? AbortSignal.any([signal, timeout]) : timeout
    let changed: () => void = () => {}
    try {
      return await cancellable(new Promise<EditorCredentials>((resolve, reject) => {
        changed = () => {
          if (this.closing || !this.clients.size) reject(new LoginRecoveryError("LDAP_REQUIRED", "登录上下文已结束"))
          const value = current()
          if (value) resolve(value)
        }
        this.updates.add(changed)
        changed()
      }), active)
    } catch (error) {
      if (timeout.aborted && !signal?.aborted) throw new LoginRecoveryError("LDAP_WAIT_TIMEOUT", "等待 LDAP 登录同步超时，请稍后重试")
      throw error
    } finally { this.updates.delete(changed) }
  }
  hasClient(id: string | undefined) {
    // 登记时已限定同一账号；共享凭据恢复后，不等待每个窗口重复登记才能继续执行。
    return this.connected(id) && [...this.clients.values()].some((client) => this.valid(client.credentials))
  }
  private readonly server = createServer((request, response) => {
    void this.handle(request, response).catch(() => {
      if (!response.headersSent) response.writeHead(400)
      response.end(JSON.stringify({ message: "无效的编辑器连接请求" }))
    })
  })

  constructor(private readonly options: {
    scope: string
    account: string
    password: string
    statistics: string
    loginStorage?: string
    stop(): void
  }) {
    const credentials = (signal?: AbortSignal) => this.credentials(signal)
    this.statistics = new AiStatistics(options.statistics, credentials)
    // 在安装全局 fetch 转发之前捕获原始 fetch，避免服务转发回自身。
    this.relay = new AiRelay(credentials, fetch, this.statistics)
  }

  async start() {
    await this.statistics.start()
    await this.relay.start()
    await new Promise<void>((resolve, reject) => {
      this.server.once("error", reject)
      this.server.listen(0, "127.0.0.1", () => { this.server.off("error", reject); resolve() })
    })
    const address = this.server.address()
    if (!address || typeof address === "string") throw new Error("共享连接监听失败")
    this.startupDeadline = Date.now() + 120_000
    this.timer = setInterval(() => this.sweep(), 1000)
    this.timer.unref()
    return { url: `http://127.0.0.1:${address.port}`, environment: this.relay.environment() }
  }

  markReady() {
    // 控制端先启动以提供转发能力。业务端口就绪之前，窗口还无法完成登记。
    this.emptySince ??= Date.now()
  }

  private sweep() {
    if (this.closing) return
    const occupied = this.clients.size > 0
    for (const [id, client] of this.clients) {
      let alive = true
      try { process.kill(client.pid, 0) } catch (error) {
        alive = (error as NodeJS.ErrnoException).code === "EPERM"
      }
      if (!alive) this.removeClient(id, "host-exited")
      else if (this.loggedOut(client.credentials)) this.removeClient(id, "logged-out")
      else if (Date.now() - client.updated > 60_000) this.removeClient(id, "heartbeat-expired")
    }
    const now = Date.now()
    if (this.emptySince !== undefined && (occupied || this.clients.size)) this.emptySince = now
    const deadline = this.emptySince === undefined ? this.startupDeadline : this.emptySince + 30_000
    if (now < deadline) return
    this.closing = true
    this.options.stop()
  }

  private async handle(request: IncomingMessage, response: ServerResponse) {
    const supplied = Buffer.from(String(request.headers.authorization ?? ""))
    const expected = Buffer.from(`Basic ${Buffer.from(`chipmate:${this.options.password}`).toString("base64")}`)
    if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) {
      response.writeHead(401).end()
      return
    }
    response.setHeader("content-type", "application/json")
    if (this.closing) { response.writeHead(503).end(); return }
    if (request.method === "GET" && request.url === "/health") {
      response.end(JSON.stringify({ scope: this.options.scope, pid: process.pid, clients: this.clients.size }))
      return
    }
    if (request.method !== "POST") { response.writeHead(404).end(); return }
    const chunks: Buffer[] = []
    let bytes = 0
    for await (const chunk of request) {
      const data = Buffer.from(chunk)
      bytes += data.length
      if (bytes > 64 * 1024) { response.writeHead(413).end(); return }
      chunks.push(data)
    }
    // 请求体异步到达时，最后一个客户端可能已经注销。
    if (this.closing) { response.writeHead(503).end(); return }
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { id?: unknown; pid?: unknown; credentials?: EditorCredentials }
    if (typeof body.id !== "string" || body.id.length > 128 || !body.id) { response.writeHead(400).end(); return }
    if (request.url === "/heartbeat") {
      const client = this.clients.get(body.id)
      if (!client || this.loggedOut(client.credentials)) { response.writeHead(404).end(); return }
      client.updated = Date.now()
      response.end("{}")
      return
    }
    if (request.url === "/attach") {
      const credentials = body.credentials
      if (!Number.isSafeInteger(body.pid) || Number(body.pid) <= 0 || !credentials ||
        typeof credentials.server !== "string" || typeof credentials.userId !== "string" ||
        typeof credentials.token !== "string" || !credentials.token ||
        !Number.isSafeInteger(credentials.generation) || credentials.generation < 0 ||
        !Number.isFinite(credentials.expiresAt) || credentials.expiresAt <= Date.now() ||
        editorAccount(credentials.server, credentials.userId) !== this.options.account ||
        (this.options.loginStorage && (!credentials.renewalId || !/^[a-f0-9]{64}$/.test(credentials.renewalId) ||
          this.loggedOut(credentials)))) {
        response.writeHead(403).end()
        return
      }
      if (!this.clients.has(body.id) && this.clients.size >= 128) { response.writeHead(429).end(); return }
      const previous = this.clients.get(body.id)
      if (previous && (credentials.generation < previous.credentials.generation ||
        (credentials.generation === previous.credentials.generation && credentials.expiresAt < previous.credentials.expiresAt))) {
        response.end("{}")
        return
      }
      this.clients.set(body.id, { id: body.id, pid: Number(body.pid), credentials, updated: Date.now() })
      this.notify()
      response.end("{}")
      return
    }
    if (!this.clients.has(body.id)) {
      if (request.url === "/detach") response.end("{}")
      else response.writeHead(404).end()
      return
    }
    if (request.url === "/detach") {
      this.removeClient(body.id, "detached")
      if (!this.clients.size) { this.closing = true; response.end("{}"); this.options.stop(); return }
      response.end("{}")
      return
    }
    if (request.url === "/revoke" || request.url === "/maintenance") {
      if (request.url === "/maintenance" && this.clients.size !== 1) {
        response.writeHead(409).end(JSON.stringify({ message: "其他窗口仍在使用共享服务，不能执行历史维护" }))
        return
      }
      for (const id of this.clients.keys()) this.removeClient(id, request.url === "/revoke" ? "logged-out" : "service-stopped")
      this.closing = true
      this.relay.cancel()
      this.statistics.cancelUpload()
      response.end("{}")
      this.options.stop()
      return
    }
    response.writeHead(404).end()
  }

  async dispose() {
    this.closing = true
    this.notify()
    if (this.timer) clearInterval(this.timer)
    for (const id of this.clients.keys()) this.removeClient(id, "service-stopped")
    this.departed.clear()
    this.server.closeAllConnections()
    this.server.close()
    await this.relay.dispose()
    await this.statistics.dispose()
  }
}
