import { afterEach, expect, spyOn, test } from "bun:test"
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import * as subprocess from "../../src/util/process"
import { assertNoBackends, localHostPids, remoteHostPids } from "../../src/chipmate/storage-migration/processes"

const cleanups: Array<() => void> = []
afterEach(() =>
  cleanups
    .splice(0)
    .reverse()
    .forEach((cleanup) => cleanup()),
)

function inventory(own: string[], others: string[], executables: Record<string, string> = {}) {
  const uid = process.geteuid?.()
  if (uid === undefined) throw new Error("此测试要求支持账号隔离的进程平台")
  const command = spyOn(subprocess, "exec").mockImplementation(async (program, args) => {
    expect(program).toBe("ps")
    if (args.includes("comm=")) {
      const pid = args[args.indexOf("-p") + 1]
      return { stdout: `${executables[pid] ?? "/extension/bin/chipmate"}\n`, stderr: "" }
    }
    const scoped = args.includes("-u") && args[args.indexOf("-u") + 1] === String(uid)
    return { stdout: [...own, ...(scoped ? [] : others)].join("\n"), stderr: "" }
  })
  cleanups.push(() => command.mockRestore())
  return command
}

test.skipIf(process.platform !== "win32")("Windows 宿主检查同时识别真实盘符和扩展 URI 的小写盘符", async () => {
  const temporary = await mkdtemp(path.join(os.tmpdir(), "chipmate-host-case-"))
  const profile = await realpath(temporary)
  const alias = profile.replace(/^[A-Z]:/, (drive) => drive.toLowerCase())
  const source = path.join(alias, "User", "globalStorage", "chipmate.chipmate")
  const command = spyOn(subprocess, "exec").mockImplementation(async (_, args) => {
    const pid = args.includes(`--user-data-dir=${profile}`) ? 101 : 102
    return { stdout: `0\t50\t${pid}\textension-host [1]`, stderr: "" }
  })
  try {
    await mkdir(source, { recursive: true })
    const expected = profile === alias ? [101] : [101, 102]
    expect([...(await localHostPids(profile, source))].sort()).toEqual(expected)
    expect(command).toHaveBeenCalledTimes(expected.length)
  } finally {
    command.mockRestore()
    await rm(temporary, { recursive: true, force: true })
  }
})

test.skipIf(process.platform === "win32")("远程宿主只包含当前账号，其他账号的独立目录不会阻止迁移", async () => {
  inventory(
    [
      "101 /home/owner/.vscode-server/node --type=extensionHost",
      "102 /home/owner/.vscode-server/node --type=extensionHost",
    ],
    ["201 /home/other/.vscode-server/node --type=extensionHost"],
  )
  expect(await remoteHostPids()).toEqual(new Set([101, 102]))
})

test.skipIf(process.platform === "win32")("其他账号的后端不会被认作当前数据目录的写入者", async () => {
  inventory(
    ["101 /home/owner/.vscode-server/node --type=extensionHost"],
    ["201 /home/other/extensions/bin/chipmate serve --port 0"],
  )
  await expect(assertNoBackends([], "/home/owner/data/globalStorage/chipmate.chipmate")).resolves.toBeUndefined()
})

test.skipIf(process.platform === "win32")("当前账号的实际后端仍阻止迁移，并提供可核对的进程编号", async () => {
  inventory(["301 /home/owner/extensions/bin/chipmate serve --port 0"], [])
  await expect(assertNoBackends([], "/home/owner/data/globalStorage/chipmate.chipmate")).rejects.toThrow("301")
})

test.skipIf(process.platform === "win32")("当前账号的迁移辅助进程不会被误认作业务后端", async () => {
  inventory(
    [
      "401 /home/owner/extensions/bin/chipmate storage-migrate /home/owner/data",
      "402 /home/owner/extensions/bin/chipmate storage-claim-legacy /home/owner/data",
      "403 /home/owner/extensions/bin/chipmate storage-verify /home/owner/data",
      "404 /home/owner/extensions/bin/chipmate storage-register /home/owner/data --pid 101",
      "405 /home/owner/extensions/bin/chipmate storage-request /home/owner/data",
      "406 /home/owner/extensions/bin/chipmate storage-control /home/owner/data --action pause",
      "407 /home/owner/extensions/bin/chipmate storage-status /home/owner/data --json",
      "408 /home/owner/extensions/bin/chipmate storage-audit /home/owner/data",
    ],
    [],
  )
  await expect(assertNoBackends([401], "/home/owner/data")).resolves.toBeUndefined()
})

test.skipIf(process.platform === "win32")("命令行出现旧目录的普通进程不会阻塞迁移", async () => {
  inventory(["501 /usr/bin/python3 check.py /home/owner/data"], [], { 501: "/usr/bin/python3" })
  await expect(assertNoBackends([], "/home/owner/data")).resolves.toBeUndefined()
})

test.skipIf(process.platform === "win32")("后端参数中的迁移命令字样不会跳过停写检查", async () => {
  inventory(["601 /extension/bin/chipmate serve --directory /home/owner/data/storage-migrate"], [])
  await expect(assertNoBackends([], "/home/owner/data")).rejects.toThrow("PID 601")
})

test.skipIf(process.platform === "win32")("正在运行的索引进程仍然阻止迁移", async () => {
  const executable = process.platform === "linux" ? "chipmate-indexe" : "chipmate-indexer"
  inventory(["602 /extension/bin/chipmate-indexer"], [], { 602: executable })
  await expect(assertNoBackends([], "/home/owner/data")).rejects.toThrow("PID 602")
})

test.skipIf(process.platform === "win32")("当前账号没有可确认的远程宿主时不能借用其他账号的清单", async () => {
  inventory([], ["201 /home/other/.vscode-server/node --type=extensionHost"])
  await expect(remoteHostPids()).rejects.toThrow("无法确认远程扩展宿主清单")
})
