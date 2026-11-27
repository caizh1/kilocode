import { afterEach, expect, spyOn, test } from "bun:test"
import * as vscode from "vscode"
import { chmod, link, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { createInterface } from "node:readline"
import { Readable } from "node:stream"
import * as locations from "@opencode-ai/core/chipmate/storage-migration/location"
import { migrateStorage, readState } from "@opencode-ai/core/chipmate/storage-migration/transaction"
import * as processes from "../../src/chipmate/storage-migration/processes"
import * as client from "../../src/chipmate/storage-migration/client"
import * as server from "../../src/services/cli-backend/server-manager"
import * as subprocess from "../../src/util/process"
import { prepareStorage } from "../../src/chipmate/storage-migration/bootstrap"
import { durable } from "@opencode-ai/core/chipmate/storage-migration/files"

const cleanups: Array<() => void | Promise<void>> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

async function fixture() {
  const root = await mkdtemp(path.join(os.tmpdir(), "chipmate-bootstrap-test-"))
  cleanups.push(() => rm(root, { recursive: true, force: true }))
  const source = path.join(root, "source")
  await mkdir(source)
  await writeFile(path.join(source, "record.txt"), "原始数据必须保留")
  const resolve = locations.resolveStorageLocation
  const location = await resolve(source, { home: root, env: { XDG_DATA_HOME: root } })
  const resolver = spyOn(locations, "resolveStorageLocation").mockImplementation((value) =>
    resolve(value, { home: root, env: { XDG_DATA_HOME: root } }),
  )
  cleanups.push(() => resolver.mockRestore())
  const managed = server.resolveManagedServerEnv
  const environment = spyOn(server, "resolveManagedServerEnv").mockImplementation((env, storage) => ({
    ...managed(env, storage),
    CHIPMATE_TEST_STORAGE_HOME: root,
    XDG_DATA_HOME: root,
  }))
  cleanups.push(() => environment.mockRestore())
  const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`
  const cli = path.join(root, "cli.sh")
  const directory = path.resolve(import.meta.dir, "../../../opencode")
  await writeFile(
    cli,
    `#!/bin/sh\nexec ${quote(process.execPath)} run --cwd ${quote(directory)} --conditions=node src/index.ts "$@"\n`,
  )
  await chmod(cli, 0o700)
  const executable = spyOn(server, "resolveCliPath").mockReturnValue(cli)
  const hosts = spyOn(processes, "localHostPids").mockResolvedValue(new Set([process.pid]))
  const backends = spyOn(processes, "assertNoBackends").mockResolvedValue(undefined)
  const progress = spyOn(vscode.window, "withProgress")
  const warnings = spyOn(vscode.window, "showWarningMessage")
  const errors = spyOn(vscode.window, "showErrorMessage")
  cleanups.push(() => {
    executable.mockRestore()
    hosts.mockRestore()
    backends.mockRestore()
    progress.mockRestore()
    warnings.mockRestore()
    errors.mockRestore()
  })
  const context = {
    globalStorageUri: vscode.Uri.file(source),
    extensionPath: root,
    extension: { packageJSON: { version: "1.2.40" } },
    subscriptions: [],
  } as unknown as vscode.ExtensionContext
  return { root, source, location, cli, context, progress, warnings, errors }
}

// 从真实扩展启动函数经过正式子进程协议和迁移事务；VS Code 展示及外部进程清单使用测试边界。
test.skipIf(process.platform === "win32")(
  "已完成的迁移仍验证文件，但重启和升级均不再显示优化通知",
  async () => {
    const setup = await fixture()
    await migrateStorage({ location: setup.location, safe: async () => {}, validate: async () => "一致" })
    const before = await readState(setup.location)
    await writeFile(path.join(setup.location.directory, "new-record.txt"), "迁移后新增的数据")
    expect((await prepareStorage(setup.context)).fsPath).toBe(setup.location.directory)
    setup.context.extension.packageJSON.version = "1.2.41"
    expect((await prepareStorage(setup.context)).fsPath).toBe(setup.location.directory)
    expect(setup.progress).not.toHaveBeenCalled()
    expect(await readState(setup.location)).toEqual(before)
    expect(await readFile(path.join(setup.location.directory, "new-record.txt"), "utf8")).toBe("迁移后新增的数据")
    // 完成标记不能替代必要校验：定位目录缺失必须继续拒绝启动。
    await rm(setup.location.directory, { recursive: true })
    await expect(prepareStorage(setup.context)).rejects.toThrow("已迁移的数据目录或定位记录不可用")
    expect(setup.errors).toHaveBeenCalledTimes(1)
  },
  20000,
)

