import { LoginRecoveryError } from "./login-recovery"
import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto"
import { createServer, type IncomingMessage, type ServerResponse } from "node:http"
import { Readable } from "node:stream"
import { Transform } from "node:stream"
import { multipartModel } from "@opencode-ai/core/chipmate/ai-metadata"
import { AiUsage } from "@opencode-ai/core/chipmate/ai-usage"
import type { AiRecord } from "@opencode-ai/core/chipmate/ai-record"
import type { AiStatistics } from "./ai-statistics"
import { pipeline } from "node:stream/promises"
import { aiPath } from "@opencode-ai/core/chipmate/ai-relay"
import { errorChain } from "@opencode-ai/core/chipmate/diagnostics/errors"

type Credentials = { token: string; server: string; userId?: string; name?: string }
/** 回环能力凭据仅驻内存；注销时轮换，使旧进程无法借用新账号。 */
export class AiRelay {
  private key = randomBytes(32).toString("hex")
  private readonly active = new Set<AbortController>()
  private readonly tasks = new Set<Promise<void>>()
  private readonly server = createServer((req, res) => {
    const task = this.handle(req, res)
      .catch((error) => {
        if (req.aborted || res.destroyed) return
        const codes = errorChain(error)
          .map((detail) => detail.code)
          .filter((code) => typeof code === "string" && /^[A-Z][A-Z0-9_]{1,79}$/u.test(code))
        console.warn("[ChipMate New] 模型转发失败", { codes })
        if (!res.headersSent) res.writeHead(502, { "content-type": "application/json" })
        res.end(JSON.stringify({ message: "模型请求失败" }))
      })
      .finally(() => this.tasks.delete(task))
    this.tasks.add(task)
  })
  private url = ""
  private epoch = 0
  constructor(
    private readonly credentials: (signal?: AbortSignal) => Promise<Credentials>,
    private readonly fetcher = fetch,
    private readonly statistics?: AiStatistics,
  ) {}
  async start() {
    await new Promise<void>((resolve, reject) => {
      this.server.once("error", reject)
      this.server.listen(0, "127.0.0.1", () => {
        this.server.off("error", reject)
        resolve()
      })
    })
    const address = this.server.address()
    if (!address || typeof address === "string") throw new Error("无法启动本地模型转发")
    this.url = `http://127.0.0.1:${address.port}`
  }
  environment() {
    return { CHIPMATE_AI_RELAY_URL: this.url, CHIPMATE_AI_RELAY_KEY: this.key }
  }
  cancel() {
    this.epoch++
    this.key = randomBytes(32).toString("hex")
    for (const controller of this.active) controller.abort()
  }
  async dispose() {
    this.cancel()
    this.server.closeAllConnections()
    this.server.close()
    await Promise.allSettled([...this.tasks])
  }
  private async handle(req: IncomingMessage, res: ServerResponse) {
    const path = new URL(req.url ?? "/", this.url).pathname
    const supplied = req.headers["x-chipmate-relay"]
    if (!equal(supplied, this.key) || req.headers.origin) {
      res.writeHead(403).end()
      return
    }
    const epoch = this.epoch
    const waiting = new AbortController()
    const cancelWaiting = () => waiting.abort(new DOMException("请求已取消", "AbortError"))
    this.active.add(waiting)
    res.on("close", cancelWaiting)
    let credentials: Credentials
    try {
      credentials = await this.credentials(waiting.signal)
    } catch (error) {
      if (!res.destroyed && !req.aborted) {
        const code = error instanceof LoginRecoveryError ? error.code : "LDAP_REQUIRED"
        res.writeHead(401, { "content-type": "application/json", "x-chipmate-auth-error": code })
          .end(JSON.stringify({ message: code === "LDAP_WAIT_TIMEOUT" ? "等待 LDAP 登录恢复超时，请稍后重试" : "请先登录 LDAP", code }))
      }
      return
    } finally {
      this.active.delete(waiting)
      res.off("close", cancelWaiting)
    }
    if (res.destroyed || req.aborted) return
    if (epoch !== this.epoch) {
      res.writeHead(401).end()
      return
    }
    if (path === "/status") {
      res.writeHead(204).end()
      return
    }
    const target = req.headers["x-chipmate-target"]
    if (path !== "/forward" || typeof target !== "string") {
      res.writeHead(400).end()
      return
    }
    const original = new URL(target)
    if (!validTarget(original)) {
      res.writeHead(400).end()
      return
    }
    const controller = new AbortController()
    this.active.add(controller)
    const cancel = () => {
      if (!res.writableFinished) controller.abort()
    }
    res.on("close", cancel)
    try {
      await this.forward(req, res, credentials, original, controller.signal, epoch)
    } finally {
      controller.abort()
      this.active.delete(controller)
      res.off("close", cancel)
    }
  }
  private async forward(
    req: IncomingMessage,
    res: ServerResponse,
    credentials: Credentials,
    original: URL,
    signal: AbortSignal,
    epoch: number,
  ) {
    const key = upstreamKey(req)
    if (typeof key !== "string" || !key) {
      res.writeHead(400).end()
      return
    }
    const metadata = metadataHeaders(req)
    const headers = requestHeaders(req, key, original)
    const body = await readBody(req)
    if (body === undefined) {
      res.writeHead(413).end()
      return
    }
    if (epoch !== this.epoch) {
      res.writeHead(401).end()
      return
    }
    const actor = {
      server: credentials.server,
      userId: credentials.userId ?? "",
      ...(credentials.name ? { name: credentials.name } : {}),
    }
    const started = performance.now()
    const record = requestRecord(metadata, body, req, original, key)
    const save = async (value: AiRecord) => {
      try {
        await this.statistics?.record(actor, value)
      } catch {
        if (this.statistics) this.statistics.state.error = "统计写入失败，AI 调用继续"
      }
    }
    await Promise.race([
      save({ ...record, qaKind: undefined }),
      new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, 100)
        timer.unref()
      }),
    ])
    if (signal.aborted || epoch !== this.epoch) {
      void save({
        ...record,
        qaKind: undefined,
        outcome: "cancelled",
        finishedAt: Date.now(),
        durationMs: Math.round(performance.now() - started),
        unknownReason: "cancelled",
      })
      return
    }
    let ended = false
    let interrupted = false
    let usage: AiUsage | undefined
    let status: number | undefined
    let upstream: string | undefined
    const markLimit = (kind: NonNullable<AiRecord["limitKind"]>) => {
      if (!record.qaKind || record.limitKind) return
      record.limitKind = kind
      record.limitedAt = Math.max(Date.now(), record.startedAt)
      void save({ ...record, status })
    }
    try {
      const response = await this.fetcher(original, {
        method: req.method ?? "GET",
        headers,
        redirect: "error",
        signal,
        ...(req.method !== "GET" ? { body: new Uint8Array(body) } : {}),
      })
      status = response.status
      if (status === 429) markLimit("http")
      usage = new AiUsage(response.headers.get("content-type")?.includes("text/event-stream") ?? false, () => {
        if (status !== undefined && status >= 200 && status < 300) markLimit("stream")
      })
      upstream = safeValue(response.headers.get("x-request-id") ?? response.headers.get("x-new-api-request-id"), key)
      res.writeHead(
        response.status,
        Object.fromEntries(
          [...response.headers]
            .filter(([name]) => ["content-type", "retry-after", "retry-after-ms"].includes(name))
            .concat([["x-request-id", record.id]]),
        ),
      )
      const observer = new Transform({
        transform(chunk, _encoding, callback) {
          usage!.push(chunk)
          callback(null, chunk)
        },
      })
      if (response.body) {
        const source = Readable.fromWeb(response.body as unknown as import("node:stream/web").ReadableStream)
        source.on("error", () => {
          if (!signal.aborted) interrupted = true
        })
        await pipeline(source, observer, res, { signal })
      } else res.end()
      usage.end()
      ended = true
    } finally {
      const outcome = resultOutcome(ended, status, usage, res, signal.aborted && !interrupted)
      void save(finishRecord(record, started, outcome, status, usage, upstream, ended))
    }
  }
}
function equal(supplied: string | string[] | undefined, expected: string) {
  return (
    typeof supplied === "string" &&
    Buffer.byteLength(supplied) === Buffer.byteLength(expected) &&
    timingSafeEqual(Buffer.from(supplied), Buffer.from(expected))
  )
}
function metadataHeaders(req: IncomingMessage) {
  const headers = new Headers()
  for (const name of [
    "content-type",
    "anthropic-version",
    "anthropic-beta",
    "x-chipmate-session",
    "x-chipmate-root-session",
    "x-chipmate-parent-session",
    "x-session-id",
    "x-chipmate-operation",
    "x-chipmate-attempt",
    "x-chipmate-feature",
    "x-chipmate-qa",
    "x-chipmate-provider",
  ]) {
    const value = req.headers[name]
    if (typeof value === "string") headers.set(name, value)
  }
  return headers
}
async function readBody(req: IncomingMessage) {
  const chunks: Buffer[] = []
  let length = 0
  for await (const chunk of req) {
    length += chunk.length
    if (length > 50 * 1024 * 1024) return
    chunks.push(chunk)
  }
  return Buffer.concat(chunks)
}

