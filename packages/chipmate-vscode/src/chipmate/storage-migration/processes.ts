import { exec } from "../../util/process"
import path from "node:path"
import { readFile, readdir, realpath } from "node:fs/promises"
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
  ]
  // Windows VS Code 根据路径的拼写选择诊断连接。扩展 URI 可能会把盘符转成小写。
  const profiles = windows ? new Set([await realpath(userData), userData]) : [userData]
  const results = await Promise.all(
    Array.from(profiles, (profile) =>
      exec(command, [...args, `--user-data-dir=${profile}`], {
        env: { ...process.env, ...(windows ? { ELECTRON_RUN_AS_NODE: "1" } : {}) },
        timeout: 15000,
        maxBuffer: 1024 * 1024,
      }),
    ),
  )
  return extensionHostPids(results.map((result) => result.stdout).join("\n"))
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

const backendName = /^chipmate(?:-indexer)?(?:-arm64)?(?:\.exe)?$/i
const cliName = /^chipmate(?:-arm64)?(?:\.exe)?$/i
const migrationCommands = new Set([
  "storage-migrate", "storage-verify", "storage-claim-legacy", "storage-register",
  "storage-request", "storage-control", "storage-status", "storage-audit",
])

// 只认可 CLI 的首个命令参数。目录、模型等后续参数中的同名字样仍属于业务进程。
async function isMigrationHelper(pid: number, executable: string, args: string) {
  if (!cliName.test(path.basename(executable)) || !args.includes("storage-")) return false
  if (process.platform === "linux" && !path.isAbsolute(executable)) {
    try {
      const argv = (await readFile(`/proc/${pid}/cmdline`, "utf8")).split("\0")
      return migrationCommands.has(argv[1] ?? "")
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return true // 进程已退出。
      return false // 无法读取真实参数时保留停写保护。
    }
  }
  const first = /^(?:"([^"]+)"|(\S+))\s+/.exec(args)
  const prefix = path.isAbsolute(executable) && args.startsWith(`${executable} `)
    ? executable.length + 1
    : first && cliName.test(path.basename(first[1] ?? first[2])) ? first[0].length : 0
  if (!prefix) return false
  const command = /^"?([a-z-]+)"?(?:\s|$)/.exec(args.slice(prefix).trimStart())?.[1]
  return migrationCommands.has(command ?? "")
}

async function* backendProcesses(source: string) {
  if (process.platform === "win32") {
    const result = await exec("powershell.exe", [
      "-NoProfile", "-NonInteractive", "-Command",
      "ConvertTo-Json -Compress -InputObject @(Get-CimInstance Win32_Process | Where-Object { $_.Name -match '^chipmate(?:-indexer)?(?:-arm64)?\\.exe$' } | Select-Object ProcessId, Name, CommandLine)",
    ], { timeout: 10000, maxBuffer: 1024 * 1024 })
    const processes = JSON.parse(result.stdout) as Array<{ ProcessId: number; Name: string; CommandLine?: string }>
    for (const item of processes) yield { pid: item.ProcessId, executable: item.Name, args: item.CommandLine ?? "" }
    return
  }
  const result = await userProcesses()
  for (const line of result.stdout.split("\n")) {
    const match = /^\s*(\d+)\s+(.*)$/.exec(line)
    if (!match) continue
    const pid = Number(match[1])
    const args = match[2]
    if (!/(?:^|\/)chipmate(?:-indexer)?(?:-arm64)?(?:\s|"|$)/.test(args) && !(source && args.includes(source))) continue
    const executable = await backendExecutable(pid)
    if (executable) yield { pid, executable, args }
  }
}

export async function assertNoBackends(excluded: number[] = [], source = "") {
  for await (const { pid, executable, args } of backendProcesses(source)) {
    if (excluded.includes(pid) || (await isMigrationHelper(pid, executable, args))) continue
    if (source) {
      const scope = await registeredScope(source, pid)
      if (scope && scope !== (await resolveStorageLocation(source)).id) continue
    }
    throw new Error(`ChipMate 后端仍在运行（PID ${pid}），数据优化将在相关进程正常退出后继续`)
  }
}

async function backendExecutable(pid: number) {
  try {
    const result = await exec("ps", ["-p", String(pid), "-o", "comm="], { timeout: 10000 })
    const executable = result.stdout.trim()
    const name = path.basename(executable)
    // Linux 的 comm 可把 chipmate-indexer 截断到 15 个字符。
    if (backendName.test(name) || (process.platform === "linux" && name === "chipmate-indexe")) return executable
  } catch (error) {
    if ((error as { code?: number }).code === 1) return undefined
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
