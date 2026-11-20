import { exec } from "../../util/process"
import path from "node:path"
import { readFile, readdir } from "node:fs/promises"
import { resolveStorageLocation } from "@opencode-ai/core/chipmate/storage-migration/location"
type ProcessIdentity = { pid: number; started: string }

export async function processIdentity(pid: number): Promise<ProcessIdentity | undefined> {
  if (!Number.isSafeInteger(pid) || pid <= 0) throw new Error("进程标识无效")
  if (process.platform === "win32") {
    const script = `$p=Get-CimInstance Win32_Process -Filter 'ProcessId=${pid}'; if($p){$p.CreationDate.ToUniversalTime().ToString('o')}`
    const result = await exec("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], {
      timeout: 10000,
    })
    const started = result.stdout.trim()
    return started ? { pid, started } : undefined
  }
  try {
    const result = await exec("ps", ["-p", String(pid), "-o", "lstart="], { timeout: 10000 })
    const started = result.stdout.trim()
    return started ? { pid, started } : undefined
  } catch (error) {
    if ((error as { code?: number }).code === 1) return undefined
    throw error
  }
}

export function extensionHostPids(status: string) {
  const result = new Set<number>()
  for (const line of status.split(/\r?\n/)) {
    const match = /^\s*[\d.]+\s+[\d.]+\s+(\d+)\s+.*(?:extensionHost|extension-host)/i.exec(line)
    if (match) result.add(Number(match[1]))
  }
  if (!result.size) throw new Error("无法确认 VS Code 扩展宿主清单，已延后数据优化")
  return result
}

export async function localHostPids(appRoot: string, source: string) {
  let directory = path.dirname(source)
  for (let depth = 0; depth < 6 && path.basename(directory) !== "User"; depth++) directory = path.dirname(directory)
  if (path.basename(directory) !== "User") throw new Error("无法确认当前 VS Code 用户数据目录")
  const userData = path.dirname(directory)
  const windows = process.platform === "win32"
  const cli = process.platform === "linux" ? path.resolve(appRoot, "../../bin/code") : path.join(appRoot, "bin", "code")
  const command = windows ? process.execPath : cli
  const args = [
    ...(windows ? [path.join(appRoot, "out", "cli.js")] : []),
    "--status",
    ...(process.platform === "linux" && process.getuid?.() === 0 ? ["--no-sandbox"] : []),
    `--user-data-dir=${userData}`,
  ]
  const result = await exec(command, args, {
    env: { ...process.env, ...(windows ? { ELECTRON_RUN_AS_NODE: "1" } : {}) },
    timeout: 15000,
    maxBuffer: 1024 * 1024,
  })
  return extensionHostPids(result.stdout)
}

async function userProcesses() {
  const uid = process.geteuid?.()
  if (uid === undefined || !Number.isSafeInteger(uid) || uid < 0) {
    throw new Error("无法确认当前系统账号，已延后数据优化")
  }
  // 独立账号的 globalStorage 不参与本用户的迁移；禁止用全服务器清单协调窗口。
  return exec("ps", ["-u", String(uid), "-o", "pid=,args="], { timeout: 10000, maxBuffer: 1024 * 1024 })
}

async function registeredScope(source: string, pid: number) {
  const location = await resolveStorageLocation(source)
  const base = path.dirname(path.dirname(location.control))
  let names: string[]
  try {
    names = await readdir(base)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return
    throw error
  }
  for (const name of names) {
    if (!/^[a-f0-9]{20}$/.test(name)) continue
    try {
      const record = JSON.parse(await readFile(path.join(base, name, "control", "participants", `${pid}.json`), "utf8"))
      if (record.id !== name || record.pid !== pid) continue
      const current = await processIdentity(pid)
      if (current?.started === record.started) return record.id as string
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error
    }
  }
}

export async function scopeHostPids(hosts: Set<number>, source: string) {
  const location = await resolveStorageLocation(source)
  const result = new Set<number>()
  for (const pid of hosts) {
    const scope = await registeredScope(source, pid)
    if (!scope || scope === location.id) result.add(pid)
  }
  return result
}

export async function assertNoBackends(excluded: number[] = [], source = "") {
  const quoted = source.replaceAll("'", "''")
  const result =
    process.platform === "win32"
      ? await exec(
          "powershell.exe",
          [
            "-NoProfile",
            "-NonInteractive",
            "-Command",
            `$scope='${quoted}'; Get-CimInstance Win32_Process | Where-Object {($_.Name -match '^chipmate(?:-indexer)?(?:-arm64)?\\.exe$' -or ($scope -and $_.CommandLine -and $_.CommandLine.IndexOf($scope,[StringComparison]::OrdinalIgnoreCase) -ge 0)) -and $_.CommandLine -notmatch 'storage-(migrate|verify|claim-legacy)'} | Select-Object -ExpandProperty ProcessId`,
          ],
          { timeout: 10000 },
        )
      : await userProcesses()
  for (const line of result.stdout.split("\n")) {
    const match = /^\s*(\d+)(?:\s+(.*))?$/.exec(line)
    if (!match || excluded.includes(Number(match[1]))) continue
    if (/\bstorage-(?:migrate|verify|claim-legacy)\b/.test(match[2] ?? "")) continue
    const mentioned = /(?:^|\/)chipmate(?:-indexer)?(?:-arm64)?(?:\s|$)/.test(match[2] ?? "")
    if (
      process.platform !== "win32" &&
      !(source && match[2]?.includes(source)) &&
      !(mentioned && (await backendExecutable(Number(match[1]))))
    )
      continue
    if (source) {
      const scope = await registeredScope(source, Number(match[1]))
      if (scope && scope !== (await resolveStorageLocation(source)).id) continue
    }
    throw new Error(`ChipMate 后端仍在运行（PID ${match[1]}），数据优化将在相关进程正常退出后继续`)
  }
}

async function backendExecutable(pid: number) {
  try {
    const result = await exec("ps", ["-p", String(pid), "-o", "comm="], { timeout: 10000 })
    return /(?:^|\/)chipmate(?:-indexer)?(?:-arm64)?$/.test(result.stdout.trim())
  } catch (error) {
    if ((error as { code?: number }).code === 1) return false
    throw error
  }
}

export async function remoteHostPids(source?: string) {
  const result = await userProcesses()
  const hosts = new Set<number>()
  for (const line of result.stdout.split("\n")) {
    const match = /^\s*(\d+)\s+.*--type=extensionHost(?:\s|$)/.exec(line)
    if (match) hosts.add(Number(match[1]))
  }
  if (!hosts.size) throw new Error("无法确认远程扩展宿主清单")
  return source ? scopeHostPids(hosts, source) : hosts
}
