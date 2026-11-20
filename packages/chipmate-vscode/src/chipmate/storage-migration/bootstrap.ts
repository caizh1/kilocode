import * as vscode from "vscode"
import path from "node:path"
import { mkdir, readFile, readdir } from "node:fs/promises"
import {
  unregister,
  type Participant as RegisteredParticipant,
} from "@opencode-ai/core/chipmate/storage-migration/coordination"
import { durable, exists } from "@opencode-ai/core/chipmate/storage-migration/files"
import { resolveStorageLocation } from "@opencode-ai/core/chipmate/storage-migration/location"
import { LOCATOR, readState, checkComplete } from "@opencode-ai/core/chipmate/storage-migration/transaction"
import { exec } from "../../util/process"
import { resolveCliPath, resolveManagedServerEnv } from "../../services/cli-backend/server-manager"
import { resolveLanceDBEnv } from "../../services/cli-backend/cli-resources"
import { assertNoBackends, localHostPids, processIdentity, remoteHostPids, scopeHostPids } from "./processes"
import { runStorageMigration } from "./client"
import { requestStorageRetry } from "./retry"

type Participant = {
  pid: number
  started: string
  id: string
  generation: number
  version: string
  mode: "starting" | "legacy" | "current" | "paused"
}
const phases: Record<string, string> = {
  checking: "正在检查目录和可用空间",
  waiting: "正在等待其他窗口安全结束",
  quiescing: "正在确认数据停止写入",
  verifying: "正在核对完整文件和数据库",
  ready: "正在准备切换数据目录",
  "source-moved": "正在保存原始数据",
  committed: "正在验证新目录和原始备份",
  complete: "本地数据优化完成",
}

async function newNotice(control: string, message: string) {
  const file = path.join(control, "deferred-notice.json")
  if (await exists(file)) {
    const previous = JSON.parse(await readFile(file, "utf8")) as { message?: string }
    if (previous.message === message) return false
  }
  await durable(file, { message })
  return true
}

function registeredLegacy(participant: Participant | undefined, registration: Omit<Participant, "mode">) {
  return (
    participant?.mode === "legacy" &&
    participant.pid === registration.pid &&
    participant.started === registration.started &&
    participant.id === registration.id &&
    participant.generation === registration.generation &&
    participant.version === registration.version
  )
}

export async function prepareStorage(source: vscode.ExtensionContext): Promise<vscode.Uri> {
  try {
    return await prepare(source)
  } catch (error) {
    const recovered = await recoveryLocation(source.globalStorageUri.fsPath, error)
    const { location, state } = recovered
    const participant = path.join(location.control, "participants", `${process.pid}.json`)
    if (state || (await exists(participant)) || (await exists(path.join(location.source, LOCATOR)))) return fatal(error)
    await vscode.window.showWarningMessage(
      `本地数据优化未启动：${error instanceof Error ? error.message : "无法完成预检查"}。当前继续使用原有数据。`,
    )
    return source.globalStorageUri
  }
}

async function fatal(error: unknown): Promise<never> {
  await vscode.window.showErrorMessage(
    `本地数据恢复尚未完成：${error instanceof Error ? error.message : "未知错误"}。请保留独立数据目录及原始备份，处理提示原因后重载窗口。`,
  )
  throw error
}

async function recoveryLocation(source: string, error: unknown) {
  try {
    const location = await resolveStorageLocation(source)
    return { location, state: await readState(location) }
  } catch {
    return fatal(error)
  }
}

