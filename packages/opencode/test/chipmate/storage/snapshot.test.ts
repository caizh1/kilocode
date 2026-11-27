import { expect, test } from "bun:test"
import { mkdtemp, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises"
import path from "node:path"
import os from "node:os"
import { migrateStorage, readState } from "@opencode-ai/core/chipmate/storage-migration/transaction"
import { storageLocation } from "@opencode-ai/core/chipmate/storage-migration/location"
import { copyTree } from "@opencode-ai/core/chipmate/storage-migration/files"
import { verifyStorage } from "../../../src/chipmate/storage/verify"
import { rebaseDatabasePaths, rebaseSnapshotReferences } from "../../../src/chipmate/storage/paths"
import { auditStorage } from "../../../src/chipmate/storage/audit"

async function git(args: string[], input?: string) {
  const child = Bun.spawn(["git", ...args], { stdin: input ? new Blob([input]) : "ignore", stdout: "pipe", stderr: "pipe", windowsHide: true })
  const output = new Response(child.stdout).text()
  const error = new Response(child.stderr).text()
  if (await child.exited) throw new Error(await error)
  await error
  return (await output).trim()
}

test("中断的快照物化引用迁移后可恢复，并可从完整原始备份恢复到隔离目录", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "chipmate-snapshot-migration-"))
  const source = path.join(root, "source")
  const location = storageLocation(source, { home: root, env: {}, host: "快照验收" })
  const objects = path.join(source, "v2", "objects-source")
  const relative = path.join("v2", "data", "snapshot", "project", "workspace")
  const snapshot = path.join(source, relative)
  try {
    await mkdir(objects, { recursive: true })
    await mkdir(snapshot, { recursive: true })
    await git(["init", "--bare", objects])
    await git(["init", "--bare", snapshot])
    const hash = await git(["--git-dir", objects, "hash-object", "-w", "--stdin"], "必须保留的快照内容")
    const reference = path.join("objects", "info", "alternates")
    await writeFile(path.join(snapshot, reference), `${path.join(objects, "objects")}\n`)
    await git(["--git-dir", snapshot, "update-ref", "refs/chipmate/snapshots/original", hash])
    await rename(path.join(snapshot, reference), path.join(snapshot, `${reference}.materializing`))
    await migrateStorage({
      location, safe: async () => {},
      validate: async (directory) => (await verifyStorage(directory, directory === source ? source : location.directory)).digest,
      prepareCandidate: (directory) => rebaseDatabasePaths(directory, source, location.directory),
      finalizeCandidate: (directory) => rebaseSnapshotReferences(directory, source, location.directory),
    })
    const moved = path.join(location.directory, relative)
    const pending = await readFile(path.join(moved, `${reference}.materializing`), "utf8")
    expect(pending).toBe(`${path.join(location.directory, "v2", "objects-source", "objects")}\n`)
    await rename(path.join(moved, `${reference}.materializing`), path.join(moved, reference))
    expect(await git(["--git-dir", moved, "cat-file", "blob", hash])).toBe("必须保留的快照内容")
    await writeFile(path.join(location.directory, "new-data.txt"), "升级后的新增内容")
    expect((await auditStorage(source)).current.databases).toBe(0)
    const state = (await readState(location))!
    const backup = path.join(path.dirname(location.control), "backups", state.transaction)
    const restored = path.join(root, "restored")
    await copyTree(backup, restored)
    await rebaseSnapshotReferences(restored, source, restored)
    await verifyStorage(restored, restored)
    const restoredSnapshot = path.join(restored, relative)
    await rename(path.join(restoredSnapshot, `${reference}.materializing`), path.join(restoredSnapshot, reference))
    expect(await git(["--git-dir", restoredSnapshot, "cat-file", "blob", hash])).toBe("必须保留的快照内容")
    expect(await readFile(path.join(location.directory, "new-data.txt"), "utf8")).toBe("升级后的新增内容")
    await writeFile(path.join(backup, relative, "HEAD"), "损坏的备份")
    await expect(auditStorage(source)).rejects.toThrow("发生变化")
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}, 30000)
