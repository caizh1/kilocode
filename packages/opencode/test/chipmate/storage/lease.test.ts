import { expect, test } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { usingStorageLease } from "../../../src/chipmate/storage/lease"

test("迁移原生锁不会并发进入临界区", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "chipmate-lease-test-"))
  const file = path.join(root, "lease.db")
  let release!: () => void
  let entered = false
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  const first = usingStorageLease(file, async () => {
    entered = true
    await gate
  })
  while (!entered) await Bun.sleep(1)
  let secondEntered = false
  const second = usingStorageLease(file, async () => {
    secondEntered = true
  })
  try {
    await Bun.sleep(20)
    expect(secondEntered).toBe(false)
    release()
    await Promise.all([first, second])
    expect(secondEntered).toBe(true)
  } finally {
    release()
    await Promise.all([first, second])
    await rm(root, { recursive: true })
  }
}, 10000)

test("持锁进程被终止后操作系统自动释放锁", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "chipmate-lease-test-"))
  const file = path.join(root, "lease.db")
  const module = path.resolve(import.meta.dir, "../../../src/chipmate/storage/lease.ts")
  const child = Bun.spawn(
    [
      process.execPath,
      "-e",
      `import { usingStorageLease } from ${JSON.stringify(module)}; await usingStorageLease(${JSON.stringify(file)}, async () => {console.log('已持锁'); await new Promise(() => {})})`,
    ],
    { stdout: "pipe", stderr: "pipe" },
  )
  try {
    const reader = child.stdout.getReader()
    const ready = await reader.read()
    expect(new TextDecoder().decode(ready.value)).toContain("已持锁")
    child.kill("SIGKILL")
    await child.exited
    await usingStorageLease(file, async () => expect(true).toBe(true))
  } finally {
    child.kill()
    await child.exited
    await rm(root, { recursive: true })
  }
}, 10000)
