import { afterEach, describe, expect, it, mock, spyOn } from "bun:test"
import { Flock } from "@opencode-ai/core/util/flock"
import * as vscode from "vscode"
import * as fs from "node:fs/promises"
import * as os from "node:os"
import * as path from "node:path"
import { createHash } from "node:crypto"
import * as yazl from "yazl"
import { LAST_AUTO_KEY, UpdateCheckService, compareVersions, resolvePackageUrl } from "../../src/services/update-check"
import { PENDING_ACTIVATION_KEY } from "../../src/services/update-check/activation"

const INSTALL_AND_RELOAD = "Install and Reload Window"
const RETRY_RELOAD = "Retry Reload Window"
const SHOW_LOG = "View Update Log"
const RELEASE_NOTES = "View Release Notes"
const TARGET = "win32-x64-baseline"
const roots: string[] = []
const services: UpdateCheckService[] = []

type Config = Record<string, unknown>

const api = vscode as unknown as {
  workspace: {
    getConfiguration: (section?: string) => {
      get: <T>(key: string, fallback: T) => T
      inspect: <T>(key: string) => { globalValue?: T } | undefined
    }
    openTextDocument: (input: { content?: string; language?: string }) => Promise<unknown>
  }
  window: {
    showWarningMessage: (message: string, ...items: unknown[]) => Promise<unknown>
    showInformationMessage: (message: string, ...items: unknown[]) => Promise<unknown>
    showTextDocument: (document: unknown, options?: unknown) => Promise<unknown>
  }
  commands: {
    executeCommand: (command: string) => Promise<unknown>
  }
}

const original = {
  config: api.workspace.getConfiguration,
  document: api.workspace.openTextDocument,
  warning: api.window.showWarningMessage,
  info: api.window.showInformationMessage,
  editor: api.window.showTextDocument,
  command: api.commands.executeCommand,
}

afterEach(async () => {
  for (const service of services.splice(0)) service.dispose()
  for (const root of roots.splice(0)) await fs.rm(root, { recursive: true, force: true })
  api.workspace.getConfiguration = original.config
  api.workspace.openTextDocument = original.document
  api.window.showWarningMessage = original.warning
  api.window.showInformationMessage = original.info
  api.window.showTextDocument = original.editor
  api.commands.executeCommand = original.command
})

