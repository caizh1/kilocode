import { expect, test } from "bun:test"
import { createHash, randomUUID } from "node:crypto"
import * as fs from "node:fs"
import * as io from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { readSkillArchive, validateSkillFiles } from "@chipmate/skill-spec"
import { skillWriteVersion } from "@opencode-ai/core/chipmate/skill-write"
import { windowsSkillTakeoverFlag } from "@opencode-ai/core/chipmate/windows-skill-lock"
import { recoverWindowsLegacySkill } from "../../src/chipmate/skill/windows-legacy-recovery"

const id = "openspec-propose"
const manifest = "SKILL.md"
const previous = "# 第一版\n"
const next = "# 第二版\n"

function files(body: string) {
  const input = [
    { path: "README.md", data: Buffer.from(body), mode: 0o644 },
    {
      path: manifest,
      data: Buffer.from(
        `---\nname: ${id}\ndescription: 用于项目变更的本地测试技能。\n---\n\n${body}\n先收集需求，再记录提案和验证步骤。\n`,
      ),
      mode: 0o644,
    },
  ]
  return readSkillArchive(validateSkillFiles(id, input).archive).sort((a, b) => a.path.localeCompare(b.path))
}

async function fixture(scope: "project" | "global", committed = false) {
  const folder = await io.realpath(await io.mkdtemp(path.join(os.tmpdir(), "chipmate-skill-takeover-")))
  const workspace = path.join(folder, "project")
  const config = path.join(folder, "profile")
  const root = scope === "global" ? config : path.join(workspace, ".chipmate-v2")
  const base = path.join(root, "skills")
  const target = path.join(base, id)
  const legacy = path.join(root, ".skill-install-transactions")
  const home = path.join(legacy, id)
  const lock = path.join(legacy, ".locks", id + ".lock")
  const staging = path.join(home, "staging-" + randomUUID())
  const backup = path.join(home, "backup-" + randomUUID())
  await Promise.all([target, staging, backup, path.dirname(lock)].map((dir) => io.mkdir(dir, { recursive: true })))
  const before = files(previous)
  const after = files(next)
  const checksum = createHash("sha256")
  for (const file of before) checksum.update(file.path).update("\0").update(file.data).update("\0")
  await Promise.all([
    ...before.map((file) => io.writeFile(path.join(backup, file.path), file.data)),
    ...after.map((file) => io.writeFile(path.join(staging, file.path), file.data)),
    ...after
      .filter((file) => committed || file.path !== manifest)
      .map((file) => io.writeFile(path.join(target, file.path), file.data)),
  ])
  const staged = validateSkillFiles(id, after)
  expect(staged.valid).toBe(true)
  await io.writeFile(
    path.join(home, "record.json"),
    JSON.stringify({
      version: 1,
      id,
      scope,
      target,
      staging,
      backup,
      previousExists: true,
      phase: committed ? "committed" : "copying",
      backupSha256: checksum.digest("hex"),
      snapshotSha256: staged.snapshotSha256,
    }),
  )
  const pid = Bun.spawn([process.execPath, "-e", "setInterval(() => {}, 1000)"], { windowsHide: true })
  await io.writeFile(lock, JSON.stringify({ pid: pid.pid, createdAt: new Date().toISOString() }))
  return {
    config,
    workspace,
    base,
    target,
    home,
    lock,
    backup,
    pid,
    async stop() {
      pid.kill()
      await pid.exited
    },
    async [Symbol.asyncDispose]() {
      pid.kill()
      await pid.exited
      await io.rm(folder, { recursive: true, force: true })
    },
  }
}

// 非 Windows 测试只验证事务和文件内容。原生句柄的共享语义由下面的 Windows 用例验证。
function filesystem(beforePublish?: (file: string) => void) {
  return {
    pin(file: string) {
      if (!fs.lstatSync(file).isDirectory()) throw new Error("目标目录无效")
      return { close() {} }
    },
    read(file: string, limit: number) {
      const result = fs.readFileSync(file)
      if (result.length > limit) throw new Error("超出读取限制")
      return result
    },
    lock(file: string) {
      return {
        close() {},
        read: (limit: number) => this.read(file, limit),
        move: (to: string) => fs.renameSync(file, to),
        remove: () => fs.unlinkSync(file),
      }
    },
    publish(from: string, to: string) {
      beforePublish?.(to)
      fs.copyFileSync(from, to, fs.constants.COPYFILE_EXCL)
    },
  }
}

