import { expect, test } from "bun:test"
import { chmod, mkdtemp, readFile, rename, rm, utimes } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { ownedLockRelease } from "@opencode-ai/core/chipmate/owned-lock-release"
import { Flock } from "@opencode-ai/core/util/flock"
import { Hash } from "@opencode-ai/core/util/hash"

const key = "config:global:test"
const options = { checkLocalOwner: true, retireOnRelease: true, timeoutMs: 150, staleMs: 15_000, baseDelayMs: 20, maxDelayMs: 20 }

test("持有者存活时，心跳超过阈值也不能让第二个写者进入", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "chipmate-lock-heartbeat-"))
  try {
    await using _owner = await Flock.acquire(key, { ...options, dir })
    const old = new Date(Date.now() - 90_000)
    await utimes(path.join(dir, Hash.fast(key) + ".lock", "heartbeat"), old, old)
    const result = await Flock.acquire(key, { ...options, dir }).catch((error: unknown) => error)
    expect(result).toBeInstanceOf(Flock.TimeoutError)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test.skipIf(process.platform === "win32" || process.getuid?.() === 0)("原持有者遇到短暂的目录改名拒绝，恢复后能释放给下一位写者", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "chipmate-lock-release-"))
  try {
    const owner = await Flock.acquire(key, { ...options, dir })
    await chmod(dir, 0o555)
    const resume = Bun.sleep(200).then(() => chmod(dir, 0o700))
    try {
      await owner.release()
    } finally {
      await resume
    }
    await Flock.withLock(key, async () => {}, { ...options, dir })
  } finally {
    await chmod(dir, 0o700)
    await rm(dir, { recursive: true, force: true })
  }
})

test("延长占用结束后原持有者继续释放，多次关闭只调度一份重试", async () => {
  let calls = 0
  let writable = false
  const recovered = Promise.withResolvers<void>()
  const release = ownedLockRelease(async () => {
    calls++
    if (!writable) throw Object.assign(new Error("目录正在使用"), { code: "EBUSY" })
    recovered.resolve()
  })
  const pending = release()
  expect(release()).toBe(pending)
  expect(await pending.catch((error: unknown) => error)).toMatchObject({ code: "EBUSY" })
  writable = true
  await recovered.promise
  await Bun.sleep(0)
  await release()
  expect(calls).toBe(5)
})

test.skipIf(process.platform === "win32" || process.getuid?.() === 0)("外部移锁后，旧持有者的延迟释放不能移动新持有者的目录", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "chipmate-lock-replaced-"))
  const lock = path.join(dir, Hash.fast(key) + ".lock")
  try {
    const original = await Flock.acquire(key, { ...options, dir })
    await chmod(dir, 0o555)
    expect(await original.release().catch((error: unknown) => error)).toMatchObject({ code: "EACCES" })
    await chmod(dir, 0o700)
    await rename(lock, lock + ".stuck")
    await using _current = await Flock.acquire(key, { ...options, dir })
    const meta = path.join(lock, "meta.json")
    const owner = await readFile(meta, "utf8")
    await Bun.sleep(1_200)
    expect(await readFile(meta, "utf8")).toBe(owner)
  } finally {
    await chmod(dir, 0o700)
    await rm(dir, { recursive: true, force: true })
  }
})
