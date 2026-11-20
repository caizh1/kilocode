import { expect, test } from "bun:test"
import { mkdtemp, writeFile, rm, mkdir, rename } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { NativeWatcher } from "../../../../src/indexing/processors/native-watcher"

const native = process.platform === "darwin" || process.platform === "win32" ? test : test.skip
native("一万已有文件只注册递归目录监听，增删改和目录移动触发有效校验，关闭后不再派发", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "chipmate-native-watcher-"))
  let watcher: NativeWatcher | undefined
  const events: Array<{ file: string; type: string }> = []
  const errors: Error[] = []
  let reconciles = 0
  const wait = async (check: () => boolean, retry?: () => Promise<void>) => {
    const deadline = Date.now() + 10000
    while (!check() && Date.now() < deadline) { await Bun.sleep(100); await retry?.() }
    expect(check()).toBe(true)
  }
  try {
    for (let offset = 0; offset < 10000; offset += 100)
      await Promise.all(Array.from({ length: 100 }, (_, i) => writeFile(path.join(root, `file-${offset + i}.c`), "int main() { return 0; }")))
    const start = performance.now()
    watcher = new NativeWatcher(root, { ignored: () => false, event: (file, type) => events.push({ file, type }), reconcile: () => reconciles++, error: error => errors.push(error) })
    expect(performance.now() - start).toBeLessThan(3000)
    const file = path.join(root, "new.c")
    await writeFile(file, "int added() { return 1; }")
    await wait(() => events.some(event => event.file === file && event.type !== "delete"), () => writeFile(file, "int added() { return 1; }"))
    expect(performance.now() - start).toBeLessThan(3000)
    events.length = 0
    await writeFile(file, "int added() { return 2; }")
    await wait(() => events.some(event => event.file === file))
    await rm(file)
    await wait(() => events.some(event => event.file === file && event.type === "delete"))
    reconciles = 0
    await mkdir(path.join(root, "source"))
    await rename(path.join(root, "source"), path.join(root, "renamed"))
    await wait(() => reconciles > 0)
    await watcher.close()
    events.length = 0
    await writeFile(file, "int late() { return 0; }")
    await Bun.sleep(100)
    expect(events).toHaveLength(0)
    expect(errors).toHaveLength(0)
  } finally {
    await watcher?.close()
    await rm(root, { recursive: true, force: true })
  }
}, 30000)