function validTarget(url: URL) {
  return (
    aiPath.test(url.pathname) &&
    !url.username &&
    !url.password &&
    !url.hash &&
    (url.protocol === "https:" || url.protocol === "http:")
  )
}

function requestHeaders(req: IncomingMessage, key: string, original: URL) {
  const headers = new Headers()
  for (const [name, value] of Object.entries(req.headers)) {
    if (
      typeof value === "string" &&
      !name.startsWith("x-chipmate-") &&
      ![
        "host",
        "connection",
        "content-length",
        "transfer-encoding",
        "authorization",
        "x-api-key",
        "api-key",
        "cookie",
        "x-session-id",
        "proxy-authorization",
        "proxy-connection",
      ].includes(name)
    )
      headers.set(name, value)
  }
  headers.set("authorization", `Bearer ${key}`)
  if (original.pathname.endsWith("/messages")) headers.set("x-api-key", key)

  return headers
}

function requestRecord(metadata: Headers, body: Buffer, req: IncomingMessage, original: URL, key: string): AiRecord {
  const safe = (value: unknown) => safeValue(value, key)
  const field = (name: string) => {
    try {
      return safe(decodeURIComponent(metadata.get(name) ?? "")) || undefined
    } catch {
      return undefined
    }
  }
  let model: string | undefined
  try {
    model = safe(JSON.parse(body.toString()).model)
  } catch {
    model = safe(multipartModel(body, req.headers["content-type"]))
  }
  const qa = metadata.get("x-chipmate-qa")
  const record: AiRecord = {
    ...(req.method === "POST" && (qa === "session" || qa === "compaction") ? { qaKind: qa } : {}),
    id: randomUUID(),
    startedAt: Date.now(),
    outcome: "pending",
    feature: field("x-chipmate-feature") ?? original.pathname.split("/").slice(-2).join("/"),
    ...(model ? { model } : {}),
    provider: field("x-chipmate-provider") ?? original.hostname,
    operationId: field("x-chipmate-operation") ?? randomUUID(),
    sessionId: field("x-chipmate-session") ?? field("x-session-id"),
    parentSessionId: field("x-chipmate-parent-session"),
    rootSessionId: field("x-chipmate-root-session"),
    ...(/^\d{1,6}$/u.test(metadata.get("x-chipmate-attempt") ?? "")
      ? { attempt: Number(metadata.get("x-chipmate-attempt")) }
      : {}),
  }
  return record
}

