import { expect, spyOn, test } from "bun:test"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { MemoryDebug } from "../../src/chipmate/memory-debug"

test("普通内存诊断跨过四档 RSS 仍只写采样", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "chipmate-memory-sample-"))
  const enabled = process.env.CHIPMATE_MEMORY_DEBUG
  const previous = process.env.CHIPMATE_MEMORY_DEBUG_DIR
  const usage = process.memoryUsage()
  using memory = spyOn(process, "memoryUsage")
  try {
    process.env.CHIPMATE_MEMORY_DEBUG = "1"
    process.env.CHIPMATE_MEMORY_DEBUG_DIR = dir
    for (const gib of [2, 4, 8, 16]) {
      memory.mockReturnValue({ ...usage, rss: gib * 1024 ** 3 })
      await MemoryDebug.sample()
    }
    const files = await fs.readdir(dir)
    expect(files).toHaveLength(1)
    expect(files[0]).toEndWith(".jsonl")
    const lines = (await fs.readFile(path.join(dir, files[0]), "utf8")).trim().split("\n")
    expect(lines.map((line) => JSON.parse(line).data.rss)).toEqual([2, 4, 8, 16].map((gib) => gib * 1024 ** 3))
  } finally {
    if (enabled === undefined) delete process.env.CHIPMATE_MEMORY_DEBUG
    else process.env.CHIPMATE_MEMORY_DEBUG = enabled
    if (previous === undefined) delete process.env.CHIPMATE_MEMORY_DEBUG_DIR
    else process.env.CHIPMATE_MEMORY_DEBUG_DIR = previous
    await fs.rm(dir, { recursive: true, force: true })
  }
})
