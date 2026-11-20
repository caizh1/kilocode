import * as vscode from "vscode"
import path from "node:path"
import { readFile } from "node:fs/promises"
import { exists } from "@opencode-ai/core/chipmate/storage-migration/files"
import { resolveStorageLocation } from "@opencode-ai/core/chipmate/storage-migration/location"
import { originalStorage } from "../storage"
import { localHostPids, remoteHostPids, processIdentity, scopeHostPids } from "./processes"
import { exec } from "../../util/process"
import { resolveCliPath, resolveManagedServerEnv } from "../../services/cli-backend/server-manager"

type Request = {
  id: string
  created: number
  requester: number
  started: string
  reload?: boolean
  status?: string
  deadline?: number
}
type Participant = {
  pid: number
  started: string
  id: string
  generation: number
  version: string
  mode: string
  request?: string
  backend?: string
  confirmed?: number
}
export type StoragePause = { release(): Promise<void>; confirm(): Promise<boolean> }

export async function requestStorageRetry(source: vscode.Uri, extensionPath: string) {
  const location = await resolveStorageLocation(source.fsPath)
  await exec(resolveCliPath(extensionPath), ["storage-request", location.source], {
    env: resolveManagedServerEnv(process.env, path.join(location.control, "verifier")),
    timeout: 5000,
  })
}

async function readRequest(file: string): Promise<Request | undefined> {
  if (!(await exists(file))) return
  const request = JSON.parse(await readFile(file, "utf8")) as Request
  if (
    !request.id ||
    ["cancelled", "complete"].includes(request.status ?? "") ||
    Date.now() > (request.deadline ?? request.created + 60_000)
  )
    return
  return request
}

async function peers(control: string, source: string) {
  const hosts = vscode.env.remoteName
    ? await remoteHostPids(source)
    : await scopeHostPids(await localHostPids(vscode.env.appRoot, source), source)
  const result: Participant[] = []
  for (const pid of hosts) {
    const live = await processIdentity(pid)
    if (!live) continue
    const file = path.join(control, "participants", `${pid}.json`)
    if (!(await exists(file))) return undefined
    const item = JSON.parse(await readFile(file, "utf8")) as Participant
    if (item.started !== live.started || item.id !== path.basename(path.dirname(control)) || item.generation !== 1)
      return undefined
    result.push(item)
  }
  return result
}

export async function registerStorageRetry(
  context: vscode.ExtensionContext,
  pause: (prepared: boolean) => Promise<StoragePause | undefined>,
  backend: () => string | undefined,
  freeze: () => Promise<() => void>,
) {
  const source = originalStorage(context)
  if (context.globalStorageUri.fsPath !== path.join(source.fsPath, "v2")) return
  const location = await resolveStorageLocation(source.fsPath)
  const file = path.join(location.control, "retry.json")
  let busy = false
  let closed = false
  let reloading = false
  let lease: StoragePause | undefined
  let paused: string | undefined
  let pausedBackend: string | undefined
  let accepted: string | undefined
  let declined: string | undefined
  let resume: (() => void) | undefined
  const control = async (action: string, request: string, backend?: string) => {
    await exec(
      resolveCliPath(context.extensionPath),
      [
        "storage-control",
        location.source,
        "--action",
        action,
        "--request",
        request,
        ...(backend ? ["--backend", backend] : []),
      ],
      {
        env: resolveManagedServerEnv(process.env, path.join(location.control, "verifier")),
        timeout: 5000,
      },
    )
  }
  const release = async () => {
    if (paused) await control("resume", paused)
    await lease?.release()
    resume?.()
    resume = undefined
    lease = undefined
    paused = undefined
  }
  const consent = async (request: Request) => {
    if (accepted === request.id) return true
    if (declined === request.id) return false
    const identity = await processIdentity(process.pid)
    const own = request.requester === process.pid && request.started === identity?.started
    const choice = own
      ? "保存草稿并重载"
      : await vscode.window.showInformationMessage(
          "另一个 ChipMate 窗口已请求优化本地数据。任务结束后，保存本窗口草稿并重新加载？",
          "保存草稿并重载",
          "稍后",
        )
    if (choice !== "保存草稿并重载") {
      declined = request.id
      return false
    }
    accepted = request.id
    return true
  }
  const pauseWindow = async (request: Request, members: Participant[]) => {
    if (paused === request.id) return true
    await release()
    const shared = backend()
    pausedBackend = shared
    const prepared = Boolean(
      shared &&
        members.some((item) => item.backend === shared && item.mode === "paused" && item.request === request.id),
    )
    lease = await pause(prepared)
    if (!lease) return false
    try {
      resume = await freeze()
    } catch (error) {
      await release()
      throw error
    }
    paused = request.id
    return true
  }
  const tick = async () => {
    if (busy || closed) return
    busy = true
    try {
      const request = await readRequest(file)
      if (!request) {
        if (paused) await release()
        return
      }
      if (!(await consent(request))) {
        await control("resume", request.id)
        return
      }
      if ((await readRequest(file))?.id !== request.id) return
      const members = await peers(location.control, location.source)
      if (!members?.some((item) => item.pid === process.pid)) return
      if (!(await pauseWindow(request, members))) return
      // 别的窗口开始重载后，共享后端可能已经退出。当前窗口已自行同意且保存草稿，继续重载即可。
      if (request.reload) {
        reloading = true
        closed = true
        await vscode.commands.executeCommand("workbench.action.reloadWindow")
        return
      }
      if (!(await lease?.confirm())) {
        await release()
        return
      }
      await control("pause", request.id, pausedBackend)
      await control("reload", request.id)
      if ((await readRequest(file))?.reload) {
        closed = true
        reloading = true
        await vscode.commands.executeCommand("workbench.action.reloadWindow")
      }
    } catch (error) {
      closed = false
      try {
        await release()
      } catch (failure) {
        console.warn("[ChipMate New] 数据停写门禁尚未释放", failure instanceof Error ? failure.message : "未知错误")
      }
      console.warn("[ChipMate New] 自动等待数据优化失败", error instanceof Error ? error.name : "未知错误")
    } finally {
      busy = false
    }
  }
  const timer = setInterval(() => {
    void tick()
  }, 2000)
  timer.unref()
  context.subscriptions.push({
    dispose: () => {
      closed = true
      clearInterval(timer)
      if (!reloading) void release().catch(() => console.warn("[ChipMate New] 维护门禁释放失败"))
    },
  })
}