async function prepare(source: vscode.ExtensionContext): Promise<vscode.Uri> {
  const location = await resolveStorageLocation(source.globalStorageUri.fsPath)
  const identity = await processIdentity(process.pid)
  if (!identity) throw new Error("无法确认当前扩展宿主身份")
  const participants = path.join(location.control, "participants")
  await mkdir(participants, { recursive: true, mode: 0o700 })
  const file = path.join(participants, `${process.pid}.json`)
  const registration = {
    ...identity,
    id: location.id,
    generation: location.generation,
    version: source.extension.packageJSON.version as string,
  }
  const admission = await exec(
    resolveCliPath(source.extensionPath),
    ["storage-register", location.source, "--pid", String(process.pid), "--extension-version", registration.version],
    {
      env: resolveManagedServerEnv(process.env, path.join(location.control, "verifier")),
      timeout: 5000,
    },
  )
  const registered = JSON.parse(admission.stdout) as RegisteredParticipant
  source.subscriptions.push({
    dispose: () => {
      void unregister(location, registered).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") console.warn("[ChipMate New] 迁移参与者记录清理失败")
      })
    },
  })
  const checkSafe = async (helper: number) => {
    const hosts = await (async () => {
      if (vscode.env.remoteName) return remoteHostPids(location.source)
      return scopeHostPids(await localHostPids(vscode.env.appRoot, location.source), location.source)
    })()
    if (!hosts.has(process.pid)) throw new Error("当前宿主未出现在进程清单中，已延后数据优化")
    for (const pid of hosts) {
      if (pid === process.pid) continue
      const live = await processIdentity(pid)
      if (!live) continue
      const peer = path.join(participants, `${pid}.json`)
      if (!(await exists(peer)))
        throw new Error(`另一个扩展宿主（PID ${pid}）尚未登记迁移状态，数据优化将在相关窗口重载后继续`)
      const participant = JSON.parse(await readFile(peer, "utf8")) as Participant
      if (
        participant.started !== live.started ||
        participant.id !== location.id ||
        participant.generation !== location.generation ||
        participant.mode !== "starting"
      ) {
        throw new Error(`另一个扩展宿主（PID ${pid}）仍在使用原数据目录，数据优化将在重载后继续`)
      }
    }
    for (const name of await readdir(participants)) {
      if (!/^\d+\.json$/.test(name)) continue
      const participant = JSON.parse(await readFile(path.join(participants, name), "utf8")) as Participant
      if (participant.pid === process.pid || participant.mode !== "legacy") continue
      const live = await processIdentity(participant.pid)
      if (live?.started === participant.started)
        throw new Error(`另一个扩展宿主（PID ${participant.pid}）尚未暂停原数据目录写入`)
    }
    await assertNoBackends([helper], location.source)
  }
  const safe = async (helper: number) => {
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      await Promise.race([
        checkSafe(helper),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error("无法在 5 秒内确认相关进程已停止写入，已延后优化")), 5000)
        }),
      ])
    } finally {
      clearTimeout(timer)
    }
  }
  try {
    const run = (progress?: vscode.Progress<{ message?: string }>) =>
      runStorageMigration({
        cli: resolveCliPath(source.extensionPath),
        source: location.source,
        env: {
          ...resolveManagedServerEnv(process.env, path.join(location.control, "verifier")),
          ...resolveLanceDBEnv(source.extensionPath),
        },
        safe,
        progress: (phase, bytes, total) =>
          progress?.report({
            message:
              phase === "copying"
                ? `正在复制数据 ${Math.floor((bytes / Math.max(total, 1)) * 100)}%`
                : (phases[phase] ?? "正在检查数据完整性"),
          }),
      })
    // 已完成时保留子进程的目录安全校验，仅首次迁移或中断恢复展示优化通知。
    const state = await readState(location)
    const directory =
      state?.phase === "complete"
        ? await checkComplete(location).then(() => location.directory)
        : await vscode.window.withProgress(
            { location: vscode.ProgressLocation.Notification, title: "新版 ChipMate 正在优化本地数据" },
            (progress) => run(progress),
          )
    if (directory !== location.directory) throw new Error("迁移返回了非预期数据目录")
    await durable(file, { ...registered, mode: "current" })
    return vscode.Uri.file(directory)
  } catch (error) {
    const state = await readState(location)
    if (
      (state && ["source-moved", "committed", "complete"].includes(state.phase)) ||
      (await exists(path.join(location.source, LOCATOR)))
    )
      throw error
    const message = error instanceof Error ? error.message : "数据优化失败，原有数据已保留"
    try {
      const participant = (await exists(file)) ? (JSON.parse(await readFile(file, "utf8")) as Participant) : undefined
      // 迁移进程已在持锁期间登记回退，其他迁移必须等待此宿主停止旧目录写入。
      // 再次申请同一把锁会排到其他窗口的迁移之后，导致原本安全的回退超时。
      if (!registeredLegacy(participant, registration)) {
        await exec(resolveCliPath(source.extensionPath), ["storage-claim-legacy", location.source], {
          env: resolveManagedServerEnv(process.env, path.join(location.control, "verifier")),
          timeout: 30000,
        })
      }
    } catch (failure) {
      throw new Error(
        `数据优化未完成：${message}；恢复原数据目录失败：${failure instanceof Error ? failure.message : "未知错误"}`,
        { cause: failure },
      )
    }
    if (!(await newNotice(location.control, message))) return source.globalStorageUri
    void vscode.window
      .showWarningMessage(`${message}。当前继续使用原有数据。`, "查看原因", "相关窗口保存并重载", "稍后")
      .then((choice) => {
        if (choice === "查看原因") void vscode.commands.executeCommand("chipmate.v2.storageStatus")
        if (choice === "相关窗口保存并重载")
          void requestStorageRetry(source.globalStorageUri, source.extensionPath).catch((failure) =>
            vscode.window.showErrorMessage(
              `暂时无法安排重载：${failure instanceof Error ? failure.message : "未知错误"}`,
            ),
          )
      })
    return source.globalStorageUri
  }
}
