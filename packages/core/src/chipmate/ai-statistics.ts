import { createHash, randomUUID } from "node:crypto"
import { mkdir, open, readdir, readFile, rename, unlink, stat } from "node:fs/promises"
import { join } from "node:path"
import { createServer, type Server } from "node:net"
import { refreshLock } from "./refresh-lock"
import type { AiRecord, AiActor, AiStatisticsState } from "@opencode-ai/core/chipmate/ai-record"

type Entry = { actor: AiActor; record: AiRecord; installationId: string; pid: number; port: number }
type Identity = AiActor & { token: string; generation: number }
const hash = (value: string) => createHash("sha256").update(value).digest("hex")
const gone = (error: unknown) => (error as NodeJS.ErrnoException).code === "ENOENT"
export class AiStatistics {
  readonly owner = randomUUID()
  readonly state: AiStatisticsState = { pending: 0, lost: 0 }
  private memory = new Map<string, Entry>()
  private writes = Promise.resolve()
  private timer?: ReturnType<typeof setInterval>
  private retry?: ReturnType<typeof setTimeout>
  private more = false
  private active: Promise<void> | undefined
  private controller: AbortController | undefined
  private lease: Server | undefined
  private port = 0
  private initialized = false
  private reported = 0
  private failures = 0
  private next = 0
  private stopped = false
  private installation = ""
  constructor(
    readonly root: string,
    private identity: () => Promise<Identity>,
    private changed: () => void = () => {},
    private options = { bytes: 100 * 1024 * 1024, records: 50000, memory: 1000 },
  ) {}
  async start() {
    this.timer = setInterval(() => {
      void this.flush()
    }, 30000)
    this.timer.unref()
    await this.initialize()
  }
  private async initialize() {
    if (this.initialized) return
    if (!this.lease) {
      this.lease = createServer((socket) => socket.destroy())
      await new Promise<void>((resolve, reject) => {
        this.lease!.once("error", reject)
        this.lease!.listen(0, "127.0.0.1", resolve)
      })
      this.port = (this.lease.address() as import("node:net").AddressInfo).port
      this.lease.unref()
    }
    await mkdir(this.root, { recursive: true, mode: 0o700 })
    const path = join(this.root, "installation")
    await this.lock(async () => {
      try {
        this.installation = (await readFile(path, "utf8")).trim()
      } catch (error) {
        if (!gone(error)) throw error
        this.installation = randomUUID()
        await atomic(path, this.installation)
      }
      if (!/^[a-f0-9-]{36}$/u.test(this.installation)) throw new Error("安装标识损坏")
      const files = await this.files(this.root)
      await atomic(
        join(this.root, "quota"),
        JSON.stringify({ count: files.length, bytes: files.reduce((n, f) => n + f.size, 0) }),
      )
      this.state.pending = files.filter((f) => f.path.endsWith(".ready")).length
      try {
        const health = JSON.parse(await readFile(join(this.root, "health"), "utf8")) as AiStatisticsState
        this.state.lost += Number.isSafeInteger(health.lost) ? health.lost : 0
        this.reported = this.state.lost
        this.state.lastSuccess = health.lastSuccess
      } catch (error) {
        if (!gone(error)) this.state.error = "统计状态恢复失败"
      }
      this.initialized = true
    })
  }
  private lock<T>(task: () => Promise<T>) {
    return refreshLock(`ai-queue:${this.root}`, task, 5)
  }
  private directory(actor: AiActor) {
    return join(this.root, hash(actor.server), hash(actor.userId), this.owner)
  }
  private enqueue(task: () => Promise<void>) {
    this.writes = this.writes.then(task).catch(() => {
      this.state.error = "统计写入失败，AI 调用继续"
      this.changed()
    })
    return this.writes
  }
  record(actor: AiActor, record: AiRecord) {
    const entry = {
      actor: { ...actor },
      record: { ...record },
      installationId: this.installation,
      pid: process.pid,
      port: this.port,
    }
    // 显式复制身份白名单，绝不把调用方携带的访问令牌序列化。
    entry.actor = { server: actor.server, userId: actor.userId, ...(actor.name ? { name: actor.name } : {}) }
    if (this.memory.has(record.id) || this.memory.size < this.options.memory) this.memory.set(record.id, entry)
    else {
      if (record.outcome !== "pending") this.state.lost++
      this.state.error = "统计补偿队列已满"
      this.changed()
      return Promise.resolve()
    }
    return this.enqueue(async () => {
      await this.persist(entry)
      if (this.memory.get(record.id) === entry) this.memory.delete(record.id)
    })
  }
  private async persist(entry: Entry) {
    await this.initialize()
    entry.installationId = this.installation
    entry.port = this.port
    await this.lock(async () => {
      const directory = this.directory(entry.actor)
      await mkdir(directory, { recursive: true, mode: 0o700 })
      const pending = join(directory, entry.record.id + ".pending")
      const ready = join(directory, entry.record.id + ".ready")
      if (entry.record.outcome === "pending") {
        try {
          await stat(ready)
          return
        } catch (error) {
          if (!gone(error)) throw error
        }
      }
      const bytes = JSON.stringify(entry)
      const quota = JSON.parse(await readFile(join(this.root, "quota"), "utf8")) as { count: number; bytes: number }
      const complete = await stat(ready).catch((error) => {
        if (!gone(error)) throw error
        return undefined
      })
      const previous =
        complete ??
        (await stat(pending).catch((error) => {
          if (!gone(error)) throw error
          return undefined
        }))
      const size = Buffer.byteLength(bytes)
      if (
        (!previous && quota.count >= this.options.records) ||
        quota.bytes - (previous?.size ?? 0) + size > this.options.bytes
      )
        throw new Error("统计队列已满")
      const target = entry.record.outcome === "pending" ? pending : ready
      await atomic(target, bytes)
      if (entry.record.outcome !== "pending")
        await unlink(pending).catch((error) => {
          if (!gone(error)) throw error
        })
      await atomic(
        join(this.root, "quota"),
        JSON.stringify({ count: quota.count + (previous ? 0 : 1), bytes: quota.bytes - (previous?.size ?? 0) + size }),
      )
      if (entry.record.outcome !== "pending" && !complete) this.state.pending++
      this.changed()
      if (this.state.pending >= 100 && !this.active)
        setImmediate(() => {
          void this.flush()
        })
    })
  }
  private async files(root: string): Promise<{ path: string; size: number; time: number }[]> {
    const entries = await readdir(root, { withFileTypes: true }).catch((error) => {
      if (gone(error)) return []
      throw error
    })
    const result: { path: string; size: number; time: number }[] = []
    for (const item of entries) {
      const path = join(root, item.name)
      if (item.isDirectory()) result.push(...(await this.files(path)))
      else if (/\.(pending|ready)$/u.test(item.name)) {
        const info = await stat(path).catch((error) => {
          if (gone(error)) return undefined
          throw error
        })
        if (info) result.push({ path, size: info.size, time: info.mtimeMs })
      }
    }
    return result
  }
  flush(force = false, signal?: AbortSignal, frozen?: Identity) {
    if (this.active) return this.active
    if (this.stopped || (!force && Date.now() < this.next)) return Promise.resolve()
    clearTimeout(this.retry)
    this.more = false
    this.controller = new AbortController()
    const combined = AbortSignal.any([this.controller.signal, ...(signal ? [signal] : [])])
    this.active = this.upload(combined, frozen)
      .catch(() => {
        this.state.error ||= "统计尚未同步，稍后自动重试"
        this.next =
          Date.now() + Math.min(300000, 5000 * 2 ** Math.min(this.failures++, 6) * (0.8 + Math.random() * 0.4))
        if(!this.stopped) { this.retry=setTimeout(()=>{void this.flush()},Math.max(1,this.next-Date.now()));this.retry.unref() }
        this.changed()
      })
      .finally(async () => {
        await this.health()
        this.active = undefined
        if(this.more&&!this.stopped)setImmediate(()=>{void this.flush()})
      })
    return this.active
  }
  private async upload(signal?: AbortSignal, frozen?: Identity) {
    await this.writes
    signal?.throwIfAborted()
    await this.initialize()
    for (const entry of [...this.memory.values()]) {
      try {
        await this.persist(entry)
        if (this.memory.get(entry.record.id) === entry) this.memory.delete(entry.record.id)
      } catch {
        this.state.error = "统计写入失败，AI 调用继续"
        break
      }
    }
    for (const file of await this.files(this.root)) {
      if (Date.now() - file.time <= 90 * 86400000) continue
      await this.remove(file.path)
      this.state.lost++
    }
    const actor = frozen ?? (await this.identity())
    const directory = join(this.root, hash(actor.server), hash(actor.userId))
    await refreshLock(`ai-statistics:${directory}`, async () => {
      signal?.throwIfAborted()
      const batch = await this.collect(directory, actor)
      this.state.pending = (await this.files(this.root)).filter((item) => item.path.endsWith(".ready")).length
      this.changed()
      if (!batch.length) return
      const current = frozen ?? (await this.identity())
      signal?.throwIfAborted()
      if (current.server !== actor.server || current.userId !== actor.userId || current.generation !== actor.generation)
        throw new Error("账号已改变")
      const response = await fetch(`${actor.server}/api/v1/ai/requests/batch`, {
        method: "POST",
        headers: { authorization: `Bearer ${current.token}`, "content-type": "application/json" },
        redirect: "error",
        signal: AbortSignal.any([AbortSignal.timeout(10000), ...(signal ? [signal] : [])]),
        body: JSON.stringify({
          schemaVersion: batch.some(({ entry }) => entry.record.qaKind !== undefined) ? 2 : 1,
          installationId: this.installation,
          expectedUserId: actor.userId,
          records: batch.map((item) => item.entry.record),
        }),
      })
      if (!response.ok) {
        this.state.error =
          response.status === 404 || response.status === 410
            ? "服务端尚未升级，记录保留待报"
            : `统计上报失败（${response.status}），AI 调用不受影响`
        throw new Error("上报失败")
      }
      const ack = (await response.json()) as {
        accepted: string[]
        duplicates: string[]
        rejected: { id: string; reason: string }[]
      }
      if (!Array.isArray(ack.accepted) || !Array.isArray(ack.duplicates) || !Array.isArray(ack.rejected))
        throw new Error("确认格式无效")
      for (const item of batch) {
        if ([...ack.accepted, ...ack.duplicates].includes(item.entry.record.id)) await this.remove(item.path)
        else if (ack.rejected.some((value) => value.id === item.entry.record.id)) {
          await this.remove(item.path)
          this.state.lost++
        }
      }
      this.more = batch.length===100
      this.failures = 0
      this.next = 0
      this.state.error = undefined
      this.state.lastSuccess = Date.now()
      this.state.pending = (await this.files(this.root)).filter((item) => item.path.endsWith(".ready")).length
      this.changed()
    })
  }
  private async collect(directory: string, actor: AiActor) {
    const files = await this.files(directory)
    const batch: { path: string; entry: Entry }[] = []
    let size = 512
    for (const file of files) {
      if (Date.now() - file.time > 90 * 86400000) {
        await this.remove(file.path)
        this.state.lost++
        continue
      }
      let entry: Entry
      try {
        entry = JSON.parse(await readFile(file.path, "utf8"))
      } catch {
        this.state.error = "统计文件损坏"
        continue
      }
      if (
        !entry?.actor ||
        !entry.record ||
        entry.actor.server !== actor.server ||
        entry.actor.userId !== actor.userId
      ) {
        this.state.error = "统计文件身份无效"
        continue
      }
      if (file.path.endsWith(".pending")) {
        // 只有操作系统确认属主已经退出才能恢复，心跳延迟和新窗口启动都不能充当退出证据。
        if (!(await ended(entry.port))) continue
        await this.recover(file, entry)
        continue
      }
      if (entry.installationId !== this.installation) {
        this.state.error = "统计安装标识不匹配"
        continue
      }
      const length = Buffer.byteLength(JSON.stringify(entry.record))
      if (length > 1000000) {
        await this.remove(file.path)
        this.state.lost++
        continue
      }
      if (batch.length >= 100 || size + length > 1048000) break
      batch.push({ path: file.path, entry })
      size += length
    }
    return batch
  }
  private async recover(file: { path: string; size: number }, entry: Entry) {
    entry.record = {
      ...entry.record,
      outcome: "unknown",
      finishedAt: Math.max(Date.now(), entry.record.limitedAt ?? entry.record.startedAt),
      durationMs: Math.max(0, Date.now() - entry.record.startedAt),
      unknownReason: "process_exit",
    }
    const ready = file.path.replace(/\.pending$/u, ".ready")
    await this.lock(async () => {
      let existed = false
      try {
        await stat(ready)
        existed = true
      } catch (error) {
        if (!gone(error)) throw error
        await atomic(ready, JSON.stringify(entry))
      }
      await unlink(file.path).catch((error) => {
        if (!gone(error)) throw error
      })
      const quota = JSON.parse(await readFile(join(this.root, "quota"), "utf8")) as {
        count: number
        bytes: number
      }
      const updated = await stat(ready)
      await atomic(
        join(this.root, "quota"),
        JSON.stringify({
          count: quota.count - (existed ? 1 : 0),
          bytes: quota.bytes - file.size + (existed ? 0 : updated.size),
        }),
      )
    })
  }
  private async remove(path: string) {
    await this.lock(async () => {
      const file = await stat(path).catch((error) => {
        if (!gone(error)) throw error
        return undefined
      })
      if (!file) return
      await unlink(path)
      const quota = JSON.parse(await readFile(join(this.root, "quota"), "utf8")) as { count: number; bytes: number }
      await atomic(
        join(this.root, "quota"),
        JSON.stringify({ count: Math.max(0, quota.count - 1), bytes: Math.max(0, quota.bytes - file.size) }),
      )
    })
  }
  private async health() {
    if (!this.initialized) return
    try {
      await this.lock(async () => {
        const current = this.state.lost,
          base = this.reported
        const saved = await readFile(join(this.root, "health"), "utf8")
          .then((value) => JSON.parse(value) as AiStatisticsState)
          .catch((error) => {
            if (!gone(error)) throw error
            return { lost: 0, lastSuccess: 0 }
          })
        const lost = saved.lost + current - base
        const lastSuccess = Math.max(saved.lastSuccess ?? 0, this.state.lastSuccess ?? 0)
        await atomic(join(this.root, "health"), JSON.stringify({ lost, lastSuccess }))
        this.state.lost += lost - current
        this.reported = lost
        if (lastSuccess) this.state.lastSuccess = lastSuccess
      })
    } catch {
      this.state.error ||= "统计状态尚未保存"
    }
    this.changed()
  }
  cancelUpload() {
    this.controller?.abort()
  }
  async dispose() {
    if (this.stopped) return
    this.stopped = true
    clearInterval(this.timer)
    clearTimeout(this.retry)
    this.cancelUpload()
    await this.writes
    await this.health()
    if (this.lease?.listening) await new Promise<void>((resolve) => this.lease!.close(() => resolve()))
  }
}
async function ended(port: number) {
  if (!Number.isInteger(port) || port < 1 || port > 65535) return false
  const server = createServer((socket) => socket.destroy())
  return new Promise<boolean>((resolve) => {
    server.once("error", () => resolve(false))
    server.listen({ host: "127.0.0.1", port, exclusive: true }, () => server.close(() => resolve(true)))
  })
}
async function atomic(path: string, value: string) {
  const temporary = `${path}.${randomUUID()}.tmp`
  const file = await open(temporary, "wx", 0o600)
  try {
    try {
      await file.writeFile(value)
      await file.sync()
    } finally {
      await file.close()
    }
    await rename(temporary, path)
  } finally {
    await unlink(temporary).catch((error) => {
      if (!gone(error)) throw error
    })
  }
}