describe("UpdateCheckService", () => {
  it("更新后按实际运行版本回收历史包，关闭自动检查也生效", async () => {
    const old = await setup({ info: [INSTALL_AND_RELOAD] })
    const dir = path.dirname(old.final("0.0.17"))
    await fs.mkdir(dir)
    const obsolete = ["0.0.9", "0.0.16", "0.0.17-rc.2", "0.0.16_build.1"].map(old.final)
    const keep = [
      old.final("0.0.18"),
      old.final("0.0.17_build.2"),
      path.join(dir, "another.extension-0.0.9.vsix"),
      path.join(dir, "notes.txt"),
    ]
    const body = await vsix()
    old.fetch.mockResolvedValueOnce(json(manifest({ sha256: sha(body), sizeBytes: body.length })))
    old.fetch.mockResolvedValueOnce(new Response(body))
    await old.service.checkAuto()
    expect(old.commands).toContain("workbench.action.reloadWindow")
    expect(await exists(old.final("0.0.17"))).toBe(true)
    old.service.dispose()
    await Promise.all([...obsolete, ...keep].map((file) => fs.writeFile(file, "历史缓存样本")))

    const current = await setup({ root: old.root, version: "0.0.17", config: { enabled: false } })
    await current.service.checkOnStartup()
    await current.service.checkOnStartup()
    expect(await fs.readdir(dir).then((files) => files.sort())).toEqual(keep.map((file) => path.basename(file)).sort())
    expect(current.fetch).not.toHaveBeenCalled()
  })

  it("连续推迟升级时只在新包通过校验后回收旧候选，并保留待重载的包", async () => {
    const env = await setup({ info: [INSTALL_AND_RELOAD] })
    const offer = async (version: string, valid = true) => {
      const body = await vsix({ version })
      env.fetch.mockResolvedValueOnce(json(manifest({ version, sha256: valid ? sha(body) : "0".repeat(64), sizeBytes: body.length })))
      env.fetch.mockResolvedValueOnce(new Response(body))
      await env.state.update(LAST_AUTO_KEY, 0)
      await env.service.checkAuto()
    }
    await offer("0.0.17")
    await offer("0.0.18")
    await offer("0.0.19", false)
    expect(await exists(env.final("0.0.18"))).toBe(true)
    expect(await exists(env.final("0.0.19"))).toBe(false)
    await offer("0.0.19")
    expect(await exists(env.final("0.0.17"))).toBe(true)
    expect(await exists(env.final("0.0.18"))).toBe(false)
    expect(await exists(env.final("0.0.19"))).toBe(true)
  })

  it("新版启动清理会等待其他窗口的原生安装读完 VSIX", async () => {
    const old = await setup({ info: [INSTALL_AND_RELOAD] })
    const body = await vsix()
    old.fetch.mockResolvedValueOnce(json(manifest({ sha256: sha(body), sizeBytes: body.length })))
    old.fetch.mockResolvedValueOnce(new Response(body))
    const started = Promise.withResolvers<void>()
    const finish = Promise.withResolvers<void>()
    old.install.mockImplementation(async (file) => {
      started.resolve()
      await finish.promise
      expect(await fs.readFile(file)).toEqual(body)
    })
    const installing = old.service.checkAuto()
    await started.promise
    const current = await setup({ root: old.root, version: "0.0.17", config: { enabled: false } })
    const waited = Promise.withResolvers<void>()
    const original = Flock.withLock
    const lock = spyOn(Flock, "withLock").mockImplementation((key, task, options) =>
      original(key, task, { ...options, onWait: () => waited.resolve() }),
    )
    const cleaning = current.service.checkOnStartup()
    try {
      expect(await Promise.race([waited.promise.then(() => "等待"), cleaning.then(() => "已结束")])).toBe("等待")
      expect(await exists(old.final("0.0.17"))).toBe(true)
    } finally {
      finish.resolve()
      await Promise.all([installing, cleaning])
      lock.mockRestore()
    }
    expect(await exists(old.final("0.0.17"))).toBe(false)
    expect(current.commands).toContain("workbench.action.reloadWindow")
  })

  it.skipIf(process.platform === "win32")("缓存目录是符号链接时不清理目标目录", async () => {
    const env = await setup({ config: { enabled: false } })
    const outside = path.join(env.root, "personal")
    await fs.mkdir(outside)
    const file = path.join(outside, path.basename(env.final("0.0.16")))
    await fs.writeFile(file, "用户文件")
    await fs.symlink(outside, path.dirname(env.final("0.0.16")))
    await env.service.checkOnStartup()
    expect(await fs.readFile(file, "utf8")).toBe("用户文件")
  })

  it("等待其他窗口释放缓存时取消更新，不下载、不安装", async () => {
    const env = await setup()
    env.fetch.mockResolvedValueOnce(json(manifest()))
    const candidate = await env.service.probeManual()
    if (candidate.status !== "available") throw new Error("未取得测试更新")
    const lease = await Flock.acquire("chipmate-update-cache", { dir: path.join(env.root, "state", "locks") })
    try {
      const result = env.service.installManual(candidate.candidateId)
      env.service.cancelDownload()
      expect(await result).toMatchObject({ status: "error", code: "download" })
    } finally {
      await lease.release()
    }
    expect(env.fetch).toHaveBeenCalledTimes(1)
    expect(env.install).not.toHaveBeenCalled()
  })

  it("只清理已退出进程的过期下载，跳过链接、目录和未知文件", async () => {
    const env = await setup({ config: { checkOnStartup: false }, now: () => Date.now() })
    const dir = path.dirname(env.final("0.0.16"))
    await fs.mkdir(dir)
    const past = Date.now() - 2 * 86400_000
    const expired = env.final("0.0.18") + `.2147483647.${past}.tmp`
    const live = env.final("0.0.18") + `.${process.pid}.${past}.tmp`
    const recent = env.final("0.0.18") + `.2147483647.${Date.now()}.tmp`
    const unknown = env.final("0.0.15") + ".tmp"
    await Promise.all([expired, live, recent, unknown].map((file) => fs.writeFile(file, "下载片段")))
    await Promise.all([expired, live].map((file) => fs.utimes(file, past / 1000, past / 1000)))
    const outside = path.join(env.root, "personal.vsix")
    await fs.writeFile(outside, "用户文件")
    const link = env.final("0.0.14")
    const folder = env.final("0.0.13")
    await fs.mkdir(folder)
    if (process.platform !== "win32") await fs.symlink(outside, link)
    await env.service.checkOnStartup()
    expect(await exists(expired)).toBe(false)
    for (const file of [outside, folder, live, recent, unknown]) expect(await exists(file)).toBe(true)
    if (process.platform !== "win32") expect((await fs.lstat(link)).isSymbolicLink()).toBe(true)
  })

  it("does not throw from startup checks when the service is unreachable", async () => {
    const env = await setup()
    env.fetch.mockImplementation(async () => {
      throw new Error("network down")
    })

    await expect(env.service.checkOnStartup()).resolves.toBeUndefined()
    expect(env.warnings).toEqual([])
    expect(env.logs.warn[0]).toContain("[ChipMate New] 更新检查失败（availability）：")
  })

  it("opens the dedicated update log through the service", async () => {
    const env = await setup()

    env.service.showLog()

    expect(env.logs.shown).toBe(1)
  })

  it("keeps repeated automatic availability failures silent", async () => {
    const env = await setup()
    env.fetch.mockImplementation(async () => {
      throw new Error("network down")
    })

    await env.service.checkAuto()
    await env.state.update(LAST_AUTO_KEY, 0)
    await env.service.checkAuto()

    expect(env.fetch).toHaveBeenCalledTimes(2)
    expect(env.warnings).toEqual([])
    expect(env.logs.warn).toHaveLength(2)
  })

  it("keeps transient HTTP failures silent during automatic checks", async () => {
    const env = await setup()
    env.fetch.mockResolvedValueOnce(new Response("unavailable", { status: 503 }))

    await env.service.checkAuto()

    expect(env.warnings).toEqual([])
    expect(env.logs.warn[0]).toContain("（availability）：")
  })

  it("warns during automatic checks when the manifest is malformed", async () => {
    const env = await setup()
    env.fetch.mockResolvedValueOnce(new Response("not-json", { status: 200 }))

    await env.service.checkAuto()

    expect(env.warnings).toHaveLength(1)
    expect(env.warnings[0]).toContain("Failed to parse update manifest:")
  })

  it("aborts a manifest request that does not return headers in time", async () => {
    const env = await setup({ config: { timeoutMs: 5 } })
    env.fetch.mockImplementation(async (_input, init) => {
      await aborted(init?.signal)
      throw new Error("unreachable")
    })

    await env.service.checkManual()

    expect(env.warnings).toEqual(["Failed to read update manifest: aborted"])
  })

  it("aborts and removes a stalled VSIX after the total download deadline", async () => {
    const env = await setup({ config: { timeoutMs: 1000, downloadTimeoutMs: 5 } })
    env.fetch.mockResolvedValueOnce(json(manifest({ sizeBytes: 1, sha256: "0".repeat(64) })))
    env.fetch.mockResolvedValueOnce(new Response(new ReadableStream({ start() {} }), { status: 200 }))

    const available = await env.service.probeManual()
    expect(available.status).toBe("available")
    if (available.status !== "available") throw new Error("expected update candidate")
    const result = await env.service.installManual(available.candidateId)

    expect(result).toMatchObject({ status: "error", code: "download" })
    expect(await exists(env.final("0.0.17"))).toBe(false)
  })

  it("automatically prepares an update and installs only after one install-and-reload action", async () => {
    const body = await vsix()
    const env = await setup({ info: [INSTALL_AND_RELOAD] })
    env.fetch.mockResolvedValueOnce(json(manifest({ version: "0.0.17", sha256: sha(body), sizeBytes: body.length })))
    env.fetch.mockResolvedValueOnce(new Response(body, { status: 200 }))
    env.install.mockResolvedValueOnce(undefined)

    await env.service.checkAuto()

    expect(env.fetch.mock.calls.map((call) => String(call[0]))).toEqual([
      "http://server.test:6001/packages/manifest.json",
      "http://server.test:6001/packages/chipmate.vsix",
    ])
    expect(env.install.mock.calls[0]).toEqual([env.final("0.0.17")])
    expect(env.info).toEqual([
      {
        message: "ChipMate update 0.0.17 is available. Current version: 0.0.16.",
        items: [INSTALL_AND_RELOAD],
      },
    ])
    expect(env.commands).toEqual(["workbench.action.reloadWindow"])
    expect(env.state.get(PENDING_ACTIVATION_KEY)).toMatchObject({
      expectedVersion: "0.0.17",
      target: TARGET,
      reloadRequestedAt: 1_000,
    })
    const log = env.logs.log.join("\n")
    expect(log).toContain("开始自动检查更新")
    expect(log).toContain("清单请求成功")
    expect(log).toContain("VSIX 下载完成")
    expect(log).toContain("SHA-256 校验通过")
    expect(log).toContain("VSIX 身份校验通过")
    expect(log).toContain("当前窗口的扩展安装服务已完成")
    expect(log).toContain("已下载并校验，等待用户确认安装并重载窗口")
    expect(log).toContain("立即请求完整窗口重载")
    expect(log).not.toContain("VSCODE_IPC_HOOK_CLI")
  })

  it("keeps a prepared update cached when the user dismisses install-and-reload", async () => {
    const body = await vsix()
    const env = await setup()
    env.fetch.mockResolvedValueOnce(json(manifest({ sha256: sha(body), sizeBytes: body.length })))
    env.fetch.mockResolvedValueOnce(new Response(body, { status: 200 }))

    await env.service.checkAuto()

    expect(await exists(env.final("0.0.17"))).toBe(true)
    expect(env.install).not.toHaveBeenCalled()
    expect(env.commands).toEqual([])
    expect(env.state.get(PENDING_ACTIVATION_KEY)).toBeUndefined()
  })

  it("does not download before confirmation when automatic download is disabled", async () => {
    const env = await setup({ config: { autoDownload: false } })
    env.fetch.mockResolvedValueOnce(json(manifest()))

    await env.service.checkAuto()

    expect(env.fetch).toHaveBeenCalledTimes(1)
    expect(env.install).not.toHaveBeenCalled()
    expect(env.commands).toEqual([])
  })

  it("inherits an explicitly disabled legacy auto-install setting", async () => {
    const env = await setup({ config: { autoInstall: false } })
    env.fetch.mockResolvedValueOnce(json(manifest()))

    await env.service.checkAuto()

    expect(env.fetch).toHaveBeenCalledTimes(1)
    expect(env.install).not.toHaveBeenCalled()
  })

  it("offers complete release notes after automatic preparation and returns to install-and-reload", async () => {
    const body = await vsix()
    const notes = "# ChipMate 0.0.17\n\n- 展示完整更新说明"
    const env = await setup({ info: [RELEASE_NOTES, INSTALL_AND_RELOAD] })
    env.fetch.mockResolvedValueOnce(
      json(manifest({ version: "0.0.17", sha256: sha(body), sizeBytes: body.length, releaseNotes: notes })),
    )
    env.fetch.mockResolvedValueOnce(new Response(body, { status: 200 }))

    await env.service.checkAuto()

    expect(env.documents).toEqual([{ language: "markdown", content: notes }])
    expect(env.shownDocuments).toHaveLength(1)
    expect(env.info).toEqual([
      {
        message: "ChipMate update 0.0.17 is available. Current version: 0.0.16. What's new: 展示完整更新说明",
        items: [RELEASE_NOTES, INSTALL_AND_RELOAD],
      },
      {
        message: "ChipMate update 0.0.17 is ready to install and reload the window.",
        items: [INSTALL_AND_RELOAD],
      },
    ])
    expect(env.commands).toEqual(["workbench.action.reloadWindow"])
  })

  it("classifies a canceled full reload separately and keeps the installed receipt", async () => {
    const body = await vsix()
    const env = await setup({ info: [INSTALL_AND_RELOAD], commandErrors: [new Error("Canceled")] })
    env.fetch.mockResolvedValueOnce(json(manifest({ sha256: sha(body), sizeBytes: body.length })))
    env.fetch.mockResolvedValueOnce(new Response(body, { status: 200 }))

    await env.service.checkAuto()

    expect(env.warnings).toEqual(["ChipMate 0.0.17 is installed, but VS Code canceled the full window reload."])
    expect(env.logs.warn.join("\n")).toContain("VS Code 取消或拒绝完整窗口重载：Canceled")
    expect(env.logs.warn.join("\n")).toContain("（reload）：VS Code canceled the full window reload: Canceled")
    expect(env.state.get(PENDING_ACTIVATION_KEY)).toMatchObject({ expectedVersion: "0.0.17", reloadAttempts: 1 })
    expect(env.commands).toEqual(["workbench.action.reloadWindow"])
  })

  it("retries a canceled full reload only after the explicit retry action", async () => {
    const body = await vsix()
    const env = await setup({
      info: [INSTALL_AND_RELOAD],
      warning: [RETRY_RELOAD],
      commandErrors: [new Error("Canceled")],
    })
    env.fetch.mockResolvedValueOnce(json(manifest({ sha256: sha(body), sizeBytes: body.length })))
    env.fetch.mockResolvedValueOnce(new Response(body, { status: 200 }))

    await env.service.checkAuto()

    expect(env.commands).toEqual(["workbench.action.reloadWindow", "workbench.action.reloadWindow"])
    expect(env.state.get(PENDING_ACTIVATION_KEY)).toMatchObject({ expectedVersion: "0.0.17", reloadAttempts: 2 })
  })

  it("opens the update log from the canceled reload recovery action", async () => {
    const body = await vsix()
    const env = await setup({
      info: [INSTALL_AND_RELOAD],
      warning: [SHOW_LOG],
      commandErrors: [new Error("Canceled")],
    })
    env.fetch.mockResolvedValueOnce(json(manifest({ sha256: sha(body), sizeBytes: body.length })))
    env.fetch.mockResolvedValueOnce(new Response(body, { status: 200 }))

    await env.service.checkAuto()

    expect(env.logs.shown).toBe(1)
  })

  it("does not reload when the activation receipt cannot be persisted", async () => {
    const body = await vsix()
    const env = await setup({ info: [INSTALL_AND_RELOAD], receiptError: new Error("state is read-only") })
    env.fetch.mockResolvedValueOnce(json(manifest({ sha256: sha(body), sizeBytes: body.length })))
    env.fetch.mockResolvedValueOnce(new Response(body, { status: 200 }))

    await env.service.checkAuto()

    expect(env.install).toHaveBeenCalledTimes(1)
    expect(env.commands).toEqual([])
    expect(env.warnings).toEqual([
      "ChipMate installed the update but could not record its activation receipt. Open the update log before reloading.",
    ])
    expect(env.logs.error.join("\n")).toContain("更新激活回执写入失败：state is read-only")
  })

  it("shows release notes before an automatic offer when automatic download is disabled", async () => {
    const body = await vsix()
    const notes = "# ChipMate 0.0.17\n\n- 检测新版后先查看更新说明"
    const env = await setup({ config: { autoDownload: false }, info: [RELEASE_NOTES, INSTALL_AND_RELOAD] })
    env.fetch.mockResolvedValueOnce(
      json(manifest({ version: "0.0.17", sha256: sha(body), sizeBytes: body.length, releaseNotes: notes })),
    )
    env.fetch.mockResolvedValueOnce(new Response(body, { status: 200 }))

    await env.service.checkAuto()

    expect(env.documents).toEqual([{ language: "markdown", content: notes }])
    expect(env.shownDocuments).toHaveLength(1)
    expect(env.info[0]).toEqual({
      message: "ChipMate update 0.0.17 is available. Current version: 0.0.16. What's new: 检测新版后先查看更新说明",
      items: [RELEASE_NOTES, INSTALL_AND_RELOAD],
    })
    expect(env.install).toHaveBeenCalledTimes(1)
    expect(env.commands).toEqual(["workbench.action.reloadWindow"])
  })

  it("offers one manual install-and-reload action when automatic download is disabled", async () => {
    const body = await vsix()
    const env = await setup({ config: { autoDownload: false }, info: [INSTALL_AND_RELOAD] })
    env.fetch.mockResolvedValueOnce(json(manifest({ version: "0.0.17", sha256: sha(body), sizeBytes: body.length })))
    env.fetch.mockResolvedValueOnce(new Response(body, { status: 200 }))
    env.install.mockResolvedValueOnce(undefined)

    await env.service.checkManual()

    expect(env.info[0]).toEqual({
      message: "ChipMate update 0.0.17 is available. Current version: 0.0.16.",
      items: [INSTALL_AND_RELOAD],
    })
    expect(env.install).toHaveBeenCalledTimes(1)
  })

  it("shows release notes before a command-triggered install and then continues the update", async () => {
    const body = await vsix()
    const notes = "# ChipMate 0.0.17\n\n- 安装前查看更新说明"
    const env = await setup({ config: { autoDownload: false }, info: [RELEASE_NOTES, INSTALL_AND_RELOAD] })
    env.fetch.mockResolvedValueOnce(
      json(manifest({ version: "0.0.17", sha256: sha(body), sizeBytes: body.length, releaseNotes: notes })),
    )
    env.fetch.mockResolvedValueOnce(new Response(body, { status: 200 }))

    await env.service.checkManual()

    expect(env.documents).toEqual([{ language: "markdown", content: notes }])
    expect(env.shownDocuments).toHaveLength(1)
    expect(env.info).toEqual([
      {
        message: "ChipMate update 0.0.17 is available. Current version: 0.0.16. What's new: 安装前查看更新说明",
        items: [RELEASE_NOTES, INSTALL_AND_RELOAD],
      },
      {
        message: "ChipMate update 0.0.17 is ready to install and reload the window.",
        items: [INSTALL_AND_RELOAD],
      },
    ])
    expect(env.install).toHaveBeenCalledTimes(1)
    expect(env.commands).toEqual(["workbench.action.reloadWindow"])
  })

  it("reports a manual check as current without downloading", async () => {
    const env = await setup()
    env.fetch.mockResolvedValueOnce(json(manifest({ version: "0.0.16" })))

    await env.service.checkManual()

    expect(env.info[0]?.message).toBe("ChipMate is already up to date.")
    expect(env.install).not.toHaveBeenCalled()
    expect(env.fetch).toHaveBeenCalledTimes(1)
  })

  it("reports a missing compatible package without downloading", async () => {
    const env = await setup()
    env.fetch.mockResolvedValueOnce(json({ schemaVersion: 2, latestByTarget: {} }))

    await env.service.checkManual()

    expect(env.info[0]?.message).toBe("ChipMate is already up to date.")
    expect(env.install).not.toHaveBeenCalled()
  })

  it("rejects a malformed target package before installation", async () => {
    const env = await setup()
    env.fetch.mockResolvedValueOnce(json(manifest({ target: "linux-x64-baseline" })))

    await env.service.checkManual()

    expect(env.warnings).toEqual([`Update package target does not match ${TARGET}.`])
    expect(env.install).not.toHaveBeenCalled()
  })

  it("deletes temporary files and skips install when sha256 does not match", async () => {
    const env = await setup()
    const body = Buffer.from("not the expected package")
    env.fetch.mockResolvedValueOnce(
      json(manifest({ version: "0.0.18", sha256: "0".repeat(64), sizeBytes: body.length })),
    )
    env.fetch.mockResolvedValueOnce(new Response(body, { status: 200 }))

    const available = await env.service.probeManual()
    expect(available.status).toBe("available")
    if (available.status !== "available") throw new Error("expected update candidate")
    const result = await env.service.installManual(available.candidateId)

    expect(result).toMatchObject({ status: "error", code: "sha256" })
    expect(await exists(env.final("0.0.18"))).toBe(false)
    expect(await exists(`${env.final("0.0.18")}.tmp`)).toBe(false)
    expect(env.install).not.toHaveBeenCalled()
  })

  it("rejects missing sha256 before downloading", async () => {
    const env = await setup()
    env.fetch.mockResolvedValueOnce(json(manifest({ sha256: "" })))

    await env.service.checkManual()

    expect(env.warnings).toEqual([`Update package for ${TARGET} is incomplete.`])
    expect(env.fetch).toHaveBeenCalledTimes(1)
  })

  it("selects only the current macOS target when the manifest also contains a newer Windows package", async () => {
    const target = "darwin-arm64"
    const env = await setup({ target })
    const item = manifest({ version: "0.0.99" }).latestByTarget[TARGET]
    env.fetch.mockResolvedValueOnce(
      json({
        schemaVersion: 2,
        latestByTarget: {
          [TARGET]: item,
          [target]: { ...item, version: "0.0.16", target },
        },
      }),
    )

    await env.service.checkManual()

    expect(env.info[0]?.message).toBe("ChipMate is already up to date.")
    expect(env.fetch).toHaveBeenCalledTimes(1)
    expect(env.install).not.toHaveBeenCalled()
  })

  it("accepts only same-origin paths below /packages/", () => {
    const base = new URL("http://server.test:6001/packages/manifest.json")

    expect(resolvePackageUrl(base, "/packages/chipmate.vsix").toString()).toBe(
      "http://server.test:6001/packages/chipmate.vsix",
    )
    expect(resolvePackageUrl(base, "packages/releases/chipmate.vsix").toString()).toBe(
      "http://server.test:6001/packages/releases/chipmate.vsix",
    )
    expect(() => resolvePackageUrl(base, "https://example.com/chipmate.vsix")).toThrow("same-origin")
    expect(() => resolvePackageUrl(base, "/packages/../chipmate.vsix")).toThrow("stay under")
    expect(() => resolvePackageUrl(base, "/packages/%2e%2e/chipmate.vsix")).toThrow("stay under")
    expect(() => resolvePackageUrl(base, "/packages/releases%2fchipmate.vsix")).toThrow("stay under")
  })

  it("stops oversized downloads before writing a VSIX", async () => {
    const env = await setup({ config: { maxDownloadBytes: 3 } })
    env.fetch.mockResolvedValueOnce(json(manifest({ version: "0.0.19", sizeBytes: 4 })))

    await env.service.checkManual()

    expect(env.warnings).toEqual(["VSIX download is larger than 3 bytes."])
    expect(await exists(env.final("0.0.19"))).toBe(false)
    expect(await exists(`${env.final("0.0.19")}.tmp`)).toBe(false)
    expect(env.fetch).toHaveBeenCalledTimes(1)
    expect(env.install).not.toHaveBeenCalled()
  })

  it("retains a verified VSIX and returns the original reason when installation fails", async () => {
    const body = await vsix({ version: "0.0.20" })
    const cli = "custom-code"
    const env = await setup({ config: { codeCliPath: cli } })
    env.fetch.mockResolvedValueOnce(json(manifest({ version: "0.0.20", sha256: sha(body), sizeBytes: body.length })))
    env.fetch.mockResolvedValueOnce(new Response(body, { status: 200 }))
    env.install.mockRejectedValueOnce(new Error("原生安装命令不可用"))

    const available = await env.service.probeManual()
    expect(available.status).toBe("available")
    if (available.status !== "available") throw new Error("expected update candidate")
    const result = await env.service.installManual(available.candidateId)

    expect(env.install.mock.calls[0]?.[0]).toBe(env.final("0.0.20"))
    expect(result).toMatchObject({ status: "error", code: "install" })
    expect(result.status === "error" ? result.message : "").toContain("原生安装命令不可用")
    expect(await exists(env.final("0.0.20"))).toBe(true)
  })

  for (const outcome of ["窗口关闭", "切换配置文件", "取消安装", "命令不可用"]) {
    it(`${outcome}后不写成功回执、不重载且保留校验包`, async () => {
      const body = await vsix()
      const env = await setup()
      env.fetch.mockResolvedValueOnce(json(manifest({ sha256: sha(body), sizeBytes: body.length })))
      env.fetch.mockResolvedValueOnce(new Response(body, { status: 200 }))
      let finish!: () => void
      let started!: () => void
      const ready = new Promise<void>((resolve) => {
        started = resolve
      })
      env.install.mockImplementationOnce(async () => {
        started()
        if (outcome === "取消安装" || outcome === "命令不可用") throw new Error(outcome)
        await new Promise<void>((resolve) => {
          finish = resolve
        })
      })
      const candidate = await env.service.probeManual()
      if (candidate.status !== "available") throw new Error("未生成更新候选")
      const result = env.service.installManual(candidate.candidateId)
      await ready
      if (outcome === "窗口关闭" || outcome === "切换配置文件") {
        env.service.dispose()
        finish()
      }
      expect(await result).toMatchObject({ status: "error", code: "install" })
      expect(env.commands).toEqual([])
      expect(env.state.get(PENDING_ACTIVATION_KEY)).toBeUndefined()
      expect(await exists(env.final("0.0.17"))).toBe(true)
    })
  }

  it("确认安装前窗口被关闭时不调用安装服务", async () => {
    const env = await setup()
    env.fetch.mockResolvedValueOnce(json(manifest()))
    const candidate = await env.service.probeManual()
    if (candidate.status !== "available") throw new Error("未生成更新候选")
    env.service.dispose()
    expect(await env.service.installManual(candidate.candidateId)).toMatchObject({ status: "error" })
    expect(env.install).not.toHaveBeenCalled()
    expect(env.commands).toEqual([])
  })

  it("rejects an internal VSIX identity mismatch before installation", async () => {
    const body = await vsix({ name: "other" })
    const env = await setup()
    env.fetch.mockResolvedValueOnce(json(manifest({ sha256: sha(body), sizeBytes: body.length })))
    env.fetch.mockResolvedValueOnce(new Response(body, { status: 200 }))

    const available = await env.service.probeManual()
    expect(available.status).toBe("available")
    if (available.status !== "available") throw new Error("expected update candidate")
    const result = await env.service.installManual(available.candidateId)

    expect(result).toMatchObject({ status: "error", code: "identity" })
    expect(env.install).not.toHaveBeenCalled()
    expect(await exists(env.final("0.0.17"))).toBe(false)
  })

  it("rejects a body whose exact size differs from the manifest", async () => {
    const body = await vsix()
    const env = await setup()
    env.fetch.mockResolvedValueOnce(json(manifest({ sha256: sha(body), sizeBytes: body.length + 1 })))
    env.fetch.mockResolvedValueOnce(new Response(body, { status: 200 }))

    const available = await env.service.probeManual()
    expect(available.status).toBe("available")
    if (available.status !== "available") throw new Error("expected update candidate")
    const result = await env.service.installManual(available.candidateId)

    expect(result).toMatchObject({ status: "error", code: "download-size" })
    expect(env.install).not.toHaveBeenCalled()
  })

  it("coalesces concurrent explicit installs into one download and install", async () => {
    const body = await vsix()
    const env = await setup({ config: { autoDownload: false } })
    env.fetch.mockImplementation(async (input) => {
      const url = String(input)
      if (url.endsWith("manifest.json")) {
        return json(manifest({ sha256: sha(body), sizeBytes: body.length }))
      }
      return new Response(body, { status: 200 })
    })
    env.install.mockResolvedValue(undefined)

    const available = await env.service.probeManual()
    expect(available.status).toBe("available")
    if (available.status !== "available") throw new Error("expected update candidate")
    await Promise.all([
      env.service.installManual(available.candidateId),
      env.service.installManual(available.candidateId),
    ])

    expect(env.install).toHaveBeenCalledTimes(1)
    expect(env.fetch.mock.calls.filter((call) => String(call[0]).endsWith("chipmate.vsix"))).toHaveLength(1)
    expect(env.info).toHaveLength(0)
  })

  it("suppresses repeat install attempts while a successful update awaits reload", async () => {
    const body = await vsix()
    const env = await setup()
    env.fetch.mockImplementation(async (input) => {
      const url = String(input)
      if (url.endsWith("manifest.json")) {
        return json(manifest({ sha256: sha(body), sizeBytes: body.length }))
      }
      return new Response(body, { status: 200 })
    })

    const available = await env.service.probeManual()
    expect(available.status).toBe("available")
    if (available.status !== "available") throw new Error("expected update candidate")
    await env.service.installManual(available.candidateId)
    await env.service.installManual(available.candidateId)

    expect(env.install).toHaveBeenCalledTimes(1)
    expect(env.fetch.mock.calls.filter((call) => String(call[0]).endsWith("chipmate.vsix"))).toHaveLength(1)
    expect(env.info).toHaveLength(0)
  })

  it("retries a retained verified VSIX only after another explicit install action", async () => {
    const body = await vsix({ version: "0.0.21" })
    const env = await setup()
    env.fetch.mockImplementation(async (input) => {
      const url = String(input)
      if (url.endsWith("manifest.json")) {
        return json(manifest({ version: "0.0.21", sha256: sha(body), sizeBytes: body.length }))
      }
      return new Response(body, { status: 200 })
    })
    env.install.mockRejectedValue(new Error("原生安装命令不可用"))

    const available = await env.service.probeManual()
    expect(available.status).toBe("available")
    if (available.status !== "available") throw new Error("expected update candidate")
    await env.service.installManual(available.candidateId)
    await env.service.installManual(available.candidateId)

    expect(env.install).toHaveBeenCalledTimes(2)
    expect(env.fetch.mock.calls.filter((call) => String(call[0]).endsWith("chipmate.vsix"))).toHaveLength(1)
    expect(await exists(env.final("0.0.21"))).toBe(true)
  })

  it("revalidates and replaces a modified cached VSIX before retrying installation", async () => {
    const body = await vsix({ version: "0.0.25" })
    const env = await setup()
    env.fetch.mockImplementation(async (input) => {
      const url = String(input)
      if (url.endsWith("manifest.json")) {
        return json(manifest({ version: "0.0.25", sha256: sha(body), sizeBytes: body.length }))
      }
      return new Response(body, { status: 200 })
    })
    env.install.mockRejectedValueOnce(new Error("原生安装命令不可用"))

    const available = await env.service.probeManual()
    expect(available.status).toBe("available")
    if (available.status !== "available") throw new Error("expected update candidate")
    expect(await env.service.installManual(available.candidateId)).toMatchObject({ status: "error", code: "install" })
    await fs.writeFile(env.final("0.0.25"), "已被修改")

    expect(await env.service.installManual(available.candidateId)).toMatchObject({
      status: "installed",
      version: "0.0.25",
    })
    expect(env.install).toHaveBeenCalledTimes(2)
    expect(env.fetch.mock.calls.filter((call) => String(call[0]).endsWith("chipmate.vsix"))).toHaveLength(2)
  })

  it("keeps a manual probe two-step even when automatic installation is enabled", async () => {
    const env = await setup()
    env.fetch.mockResolvedValueOnce(json(manifest({ version: "0.0.22" })))

    const result = await env.service.probeManual()

    expect(result).toMatchObject({ status: "available", currentVersion: "0.0.16", version: "0.0.22" })
    expect(env.install).not.toHaveBeenCalled()
    expect(env.fetch).toHaveBeenCalledTimes(1)
  })

  it("returns release notes with an opaque candidate and rejects forged candidates", async () => {
    const env = await setup()
    env.fetch.mockResolvedValueOnce(
      json(
        manifest({
          version: "0.0.23",
          releaseNotes: "# ChipMate 0.0.23\n\n- Safer updates",
          publishedAt: "2026-07-24T08:00:00.000Z",
        }),
      ),
    )

    const result = await env.service.probeManual()

    expect(result).toMatchObject({
      status: "available",
      version: "0.0.23",
      releaseNotes: "# ChipMate 0.0.23\n\n- Safer updates",
      publishedAt: "2026-07-24T08:00:00.000Z",
    })
    expect(await env.service.installManual("forged")).toMatchObject({ status: "error", code: "manifest" })
    expect(env.install).not.toHaveBeenCalled()
  })

  it("expires candidates before any package download", async () => {
    const clock = { value: 1_000 }
    const env = await setup({ now: () => clock.value })
    env.fetch.mockResolvedValueOnce(json(manifest({ version: "0.0.24" })))
    const result = await env.service.probeManual()
    expect(result.status).toBe("available")
    if (result.status !== "available") throw new Error("expected update candidate")

    clock.value += 31 * 60_000

    expect(await env.service.installManual(result.candidateId)).toMatchObject({ status: "error", code: "manifest" })
    expect(env.fetch).toHaveBeenCalledTimes(1)
    expect(env.install).not.toHaveBeenCalled()
  })
})

