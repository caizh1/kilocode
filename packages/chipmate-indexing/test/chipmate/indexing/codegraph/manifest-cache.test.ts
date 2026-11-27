import { expect, test } from "bun:test"
import { mkdtemp, rm, writeFile, rename } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { ManifestCache } from "../../../../src/indexing/codegraph/manifest-cache"

test("同一清单只解析一次，外部替换、损坏、删除使缓存失效", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "chipmate-manifest-cache-"))
  const file = path.join(root, "manifest.json")
  const cache = new ManifestCache<{ version: number }>()
  try {
    await writeFile(file, JSON.stringify({ version: 1 }))
    const first = cache.read(file)
    expect(cache.read(file)).toBe(first)
    await writeFile(file + ".tmp", JSON.stringify({ version: 2 }))
    await rename(file + ".tmp", file)
    expect(cache.read(file)).toEqual({ version: 2 })
    expect(cache.read(file)).not.toBe(first)
    await writeFile(file, "损坏清单")
    expect(cache.read(file)).toBeUndefined()
    await rm(file)
    expect(cache.read(file)).toBeUndefined()
  } finally { await rm(root, { recursive: true, force: true }) }
})