test.skipIf(process.platform === "win32")(
  "受阻后已经登记旧目录时，另一个迁移持锁不会使本窗口回退超时",
  async () => {
    const setup = await fixture()
    // 真实文件系统拒绝不支持的硬链接，触发提交前安全回退。
    await link(path.join(setup.source, "record.txt"), path.join(setup.source, "linked.txt"))
    const run = client.runStorageMigration
    const migration = spyOn(client, "runStorageMigration").mockImplementation(async (input) => {
      try {
        return await run(input)
      } catch (error) {
        // 确定性交错：另一个真实迁移进程抢到锁，正在等其他窗口停止写入。
        const child = Bun.spawn([setup.cli, "storage-migrate", setup.source], {
          env: input.env,
          stdin: "pipe",
          stdout: "pipe",
          stderr: "ignore",
        })
        cleanups.push(async () => {
          child.kill("SIGKILL")
          await child.exited
        })
        const reader = createInterface({ input: Readable.fromWeb(child.stdout as never) })
        for await (const line of reader) {
          if (!line.startsWith("{")) continue
          if (JSON.parse(line).type === "safety") break
        }
        expect(child.exitCode).toBeNull()
        throw error
      }
    })
    cleanups.push(() => migration.mockRestore())
    expect((await prepareStorage(setup.context)).fsPath).toBe(setup.source)
    expect(setup.errors).not.toHaveBeenCalled()
    expect(setup.warnings).toHaveBeenCalledTimes(1)
    const participant = JSON.parse(
      await readFile(path.join(setup.location.control, "participants", `${process.pid}.json`), "utf8"),
    )
    expect(participant.mode).toBe("legacy")
    expect((await readState(setup.location))?.phase).not.toBe("complete")
    expect(await readFile(path.join(setup.source, "record.txt"), "utf8")).toBe("原始数据必须保留")
  },
  45000,
)

test.skipIf(process.platform === "win32")(
  "同账号独立目录的真实宿主不会阻塞本目录迁移",
  async () => {
    const setup = await fixture()
    const child = Bun.spawn([process.execPath, "-e", "setInterval(() => {}, 1000)"], {
      stdout: "ignore",
      stderr: "ignore",
    })
    cleanups.push(async () => {
      child.kill("SIGKILL")
      await child.exited
    })
    const owner = await processes.processIdentity(child.pid)
    expect(owner).toBeDefined()
    const other = await locations.resolveStorageLocation(path.join(setup.root, "other-profile"))
    await durable(path.join(other.control, "participants", `${child.pid}.json`), {
      ...owner,
      id: other.id,
      generation: 1,
      mode: "legacy",
      version: "1.2.40",
    })
    const hosts = spyOn(processes, "localHostPids").mockResolvedValue(new Set([process.pid, child.pid]))
    cleanups.push(() => hosts.mockRestore())
    expect((await prepareStorage(setup.context)).fsPath).toBe(setup.location.directory)
    expect(child.exitCode).toBeNull()
    expect(setup.errors).not.toHaveBeenCalled()
  },
  20000,
)

test.skipIf(process.platform === "win32")(
  "首次迁移显示进度并保存完成标记",
  async () => {
    const setup = await fixture()
    expect((await prepareStorage(setup.context)).fsPath).toBe(setup.location.directory)
    expect(setup.progress).toHaveBeenCalledTimes(1)
    expect((await readState(setup.location))?.phase).toBe("complete")
    const registered = JSON.parse(await readFile(path.join(setup.location.control, "participants", `${process.pid}.json`), "utf8"))
    expect(registered.protocol).toBe(2)
    expect(registered.registration).toBeString()
    expect(registered.instance).toBeString()
    expect(await readFile(path.join(setup.location.directory, "record.txt"), "utf8")).toBe("原始数据必须保留")
  },
  20000,
)

test.skipIf(process.platform === "win32")(
  "没有安全回退记录时仍必须经过真实命令取得旧目录写入资格",
  async () => {
    const setup = await fixture()
    const migration = spyOn(client, "runStorageMigration").mockRejectedValue(new Error("辅助进程提前退出"))
    const commands = spyOn(subprocess, "exec")
    cleanups.push(() => {
      migration.mockRestore()
      commands.mockRestore()
    })
    expect((await prepareStorage(setup.context)).fsPath).toBe(setup.source)
    expect(commands.mock.calls.some(([, args]) => args[0] === "storage-claim-legacy")).toBe(true)
    const participant = JSON.parse(
      await readFile(path.join(setup.location.control, "participants", `${process.pid}.json`), "utf8"),
    )
    expect(participant.mode).toBe("legacy")
    expect(setup.errors).not.toHaveBeenCalled()
  },
  20000,
)

test.skipIf(process.platform === "win32")(
  "回退也失败时同时呈现最初原因和回退错误",
  async () => {
    const setup = await fixture()
    const migration = spyOn(client, "runStorageMigration").mockRejectedValue(new Error("最初的迁移失败原因"))
    const exec = subprocess.exec
    const commands = spyOn(subprocess, "exec").mockImplementation((command, args, options) => {
      if (args[0] === "storage-claim-legacy") return Promise.reject(new Error("回退命令等待锁超时"))
      return exec(command, args, options)
    })
    cleanups.push(() => {
      migration.mockRestore()
      commands.mockRestore()
    })
    await expect(prepareStorage(setup.context)).rejects.toThrow(
      "最初的迁移失败原因；恢复原数据目录失败：回退命令等待锁超时",
    )
    expect(setup.warnings).not.toHaveBeenCalled()
    expect(setup.errors).toHaveBeenCalledTimes(1)
  },
  20000,
)

test.skipIf(process.platform === "win32")(
  "迁移协议保留宿主的具体安全检查原因",
  async () => {
    const setup = await fixture()
    await expect(
      client.runStorageMigration({
        cli: setup.cli,
        source: setup.source,
        env: server.resolveManagedServerEnv(process.env, path.join(setup.root, "runtime")),
        safe: async () => {
          throw new Error("另一个窗口尚未暂停原数据目录写入")
        },
        progress: () => {},
      }),
    ).rejects.toThrow("另一个窗口尚未暂停原数据目录写入")
  },
  20000,
)
