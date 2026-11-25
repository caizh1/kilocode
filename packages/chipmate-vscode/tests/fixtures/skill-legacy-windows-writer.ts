import { randomUUID } from "node:crypto"
import * as fs from "node:fs/promises"
import path from "node:path"

const [base, scope, fail, takeover] = process.argv.slice(2)
const id = "uml"
const root = path.join(path.dirname(base), ".skill-install-transactions")
const lock = path.join(root, ".locks", id + ".lock")
const home = path.join(root, id)
const target = path.join(base, id)
const staging = path.join(home, "staging-" + randomUUID())
const backup = path.join(home, "backup-" + randomUUID())
const manifest = path.join(target, "SKILL.md")

// 复现已发布写入器的锁名、记录格式与复制顺序。
await fs.mkdir(path.dirname(lock), { recursive: true })
if (takeover) {
  const owner = JSON.parse(await fs.readFile(lock, "utf8")) as { pid: number }
  try {
    process.kill(owner.pid, 0)
    throw new Error("旧窗口尚未退出")
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error
  }
  await fs.rm(lock)
}
const handle = await fs.open(lock, "wx")
await handle.writeFile(JSON.stringify({ pid: process.pid, createdAt: new Date().toISOString() }))
try {
  if (takeover) {
    const interrupted = JSON.parse(await fs.readFile(path.join(home, "record.json"), "utf8")) as { backup: string }
    await fs.rm(target, { recursive: true, force: true })
    await fs.cp(interrupted.backup, target, { recursive: true })
    await fs.rm(home, { recursive: true })
  }
  await fs.cp(target, backup, { recursive: true })
  await fs.cp(target, staging, { recursive: true })
  await fs.writeFile(path.join(staging, "SKILL.md"), (await fs.readFile(manifest, "utf8")).replace("第一版", "第二版"))
  await fs.writeFile(
    path.join(home, "record.json"),
    JSON.stringify({ version: 1, id, scope, target, staging, backup, previousExists: true, phase: "copying" }),
  )
  await fs.rm(target, { recursive: true })
  await fs.mkdir(target)
  await Bun.write(Bun.stdout, JSON.stringify({ staging, backup }) + "\n")
  await new Response(Bun.stdin.stream()).text()
  try {
    if (fail === "true") throw new Error("注入旧窗口复制失败")
    await fs.cp(staging, target, { recursive: true })
  } catch (error) {
    await fs.rm(target, { recursive: true, force: true })
    await fs.cp(backup, target, { recursive: true })
    if (fail !== "true") throw error
  }
  await fs.rm(home, { recursive: true })
} finally {
  await handle.close()
  await fs.rm(lock, { force: true })
}
