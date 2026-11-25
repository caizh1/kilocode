import { expect, test } from "bun:test"
import { lstat, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { lockWindowsSkill, windowsSkillTransactions } from "@opencode-ai/core/chipmate/windows-skill-lock"

test("新版恢复不会取走旧锁，旧窗口可以完成自己的接管", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "skill-legacy-lock-"))
  try {
    const base = path.join(root, "skills")
    const file = path.join(root, windowsSkillTransactions, ".locks", "uml.lock")
    await mkdir(path.dirname(file), { recursive: true })
    const stale = JSON.stringify({ pid: 2147483647, createdAt: new Date().toISOString() })
    await writeFile(file, stale)
    await expect(lockWindowsSkill(base, "uml", 0)).rejects.toThrow()
    expect(await readFile(file, "utf8")).toBe(stale)

    // 旧窗口回收遗留锁，并进入复制阶段。新窗口仍不能接管。
    await rm(file)
    const active = JSON.stringify({ pid: process.pid, createdAt: new Date().toISOString() })
    await writeFile(file, active, { flag: "wx" })
    await expect(lockWindowsSkill(base, "uml", 0)).rejects.toThrow()
    expect(await readFile(file, "utf8")).toBe(active)
    await rm(file)
    await (
      await lockWindowsSkill(base, "uml", 0)
    )()
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test("Windows Skill 写锁能在无需硬链接的文件系统上排斥旧写入器", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "skill-directory-lock-"))
  try {
    const base = path.join(root, "skills")
    const file = path.join(root, windowsSkillTransactions, ".locks", "uml.lock")
    const unlock = await lockWindowsSkill(base, "uml", 0)
    try {
      expect((await lstat(file)).isDirectory()).toBe(true)
      await expect(writeFile(file, "", { flag: "wx" })).rejects.toThrow()
      // 旧窗口读不到 PID 时会尝试非递归删除。目录仍必须保留。
      await expect(rm(file, { force: true })).rejects.toThrow()
      expect((await lstat(file)).isDirectory()).toBe(true)
    } finally {
      await unlock()
    }
    await mkdir(file)
    await (
      await lockWindowsSkill(base, "uml", 0)
    )()
    await expect(lstat(file)).rejects.toHaveProperty("code", "ENOENT")
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
