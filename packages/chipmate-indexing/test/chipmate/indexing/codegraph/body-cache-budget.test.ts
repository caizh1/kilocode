import { test, expect } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { parseCodeGraphFile } from "../../../../src/indexing/codegraph/parser/cpp"
import { CodeGraphJsonStorage, CodePostingsJsonStorage } from "../../../../src/indexing/codegraph/storage"

const content = Array.from({ length: 2000 }, (_, index) => `int entry_${index}(int value) { return value + ${index}; }`).join("\n")

for (const kind of ["graph", "postings"] as const) {
  test(`${kind} 正文缓存超过 8 MiB 后淘汰旧项，磁盘重读保持完整内容`, async () => {
    const root = await mkdtemp(path.join(tmpdir(), "chipmate-body-cache-"))
    try {
      const options = { workspacePath: root, cacheDirectory: path.join(root, "cache") }
      const graph = new CodeGraphJsonStorage(options)
      const postings = new CodePostingsJsonStorage(options)
      const storage = kind === "graph" ? graph : postings
      const parsed = parseCodeGraphFile({ workspacePath: root, filePath: "file-0.c", content, fileHash: "fixed" })
      const read = (file: string) => kind === "graph" ? graph.getFileGraph(file) : postings.getFilePostings(file)
      await storage.beginFullScan()
      let first: Awaited<ReturnType<typeof read>>
      for (let index = 0; index < (kind === "graph" ? 24 : 3); index++) {
        const file = path.join(root, `file-${index}.c`)
        const value = { ...parsed, filePath: `file-${index}.c` }
        if (kind === "graph") await graph.upsertFileGraph(file, value.fileHash, value)
        else await postings.upsertFilePostings(file, value.fileHash, value, { content })
        if (index === 0) {
          first = await read(file)
          expect(first).toBeDefined()
          expect(await read(file)).toBe(first)
        }
      }
      const restored = await read(path.join(root, "file-0.c"))
      expect(restored).not.toBe(first!)
      expect(restored).toEqual(first!)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
}
