import { expect, spyOn, test } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { CodeGraphJsonStorage, CodePostingsJsonStorage } from "../../../../src/indexing/codegraph/storage"
import { parseCodeGraphFile } from "../../../../src/indexing/codegraph/parser"

test("全量扫描的目录汇总只在检查点生成，避免逐文件重建整个目录", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "chipmate-graph-memory-"))
  const storage = new CodeGraphJsonStorage({ workspacePath: root, cacheDirectory: path.join(root, "cache") })
  // 观察真实持久化实现中的全表工作量，旧实现每个文件都会重新排序与分配。
  const method = storage as unknown as { graphShards: (...args: unknown[]) => unknown }
  const spy = spyOn(method, "graphShards")
  try {
    await storage.beginFullScan()
    for (let index = 0; index < 130; index++) {
      const filePath = `file-${index}.c`
      const graph = parseCodeGraphFile({ workspacePath: root, filePath, content: `int f${index}() { return ${index}; }`, fileHash: String(index) })
      await storage.upsertFileGraph(filePath, graph.fileHash, graph)
    }
    await storage.markFullScanComplete()
    expect(storage.status().validFileCount).toBe(130)
    expect(spy.mock.calls.length).toBeLessThanOrEqual(5)
    const reloaded = new CodeGraphJsonStorage({ workspacePath: root, cacheDirectory: path.join(root, "cache") })
    expect((await reloaded.listFiles()).length).toBe(130)
    expect((await reloaded.getFileGraph("file-129.c"))?.fileHash).toBe("129")
  } finally {
    spy.mockRestore()
    await rm(root, { recursive: true, force: true })
  }
})

test("更新单个文件的缓存不遍历整个项目缓存", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "chipmate-cache-memory-"))
  const storage = new CodeGraphJsonStorage({ workspacePath: root, cacheDirectory: path.join(root, "cache") })
  const method = storage as unknown as { cache: Map<string, unknown> }
  const iterations = spyOn(method.cache, Symbol.iterator)
  try {
    await storage.beginFullScan()
    for (let index = 0; index < 130; index++) {
      const filePath = `file-${index}.c`
      const graph = parseCodeGraphFile({ workspacePath: root, filePath, content: `int f${index}() { return ${index}; }`, fileHash: String(index) })
      await storage.upsertFileGraph(filePath, graph.fileHash, graph)
    }
    await storage.markFullScanComplete()
    expect(iterations.mock.calls).toHaveLength(0)
    const graph = parseCodeGraphFile({ workspacePath: root, filePath: "file-0.c", content: "int changed() { return 2; }", fileHash: "changed" })
    await storage.upsertFileGraph("file-0.c", graph.fileHash, graph)
    expect((await storage.getFileGraph("file-0.c"))?.fileHash).toBe("changed")
  } finally {
    iterations.mockRestore()
    await rm(root, { recursive: true, force: true })
  }
})

test("未变化全量校验复用已提交派生索引，文件变化仍重建", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "chipmate-graph-reuse-"))
  const storage = new CodeGraphJsonStorage({ workspacePath: root, cacheDirectory: path.join(root, "cache") })
  const graph = parseCodeGraphFile({ workspacePath: root, filePath: "main.c", content: "int f() { return 1; }", fileHash: "first" })
  const method = storage as unknown as { commit: (...args: unknown[]) => Promise<void> }
  const spy = spyOn(method, "commit")
  try {
    await storage.beginFullScan()
    await storage.upsertFileGraph("main.c", graph.fileHash, graph)
    await storage.markFullScanComplete()
    spy.mockClear()
    await storage.beginFullScan()
    await storage.upsertFileGraph("main.c", graph.fileHash, graph)
    await storage.markFullScanComplete()
    expect(spy.mock.calls).toHaveLength(0)
    await storage.beginFullScan()
    await storage.upsertFileGraph("main.c", "changed", { ...graph, fileHash: "changed" })
    await storage.markFullScanComplete()
    expect(spy.mock.calls).toHaveLength(1)
    const reloaded = new CodeGraphJsonStorage({ workspacePath: root, cacheDirectory: path.join(root, "cache") })
    expect((await reloaded.getFileGraph("main.c"))?.fileHash).toBe("changed")
  } finally {
    spy.mockRestore()
    await rm(root, { recursive: true, force: true })
  }
})

for (const Storage of [CodeGraphJsonStorage, CodePostingsJsonStorage]) {
  test(`${Storage.name}：重复和迟到的删除通知不重写整库`, async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "chipmate-delete-memory-"))
    const storage = new Storage({ workspacePath: root, cacheDirectory: path.join(root, "cache") })
    const graph = parseCodeGraphFile({ workspacePath: root, filePath: "main.c", content: "int f() { return 1; }", fileHash: "first" })
    const method = storage as unknown as { commitActive: (...args: unknown[]) => Promise<void> }
    const spy = spyOn(method, "commitActive")
    const remove = (file: string) => storage instanceof CodeGraphJsonStorage ? storage.removeFileGraph(file) : storage.removeFilePostings(file)
    try {
      await storage.beginFullScan()
      if (storage instanceof CodeGraphJsonStorage) await storage.upsertFileGraph("main.c", "first", graph)
      else await storage.upsertFilePostings("main.c", "first", graph)
      await storage.markFullScanComplete()
      await remove("main.c")
      expect(await storage.listFiles()).toHaveLength(0)
      spy.mockClear()
      await remove("main.c")
      await remove("missing.c")
      expect(spy.mock.calls).toHaveLength(0)
      const reloaded = new Storage({ workspacePath: root, cacheDirectory: path.join(root, "cache") })
      expect(await reloaded.listFiles()).toHaveLength(0)
    } finally {
      spy.mockRestore()
      await rm(root, { recursive: true, force: true })
    }
  })
}
