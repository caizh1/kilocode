import { expect, test } from "bun:test"
import { chmod, mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { recoverSkillWrite, replaceSkillDirectory } from "@opencode-ai/core/chipmate/skill-write"

test.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
  "注册失败后继续删除部分清理的旧文件，并保留后来修改过的残件",
  async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "skill-cleanup-"))
    const base = path.join(root, "skills")
    const stage = path.join(base, "stage")
    const recovery = path.join(root, "profile")
    const id = "openspec-propose"
    let discard: string | undefined
    try {
      await mkdir(path.join(stage, "references"), { recursive: true })
      await writeFile(path.join(stage, "SKILL.md"), "提案正文")
      await writeFile(path.join(stage, "references", "steps.md"), "提案步骤")
      await expect(
        replaceSkillDirectory({
          base,
          id,
          recovery,
          stage,
          async move(from, to) {
            await rename(from, to)
            if (!path.basename(to).startsWith(".discard-")) return
            discard = to
            await chmod(path.join(to, "references"), 0o555)
          },
          async verify() {
            throw new Error("注入注册失败")
          },
        }),
      ).rejects.toThrow("注入注册失败")
      expect(discard).toBeDefined()
      const ref = path.join(discard!, "references", "steps.md")
      // 文件系统可能在首次删除到达受限子目录时提前结束，固定为已完成部分删除的状态。
      await rm(path.join(discard!, "SKILL.md"), { force: true })
      expect(await readFile(ref, "utf8")).toBe("提案步骤")
      await chmod(path.dirname(ref), 0o755)
      await writeFile(ref, "用户编辑的步骤")
      expect(await recoverSkillWrite(base, id, recovery)).toBe("done")
      expect(await readFile(ref, "utf8")).toBe("用户编辑的步骤")
      await writeFile(ref, "提案步骤")
      expect(await recoverSkillWrite(base, id, recovery)).toBe("done")
      await expect(readFile(ref)).rejects.toHaveProperty("code", "ENOENT")
    } finally {
      if (discard) await chmod(path.join(discard, "references"), 0o755).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") throw error
      })
      await rm(root, { recursive: true, force: true })
    }
  },
)
