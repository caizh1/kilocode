import { afterEach, expect, spyOn, test } from "bun:test"
import * as subprocess from "../../src/util/process"
import { assertNoBackends, remoteHostPids } from "../../src/chipmate/storage-migration/processes"

const cleanups: Array<() => void> = []
afterEach(() =>
  cleanups
    .splice(0)
    .reverse()
    .forEach((cleanup) => cleanup()),
)

function inventory(own: string[], others: string[]) {
  const uid = process.geteuid?.()
  if (uid === undefined) throw new Error("此测试要求支持账号隔离的进程平台")
  const command = spyOn(subprocess, "exec").mockImplementation(async (program, args) => {
    expect(program).toBe("ps")
    if (args.includes("comm=")) return { stdout: "/extension/bin/chipmate\n", stderr: "" }
    const scoped = args.includes("-u") && args[args.indexOf("-u") + 1] === String(uid)
    return { stdout: [...own, ...(scoped ? [] : others)].join("\n"), stderr: "" }
  })
  cleanups.push(() => command.mockRestore())
  return command
}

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
    ],
    [],
  )
  await expect(assertNoBackends([401], "/home/owner/data")).resolves.toBeUndefined()
})

test.skipIf(process.platform === "win32")("当前账号没有可确认的远程宿主时不能借用其他账号的清单", async () => {
  inventory([], ["201 /home/other/.vscode-server/node --type=extensionHost"])
  await expect(remoteHostPids()).rejects.toThrow("无法确认远程扩展宿主清单")
})
