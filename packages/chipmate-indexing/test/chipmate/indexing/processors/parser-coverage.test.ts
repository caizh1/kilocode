import { expect, test } from "bun:test"
import path from "node:path"

test("真实 Tree-sitter 覆盖搜索回归", async () => {
  const child = Bun.spawn([process.execPath, "test", path.join(import.meta.dir, "parser-coverage.native-case.ts")], {
    stdout: "pipe",
    stderr: "pipe",
  })
  const [code, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ])
  expect(stdout + stderr).toContain("0 fail")
  expect(code).toBe(0)
})