for (const scope of ["project", "global"] as const) {
  test(`旧版 ${scope} 写入者退出后，只有新版也能恢复旧正文`, async () => {
    await using data = await fixture(scope)
    const run = () => recoverWindowsLegacySkill(scope, data.config, data.workspace, id, filesystem())
    expect(await run()).toBe(false)
    expect(await io.readFile(path.join(data.backup, manifest), "utf8")).toContain(previous)
    await data.stop()
    expect(await run()).toBe(true)
    expect(await io.readFile(path.join(data.target, manifest), "utf8")).toContain(previous)
    expect((await skillWriteVersion(data.base, id)).pending).toBe(false)
  })
}

test("恢复在清单发布前中断，下一次使用同一份未改动的备份", async () => {
  await using data = await fixture("project")
  await data.stop()
  const run = (disk: ReturnType<typeof filesystem>) =>
    recoverWindowsLegacySkill("project", data.config, data.workspace, id, disk)
  await expect(
    run(
      filesystem((file) => {
        if (path.basename(file) === manifest) throw new Error("注入恢复中断")
      }),
    ),
  ).rejects.toThrow("注入恢复中断")
  expect((await skillWriteVersion(data.base, id)).pending).toBe(true)
  await expect(io.stat(data.lock)).rejects.toHaveProperty("code", "ENOENT")
  expect(await run(filesystem())).toBe(true)
  expect(await io.readFile(path.join(data.target, manifest), "utf8")).toContain(previous)
})

for (const change of ["编辑", "卸载", "损坏备份"] as const) {
  test(`保留${change}后的文件与待恢复状态`, async () => {
    await using data = await fixture("project")
    await data.stop()
    const readme = path.join(data.target, "README.md")
    if (change === "编辑") await io.writeFile(readme, "手工内容")
    if (change === "卸载") await io.rename(data.target, data.target + "-removed")
    if (change === "损坏备份") await io.writeFile(path.join(data.backup, "README.md"), "损坏")
    await expect(recoverWindowsLegacySkill("project", data.config, data.workspace, id, filesystem())).rejects.toThrow()
    expect((await skillWriteVersion(data.base, id)).pending).toBe(true)
    if (change === "卸载") await expect(io.stat(data.target)).rejects.toHaveProperty("code", "ENOENT")
    else expect(await io.readFile(readme, "utf8")).toBe(change === "编辑" ? "手工内容" : next)
  })
}

test("验证已提交的新版并保留其正文", async () => {
  await using data = await fixture("global", true)
  await data.stop()
  expect(await recoverWindowsLegacySkill("global", data.config, data.workspace, id, filesystem())).toBe(true)
  expect(await io.readFile(path.join(data.target, manifest), "utf8")).toContain(next)
  expect((await skillWriteVersion(data.base, id)).pending).toBe(false)
})

test("备份完成但尚未替换文件时，只结束事务", async () => {
  await using data = await fixture("project")
  await data.stop()
  for (const entry of await io.readdir(data.backup)) {
    await io.copyFile(path.join(data.backup, entry), path.join(data.target, entry))
  }
  const record = path.join(data.home, "record.json")
  const state = JSON.parse(await io.readFile(record, "utf8"))
  await io.writeFile(record, JSON.stringify({ ...state, phase: "backup-ready" }))
  const file = path.join(data.target, manifest)
  const before = await io.stat(file, { bigint: true })
  expect(await recoverWindowsLegacySkill("project", data.config, data.workspace, id, filesystem())).toBe(true)
  expect(await io.readFile(file, "utf8")).toContain(previous)
  expect((await io.stat(file, { bigint: true })).mtimeNs).toBe(before.mtimeNs)
})

