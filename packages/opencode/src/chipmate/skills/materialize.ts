import { createHash } from "node:crypto"
import { mkdir, mkdtemp, rename, rm, stat, writeFile } from "node:fs/promises"
import path from "node:path"
import type { BuiltinSkill } from "./builtin"

export async function materializeBuiltinSkill(skill: BuiltinSkill, cache: string): Promise<string> {
  if (!skill.files || !Object.keys(skill.files).length) return "builtin"
  const files = Object.entries(skill.files)
  for (const [relative] of files) {
    if (!relative || path.win32.isAbsolute(relative) || relative.includes("\\") ||
        relative.split("/").some(part => !part || part === "." || part === "..")) {
      throw new Error("内置技能包含无效的相对路径")
    }
  }
  const version = createHash("sha256").update(JSON.stringify([skill.content, files])).digest("hex")
  const parent = path.join(cache, "builtin-skills", version)
  const target = path.join(parent, skill.name)
  const manifest = path.join(target, "SKILL.md")
  if (await stat(manifest).then(info => info.isFile(), error => {
    if (error.code === "ENOENT") return false
    throw error
  })) return manifest

  await mkdir(parent, { recursive: true })
  const staging = await mkdtemp(path.join(parent, ".prepare-"))
  try {
    await writeFile(path.join(staging, "SKILL.md"), skill.content)
    for (const [relative, content] of files) {
      const file = path.join(staging, relative)
      await mkdir(path.dirname(file), { recursive: true })
      await writeFile(file, content)
    }
    try {
      await rename(staging, target)
    } catch (error) {
      // 其他进程可能先发布了同一版本。只有完整目录已就位时才使用它。
      const code = (error as NodeJS.ErrnoException).code
      if (!["ENOTEMPTY", "EEXIST", "EPERM", "EACCES"].includes(code ?? "") ||
          !(await stat(manifest).then(info => info.isFile(), () => false))) throw error
    }
    return manifest
  } finally {
    await rm(staging, { recursive: true, force: true })
  }
}