describe("update-check version comparison", () => {
  it("compares dotted versions numerically", () => {
    expect(compareVersions("0.0.10", "0.0.9")).toBe(1)
    expect(compareVersions("0.0.9", "0.0.10")).toBe(-1)
    expect(compareVersions("1.0.0", "1.0.0")).toBe(0)
  })
})

async function setup(
  opts: {
    root?: string
    version?: string
    config?: Config
    info?: unknown[]
    warning?: unknown[]
    commandErrors?: Error[]
    receiptError?: Error
    target?: string
    now?: () => number
  } = {},
) {
  const root = opts.root ?? await fs.mkdtemp(path.join(os.tmpdir(), "chipmate-update-check-"))
  if (!opts.root) roots.push(root)
  const state = memento(opts.receiptError)
  const warnings: string[] = []
  const info: Array<{ message: string; items: unknown[] }> = []
  const documents: Array<{ content?: string; language?: string }> = []
  const shownDocuments: unknown[] = []
  const commands: string[] = []
  const logs = { log: [] as string[], warn: [] as string[], error: [] as string[], shown: 0 }
  const fetcher = mock(async () => new Response("", { status: 404 }))
  const install = mock(async (_file: string): Promise<void> => {})
  const context = {
    globalState: state,
    globalStorageUri: vscode.Uri.file(root),
    extension: {
      packageJSON: {
        publisher: "chipmate",
        name: "chipmate",
        version: opts.version ?? "0.0.16",
        chipmatePackageTarget: opts.target ?? TARGET,
      },
    },
    subscriptions: [] as vscode.Disposable[],
  } as unknown as vscode.ExtensionContext

  api.workspace.getConfiguration = () => ({
    get: <T>(key: string, fallback: T) => (key in (opts.config ?? {}) ? (opts.config?.[key] as T) : fallback),
    inspect: <T>(key: string) =>
      key in (opts.config ?? {}) ? { globalValue: opts.config?.[key] as T } : { defaultValue: undefined },
  })
  api.workspace.openTextDocument = async (input) => {
    documents.push(input)
    return { getText: () => input.content ?? "", languageId: input.language ?? "plaintext" }
  }
  api.window.showWarningMessage = async (message) => {
    warnings.push(message)
    return opts.warning?.shift()
  }
  api.window.showInformationMessage = async (message, ...items) => {
    info.push({ message, items })
    return opts.info?.shift()
  }
  api.window.showTextDocument = async (document) => {
    shownDocuments.push(document)
    return undefined
  }
  api.commands.executeCommand = async (command) => {
    commands.push(command)
    const error = opts.commandErrors?.shift()
    if (error) throw error
    return undefined
  }

  const service = new UpdateCheckService(context, {
    fetch: fetcher as unknown as typeof fetch,
    install,
    now: opts.now ?? (() => 1_000),
    updates: () => "http://server.test:6001/packages/manifest.json",
    log: {
      log: (...parts: unknown[]) => logs.log.push(parts.join(" ")),
      warn: (...parts: unknown[]) => logs.warn.push(parts.join(" ")),
      error: (...parts: unknown[]) => logs.error.push(parts.join(" ")),
      show: () => {
        logs.shown += 1
      },
    },
  })
  services.push(service)

  return {
    root,
    state,
    service,
    fetch: fetcher,
    install,
    warnings,
    info,
    documents,
    shownDocuments,
    commands,
    logs,
    final: (version: string) => path.join(root, "update-check", `chipmate.chipmate-${version}.vsix`),
  }
}

