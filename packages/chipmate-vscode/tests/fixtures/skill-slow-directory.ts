import fs from "node:fs/promises"
import path from "node:path"
import { mock } from "bun:test"

const methods = { ...fs }
const root = process.env.CHIPMATE_VSCODE_GLOBAL_STORAGE!
const target = path.join(root, "config", "skills")
const trigger = path.join(root, "delay-skill-directory")
const readdir = async (...args: Parameters<typeof fs.readdir>) => {
  if (args[0] === target) {
    const delay = await methods.unlink(trigger).then(
      () => true,
      (error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") throw error
        return false
      },
    )
    if (delay) {
      await methods.writeFile(trigger + ".started", "开始一次全局 Skill 目录慢读")
      await Bun.sleep(2_800)
    }
  }
  return methods.readdir(...args)
}
mock.module("node:fs/promises", () => ({ ...methods, readdir, default: { ...methods, readdir } }))

const [entry] = process.argv.splice(2, 1)
process.argv[1] = entry
await import(entry)