test("旧窗口在旧锁移存后抢先取得锁，新版让出写入权", async () => {
  await using data = await fixture("project")
  await data.stop()
  const disk = filesystem()
  const open = disk.lock
  disk.lock = function (file) {
    const handle = open.call(this, file)
    return {
      ...handle,
      move(to: string) {
        handle.move(to)
        fs.writeFileSync(file, JSON.stringify({ pid: process.pid, createdAt: new Date().toISOString() }), {
          flag: "wx",
        })
      },
    }
  }
  expect(await recoverWindowsLegacySkill("project", data.config, data.workspace, id, disk)).toBe(false)
  expect(JSON.parse(await io.readFile(data.lock, "utf8")).pid).toBe(process.pid)
  expect(await io.readFile(path.join(data.backup, manifest), "utf8")).toContain(previous)
  await expect(io.stat(path.join(data.target, manifest))).rejects.toHaveProperty("code", "ENOENT")
})

test("恢复写入前新建的同名文件得到保留", async () => {
  await using data = await fixture("project")
  await data.stop()
  const manifestFile = path.join(data.target, manifest)
  const disk = filesystem((file) => {
    if (file === manifestFile) fs.writeFileSync(file, "用户的新版本", { flag: "wx" })
  })
  await expect(recoverWindowsLegacySkill("project", data.config, data.workspace, id, disk)).rejects.toHaveProperty(
    "code",
    "EEXIST",
  )
  expect(await io.readFile(manifestFile, "utf8")).toBe("用户的新版本")
  expect((await skillWriteVersion(data.base, id)).pending).toBe(true)
})

test.skipIf(process.platform !== "win32")(
  "原生 Windows CLI 接管旧锁时保留活跃写入者的备份",
  async () => {
    await using data = await fixture("global")
    const run = async () => {
      const child = Bun.spawn(
        [
          process.execPath,
          path.resolve(import.meta.dir, "../../src/index.ts"),
          "skill-recover-legacy-windows",
          "global",
          data.config,
          data.workspace,
          id,
        ],
        {
          env: { ...process.env, [windowsSkillTakeoverFlag]: "1" },
          stdout: "pipe",
          stderr: "pipe",
          windowsHide: true,
        },
      )
      const [status, stdout, stderr] = await Promise.all([
        child.exited,
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
      ])
      expect(status, stderr).toBe(0)
      return stdout.trim()
    }
    expect(await run()).toBe("busy")
    expect(await io.readFile(path.join(data.backup, manifest), "utf8")).toContain(previous)
    await data.stop()
    // PID 已退出，但旧协议文件仍被打开。系统共享检查必须先拒绝独占接管。
    const held = await io.open(data.lock, "r+")
    try {
      expect(await run()).toBe("busy")
      await expect(io.stat(path.join(data.target, manifest))).rejects.toHaveProperty("code", "ENOENT")
    } finally {
      await held.close()
    }
    expect(await run()).toBe("restored")
    expect(await io.readFile(path.join(data.target, manifest), "utf8")).toContain(previous)
  },
  15_000,
)

test.skipIf(process.platform !== "win32")("原生 Windows 恢复期间，旧窗口不能改名卸载正在恢复的目录", async () => {
  await using data = await fixture("project")
  const disk = (await import("../../src/chipmate/skill/windows-recovery-files")).openWindowsRecoveryFiles()
  try {
    const target = disk.pin(data.target)
    try {
      const peer = Bun.spawn(
        [
          process.execPath,
          "-e",
          "await require('node:fs/promises').rename(process.argv[1], process.argv[2])",
          data.target,
          data.target + "-removed",
        ],
        { windowsHide: true, stdout: "ignore", stderr: "ignore" },
      )
      expect(await peer.exited).not.toBe(0)
      expect((await io.stat(data.target)).isDirectory()).toBe(true)
    } finally {
      target.close()
    }
    await io.rename(data.target, data.target + "-removed")
  } finally {
    disk.close()
  }
})