function manifest(patch: Record<string, unknown> = {}) {
  const body = Buffer.from("manifest package")
  const item = {
    extensionId: "chipmate.chipmate",
    publisher: "chipmate",
    name: "chipmate",
    version: "0.0.17",
    target: TARGET,
    url: "/packages/chipmate.vsix",
    sha256: sha(body),
    sizeBytes: body.length,
    ...patch,
  }
  return { schemaVersion: 2, latestByTarget: { [TARGET]: item } }
}

function json(value: unknown): Response {
  return new Response(JSON.stringify(value), { status: 200, headers: { "content-type": "application/json" } })
}

function sha(value: Buffer): string {
  return createHash("sha256").update(value).digest("hex")
}

function vsix(patch: Record<string, unknown> = {}): Promise<Buffer> {
  const zip = new yazl.ZipFile()
  const chunks: Buffer[] = []
  const manifest = {
    publisher: "chipmate",
    name: "chipmate",
    version: "0.0.17",
    chipmatePackageTarget: TARGET,
    ...patch,
  }
  zip.addBuffer(Buffer.from(JSON.stringify(manifest)), "extension/package.json")
  zip.addBuffer(Buffer.from("extension payload"), "extension/dist/extension.js")
  return new Promise((resolve, reject) => {
    zip.outputStream.on("data", (chunk: Buffer) => chunks.push(chunk))
    zip.outputStream.on("error", reject)
    zip.outputStream.on("end", () => resolve(Buffer.concat(chunks)))
    zip.end()
  })
}

