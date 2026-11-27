import path from "node:path"
import os from "node:os"
import { randomUUID } from "node:crypto"
import { readFile, readdir, unlink } from "node:fs/promises"
import { execFile } from "node:child_process"
import { promisify } from "node:util"
import { durable, exists } from "./files"
import type { StorageLocation } from "./location"
import { readState } from "./transaction"

export type Identity = { pid: number; started: string; instance: string }
export type Participant = Identity & {
  protocol: 2
  registration: string
  host: string
  id: string
  source: string
  directory: string
  generation: number
  version: string
  role: "extension" | "backend" | "indexer" | "worker"
  mode: "starting" | "legacy" | "current" | "paused"
  request?: string
}
export type Coordination = Identity & {
  protocol: 2
  host: string
  id: string
  scope: string
  generation: number
  created: number
  deadline: number
  requester: number
  status: "pending" | "migrating" | "cancelled" | "complete"
  reload?: boolean
}
export type Blocker = { pid: number; role: string; reason: string; directory: string }
const execute = promisify(execFile)
export const safetyCheckTimeoutMs = process.platform === "win32" ? 15_000 : 5_000

export async function identity(pid: number): Promise<Identity | undefined> {
  if (!Number.isSafeInteger(pid) || pid <= 0) throw new Error("进程标识无效")
  try {
    if (process.platform === "win32") {
      const result = await execute(
        "powershell.exe",
        [
          "-NoProfile",
          "-NonInteractive",
          "-Command",
          `$p=Get-CimInstance Win32_Process -Filter 'ProcessId=${pid}'; if($p){$p.CreationDate.ToUniversalTime().ToString('o')}`,
        ],
        { windowsHide: true, timeout: 3000 },
      )
      const started = result.stdout.trim()
      return started ? { pid, started, instance: started } : undefined
    }
    const result = await execute("ps", ["-p", String(pid), "-o", "lstart="], { timeout: 3000 })
    const started = result.stdout.trim()
    if (!started) return
    if (process.platform !== "linux") return { pid, started, instance: started }
    const record = await readFile(`/proc/${pid}/stat`, "utf8")
    const ticks = record.slice(record.lastIndexOf(")") + 2).split(/\s+/)[19]
    const boot = (await readFile("/proc/sys/kernel/random/boot_id", "utf8")).trim()
    return { pid, started, instance: `${boot}:${ticks}` }
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === "ENOENT" || code === "ESRCH" || (error as { code?: number }).code === 1) return
    throw error
  }
}

export async function live(record: { pid: number; started: string; instance?: string }) {
  const actual = await identity(record.pid)
  return actual && (record.instance ? actual.instance === record.instance : actual.started === record.started)
}

export async function withStorageLock<T>(location: StorageLocation, run: () => Promise<T>, timeout = 5000): Promise<T> {
  const { mkdir } = await import("node:fs/promises")
  await mkdir(location.control, { recursive: true, mode: 0o700 })
  const specifier = ["bun", "sqlite"].join(":")
  const { Database } = (await import(specifier)) as {
    Database: new (file: string) => { exec(sql: string): unknown; close(): void }
  }
  const database = new Database(path.join(location.control, "migration-lock.db"))
  const deadline = Date.now() + timeout
  try {
    database.exec("PRAGMA busy_timeout=0")
    for (;;) {
      try {
        database.exec("BEGIN EXCLUSIVE")
        break
      } catch (error) {
        if (!/locked|busy/i.test(String(error))) throw error
        if (Date.now() >= deadline) throw new Error("同一数据目录正在执行迁移，请等待当前操作完成")
        await new Promise((resolve) => setTimeout(resolve, 50))
      }
    }
    return await run()
  } finally {
    database.close()
  }
}

export async function readCoordination(location: StorageLocation): Promise<Coordination | undefined> {
  try {
    const value = JSON.parse(await readFile(path.join(location.control, "retry.json"), "utf8")) as Coordination
    if (value.protocol !== 2) return
    if (value.host && value.host !== os.hostname())
      throw new Error("检测到其他主机的数据协调记录，不能自动迁移共享目录")
    if (
      value.scope !== location.id ||
      value.generation !== location.generation ||
      !value.id ||
      !value.instance ||
      !Number.isSafeInteger(value.pid) ||
      value.pid <= 0 ||
      !Number.isFinite(value.deadline) ||
      !["pending", "migrating", "cancelled", "complete"].includes(value.status)
    )
      throw new Error("数据协调记录与当前目录不一致")
    return value
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return
    throw error
  }
}

export async function beginCoordination(location: StorageLocation, owner: Identity, interactive = false) {
  return withStorageLock(location, async () => {
    const current = await readCoordination(location)
    if (
      current &&
      (current.status === "migrating" || (current.status === "pending" && current.deadline > Date.now())) &&
      (await live(current))
    )
      return current
    const request: Coordination = {
      ...owner,
      protocol: 2,
      host: os.hostname(),
      id: randomUUID(),
      scope: location.id,
      generation: location.generation,
      created: Date.now(),
      // 宿主回复停写后，CLI 还要核对参与者并取得排他锁。
      deadline: Date.now() + (interactive ? 60_000 : safetyCheckTimeoutMs + 5000),
      requester: owner.pid,
      status: "pending",
    }
    await durable(path.join(location.control, "retry.json"), request)
    return request
  })
}