function safeValue(value: unknown, key: string) {
  return typeof value === "string" &&
    value.length <= 256 &&
    ![...value].some((c) => c.charCodeAt(0) < 32) &&
    !value.includes(key)
    ? value
    : undefined
}

function resultOutcome(
  ended: boolean,
  status: number | undefined,
  usage: AiUsage | undefined,
  res: ServerResponse,
  cancelled: boolean,
): AiRecord["outcome"] {
  if (!ended) return cancelled ? "cancelled" : "unknown"
  if ((status ?? 0) >= 400 || usage?.failed) return "failed"
  if (usage && !usage.complete && res.getHeader("content-type")?.toString().includes("text/event-stream"))
    return "unknown"
  return "success"
}

function upstreamKey(req: IncomingMessage) {
  return req.headers.authorization?.replace(/^Bearer /u, "") ?? req.headers["x-api-key"]
}
function finishRecord(
  record: AiRecord,
  started: number,
  outcome: AiRecord["outcome"],
  status: number | undefined,
  usage: AiUsage | undefined,
  upstream: string | undefined,
  ended: boolean,
): AiRecord {
  return {
    ...record,
    outcome,
    finishedAt: Math.max(Date.now(), record.limitedAt ?? record.startedAt),
    durationMs: Math.max(0, Math.round(performance.now() - started)),
    status,
    inputTokens: usage?.inputTokens,
    outputTokens: usage?.outputTokens,
    upstreamRequestId: upstream,
    unknownReason: outcome === "cancelled" ? "cancelled" : !ended ? "transport_interrupted" : usage?.unknownReason,
  }
}