function memento(receiptError?: Error) {
  const values = new Map<string, unknown>()
  return {
    get: <T>(key: string, fallback?: T) => (values.has(key) ? (values.get(key) as T) : fallback),
    update: async (key: string, value: unknown) => {
      if (key === PENDING_ACTIVATION_KEY && receiptError) throw receiptError
      values.set(key, value)
    },
  } as unknown as vscode.Memento
}

async function exists(file: string) {
  return fs.access(file).then(
    () => true,
    () => false,
  )
}

function aborted(signal: AbortSignal | null | undefined): Promise<void> {
  return new Promise((_, reject) => {
    if (signal?.aborted) {
      reject(new Error("aborted"))
      return
    }
    signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true })
  })
}

it("QA-039 主动取消下载清理临时文件且不触发安装，可重新检查", async () => {
  const env = await setup({ config: { timeoutMs: 1000, downloadTimeoutMs: 10_000 } })
  env.fetch.mockResolvedValueOnce(json(manifest({ sizeBytes: 1, sha256: "0".repeat(64) })))
  const started = Promise.withResolvers<void>()
  env.fetch.mockImplementationOnce(async (_input, init) => {
    started.resolve()
    await aborted(init?.signal)
    throw new Error("下载已取消")
  })
  const candidate = await env.service.probeManual()
  if (candidate.status !== "available") throw new Error("未取得测试更新")
  const pending = env.service.installManual(candidate.candidateId)
  await started.promise
  env.service.cancelDownload()
  expect(await pending).toMatchObject({ status: "error", code: "download" })
  expect(env.install).not.toHaveBeenCalled()
  expect(await exists(env.final("0.0.17"))).toBe(false)
  env.fetch.mockResolvedValueOnce(json(manifest()))
  expect((await env.service.probeManual()).status).toBe("available")
})