async function windowsParticipantStarts(pids: Set<number>) {
  const starts = new Map<number, string>()
  if (!pids.size) return starts
  const result = await execute(
    "powershell.exe",
    [
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      "$ErrorActionPreference='Stop'; Get-CimInstance Win32_Process -Property ProcessId,CreationDate | ForEach-Object { $date=if($_.CreationDate){$_.CreationDate.ToUniversalTime().ToString('o')}; \"$($_.ProcessId)`t$date\" }",
    ],
    { windowsHide: true, timeout: 10000 },
  )
  for (const line of result.stdout.split(/\r?\n/)) {
    const [key, started] = line.split("\t")
    const pid = Number(key)
    if (!pids.has(pid)) continue
    if (!started) throw new Error(`无法确认数据写入者的进程身份（PID ${pid}）`)
    starts.set(pid, started)
  }
  return starts
}

export async function participants(location: StorageLocation) {
  const records: Participant[] = []
  const directory = path.join(location.control, "participants")
  if (!(await exists(directory))) return []
  for (const name of await readdir(directory)) {
    if (!/^\d+\.json$/.test(name)) continue
    let record: Participant
    try {
      record = JSON.parse(await readFile(path.join(directory, name), "utf8"))
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue
      throw error
    }
    if (
      record.id !== location.id || record.pid !== Number(name.slice(0, -5)) ||
      !Number.isSafeInteger(record.pid) || record.pid <= 0 || !record.started
    )
      throw new Error("数据写入者登记损坏，已停止自动迁移")
    if (record.host && record.host !== os.hostname())
      throw new Error("检测到其他主机的数据写入者，不能自动迁移共享目录")
    records.push(record)
  }
  // 反复重载可能留下已退出宿主的登记。Windows 一次查询进程快照，避免为每条登记启动 PowerShell。
  const starts = process.platform === "win32"
    ? await windowsParticipantStarts(new Set(records.map((record) => record.pid)))
    : undefined
  const result: Array<Participant & { alive: boolean }> = []
  for (const record of records) {
    const alive = starts ? starts.get(record.pid) === (record.instance || record.started) : Boolean(await live(record))
    result.push({ ...record, alive })
  }
  return result
}

export async function blockers(location: StorageLocation, excluded: number[] = []): Promise<Blocker[]> {
  return (await participants(location))
    .filter(
      (record) =>
        record.alive &&
        !excluded.includes(record.pid) &&
        !(record.role === "extension" && record.mode === "starting") &&
        !(record.protocol !== 2 && record.mode === "starting"),
    )
    .map((record) => ({
      pid: record.pid,
      role: record.role ?? "extension",
      directory: location.source,
      reason: record.protocol === 2 ? "相关进程尚未停止数据写入" : "旧版本进程尚未退出",
    }))
}

export async function registerParticipant(
  location: StorageLocation,
  owner: Identity,
  role: Participant["role"],
  mode: Participant["mode"],
  version: string,
) {
  return withStorageLock(location, async () => {
    const { stat } = await import("node:fs/promises")
    if (process.platform !== "win32" && (await exists(location.source))) {
      const owner = (await stat(location.source)).uid
      if (owner !== process.geteuid?.()) throw new Error("该数据目录属于其他系统账号，不支持跨账号共同迁移")
    }
    let request = await readCoordination(location)
    if (request?.status === "pending" && request.deadline <= Date.now()) {
      await finishCoordination(location, request, "cancelled")
      request = undefined
    }
    if (mode !== "starting" && request && ["pending", "migrating"].includes(request.status) && (await live(request)))
      throw new Error("数据目录正在协调停写，请等待当前迁移完成")
    const state = await readState(location)
    if (mode === "legacy" && state && ["source-moved", "committed", "complete"].includes(state.phase))
      throw new Error("数据目录已经开始切换，不能恢复旧位置写入")
    const record: Participant = {
      ...owner,
      protocol: 2,
      registration: randomUUID(),
      host: os.hostname(),
      id: location.id,
      source: location.source,
      directory: location.directory,
      generation: location.generation,
      role,
      mode,
      version,
    }
    await durable(path.join(location.control, "participants", `${owner.pid}.json`), record)
    return record
  })
}

export async function finishCoordination(
  location: StorageLocation,
  request: Coordination,
  status: "cancelled" | "complete",
) {
  const current = await readCoordination(location)
  if (current?.id !== request.id || current.instance !== request.instance) throw new Error("数据协调请求已经变化")
  await durable(path.join(location.control, "retry.json"), { ...current, status })
}

export async function unregister(location: StorageLocation, owner: Identity & { registration: string }) {
  const file = path.join(location.control, "participants", `${owner.pid}.json`)
  try {
    const record = JSON.parse(await readFile(file, "utf8")) as Participant
    if (record.instance === owner.instance && record.registration === owner.registration) await unlink(file)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error
  }
}
