import { expect, test } from "bun:test"
import { Database } from "bun:sqlite"
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises"
import { createInterface } from "node:readline"
import { Readable } from "node:stream"
import path from "node:path"
import os from "node:os"
import { resolveStorageLocation } from "@opencode-ai/core/chipmate/storage-migration/location"

async function run(source: string, runtime: string, kill?: string) {
  const child = Bun.spawn([process.execPath, "run", "--conditions=node", "src/index.ts", "storage-migrate", source], {
    cwd: path.resolve(import.meta.dir, "../../.."),
    env: {
      ...process.env,
      CHIPMATE_PRODUCT_PROFILE: "chipmate-v2",
      CHIPMATE_STORAGE_ROOT: runtime,
      CHIPMATE_VSCODE_GLOBAL_STORAGE: runtime,
      CHIPMATE_TEST_STORAGE_HOME: path.dirname(runtime),
      XDG_DATA_HOME: path.join(path.dirname(runtime), "data"),
    },
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  })
  const stderr = new Response(child.stderr).text()
  let complete = false
  let interrupted = false
  for await (const line of createInterface({ input: Readable.fromWeb(child.stdout as never) })) {
    if (!line.startsWith("{")) continue
    const event = JSON.parse(line)
    if (event.type === "safety") child.stdin.write('{"safe":true}\n')
    if (event.type === "complete") complete = true
    if (!interrupted && event.type === "progress" && event.phase === kill) {
      child.kill("SIGKILL")
      interrupted = true
    }
  }
  const code = await child.exited
  const error = await stderr
  return { code, complete, interrupted, error }
}

for (const phase of ["source-moved", "committed"]) {
  test(`真实 CLI 在 ${phase} 阶段被杀后能够恢复数据`, async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "chipmate-cli-crash-"))
    const source = path.join(root, "source")
    const runtime = path.join(root, "runtime")
    await mkdir(source)
    const location = await resolveStorageLocation(source, { home: root, env: { XDG_DATA_HOME: path.join(root, "data") } })
    const db = new Database(path.join(source, "chipmate.db"))
    db.exec("CREATE TABLE session(id TEXT PRIMARY KEY,directory TEXT,body TEXT)")
    db.query("INSERT INTO session VALUES(?,?,?)").run("original", source, "历史内容")
    db.close()
    for (let i = 0; i < 100; i++) await writeFile(path.join(source, `${i}.bin`), String(i))
    try {
      const first = await run(source, runtime, phase)
      expect(first.interrupted).toBe(true)
      expect(first.code).not.toBe(0)
      const second = await run(source, runtime)
      if (second.code !== 0) throw new Error(second.error)
      expect(second.complete).toBe(true)
      const restored = new Database(path.join(location.directory, "chipmate.db"), { readonly: true })
      try {
        expect(restored.query("SELECT * FROM session").get()).toEqual({
          id: "original",
          directory: location.directory,
          body: "历史内容",
        })
      } finally {
        restored.close()
      }
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  }, 30000)
}
