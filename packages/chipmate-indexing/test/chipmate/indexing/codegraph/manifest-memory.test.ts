import { expect, test } from "bun:test"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { CodeGraphJsonStorage, CodePostingsJsonStorage } from "../../../../src/indexing/codegraph/storage"

for (const Storage of [CodeGraphJsonStorage, CodePostingsJsonStorage]) {
  test(`${Storage.name}：大项目目录分批写出，保留既有 JSON 格式与完整记录`, async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "chipmate-manifest-memory-"))
    const storage = new Storage({ workspacePath: root, cacheDirectory: path.join(root, "cache") })
    const writer = storage as unknown as { manifestPath: string; atomicJson: (file: string, value: unknown) => Promise<void> }
    const value = { records: Object.fromEntries(Array.from({ length: 2200 }, (_, index) => [`file-${index}`, { status: "skipped", reason: "a".repeat(32768) }])), shards: [], diagnostics: ["完整记录校验"] }
    try {
      await writer.atomicJson(writer.manifestPath, value)
      const loaded = JSON.parse(await readFile(writer.manifestPath, "utf8"))
      expect(Object.keys(loaded.records)).toHaveLength(2200)
      expect(loaded.records["file-2199"]).toEqual(value.records["file-2199"])
      expect(loaded.diagnostics).toEqual(value.diagnostics)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
}
