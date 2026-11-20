import { expect, test } from "bun:test"
import { mkdtemp, mkdir, realpath, rm } from "node:fs/promises"
import { createInterface } from "node:readline"
import { Readable } from "node:stream"
import os from "node:os"
import { existsSync } from "node:fs"
import path from "node:path"
import { migrateStorage, readState } from "@opencode-ai/core/chipmate/storage-migration/transaction"
import { storageLocation } from "@opencode-ai/core/chipmate/storage-migration/location"
import { copyTree } from "@opencode-ai/core/chipmate/storage-migration/files"
import { verifyStorage } from "../../../src/chipmate/storage/verify"
import { rebaseDatabasePaths, rebaseSnapshotReferences } from "../../../src/chipmate/storage/paths"

async function server(root: string, source = root, empty = false) {
  const environment = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => key !== "CHIPMATE_DB" && !key.startsWith("CHIPMATE_TEST_")),
  )
  const child = Bun.spawn(
    [process.execPath, "run", "--conditions=node", "src/index.ts", "serve", "--hostname", "127.0.0.1", "--port", "0"],
    {
      cwd: path.resolve(import.meta.dir, "../../.."),
      env: {
        ...environment,
        CHIPMATE_PRODUCT_PROFILE: "chipmate-v2",
        CHIPMATE_STORAGE_ROOT: root,
        CHIPMATE_VSCODE_GLOBAL_STORAGE: root,
        CHIPMATE_STORAGE_SOURCE: source,
        CHIPMATE_STORAGE_GENERATION: "1",
        CHIPMATE_DISABLE_CHANNEL_DB: "true",
        CHIPMATE_PURE: "1",
        CHIPMATE_SERVER_PASSWORD: "migration-fixture",
        ...(empty ? { CHIPMATE_VSCODE_EMPTY_WORKSPACE_DIR: root } : {}),
      },
      stdout: "pipe",
      stderr: "pipe",
    },
  )
  const errors = new Response(child.stderr).text()
  const output = Readable.fromWeb(child.stdout as never)
  const lines = createInterface({ input: output })
  const ready = (async () => {
    for await (const line of lines) {
      const match = /server listening on (http:\/\/[^\s]+)/.exec(line)
      if (match) return match[1]!
    }
    throw new Error(`后端启动失败：${await errors}`)
  })()
  const timeout = setTimeout(() => child.kill(), 20000)
  try {
    const url = await ready
    output.resume()
    return {
      request: async (workspace: string, resource: string, method = "GET", body?: unknown) => {
        const response = await fetch(url + resource, {
          method,
          headers: {
            authorization: `Basic ${Buffer.from("chipmate:migration-fixture").toString("base64")}`,
            "content-type": "application/json",
            "x-chipmate-directory": workspace,
          },
          body: body === undefined ? undefined : JSON.stringify(body),
          signal: AbortSignal.timeout(45000),
        }).catch(async (error) => {
          if (child.exitCode !== null) throw new Error(`后端进程退出：${await errors}`, { cause: error })
          throw error
        })
        if (!response.ok) throw new Error(`后端请求失败 ${response.status} ${await response.text()}`)
        return response.json()
      },
      stop: async () => {
        child.kill("SIGTERM")
        await child.exited
        await errors
      },
    }
  } finally {
    clearTimeout(timeout)
  }
}

test("通过真实后端创建会话，迁移后仍可读取并继续修改", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "chipmate-server-migration-"))
  const source = path.join(root, "source")
  const workspace = path.join(root, "workspace")
  const location = storageLocation(source, { home: root, env: {}, host: "验收" })
  await mkdir(workspace, { recursive: true })
  const before = await server(path.join(source, "v2"))
  try {
    const session = (await before.request(workspace, "/session", "POST", {})) as { id: string }
    await before.request(workspace, `/session/${session.id}`, "PATCH", { title: "迁移前的真实会话" })
    await before.stop()
    expect(existsSync(path.join(source, "v2", "data", "chipmate.db"))).toBe(true)
    await migrateStorage({
      location,
      safe: async () => {},
      validate: async (directory) =>
        (await verifyStorage(directory, directory === source ? source : location.directory)).digest,
      prepareCandidate: (directory) => rebaseDatabasePaths(directory, source, location.directory),
      finalizeCandidate: (directory) => rebaseSnapshotReferences(directory, source, location.directory),
    })
    await expect(server(path.join(source, "v2"))).rejects.toThrow("后端数据目录或迁移代次已失效")
    expect(existsSync(path.join(source, "v2"))).toBeFalse()
    const after = await server(path.join(location.directory, "v2"), path.join(source, "v2"))
    try {
      const restored = (await after.request(workspace, `/session/${session.id}`)) as { title: string }
      expect(restored.title).toBe("迁移前的真实会话")
      await after.request(workspace, `/session/${session.id}`, "PATCH", { title: "迁移后继续使用" })
      const updated = (await after.request(workspace, `/session/${session.id}`)) as { title: string }
      expect(updated.title).toBe("迁移后继续使用")
    } finally {
      await after.stop()
    }
    const state = (await readState(location))!
    const backup = path.join(path.dirname(location.control), "backups", state.transaction)
    const restored = path.join(root, "restored")
    await copyTree(backup, restored)
    await rebaseDatabasePaths(restored, source, restored)
    const recovered = await server(path.join(restored, "v2"))
    try {
      const original = (await recovered.request(workspace, `/session/${session.id}`)) as { title: string }
      expect(original.title).toBe("迁移前的真实会话")
    } finally {
      await recovered.stop()
    }
  } finally {
    await before.stop()
    await rm(root, { recursive: true, force: true })
  }
}, 60000)

test("空数据首次迁移后创建的主库丢失时，后续启动拒绝生成空库", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "chipmate-empty-migration-"))
  const source = path.join(root, "source")
  const workspace = path.join(root, "workspace")
  const location = storageLocation(source, { home: root, env: {}, host: "空数据验收" })
  await mkdir(source, { recursive: true })
  await mkdir(workspace, { recursive: true })
  try {
    await migrateStorage({
      location,
      safe: async () => {},
      validate: async (directory) => (await verifyStorage(directory)).digest,
    })
    const current = await server(path.join(location.directory, "v2"), path.join(source, "v2"))
    await current.request(workspace, "/session", "POST", {})
    await current.stop()
    const database = path.join(location.directory, "v2", "data", "chipmate.db")
    for (const suffix of ["", "-wal", "-shm"]) await rm(database + suffix, { force: true })
    await expect(server(path.join(location.directory, "v2"), path.join(source, "v2"))).rejects.toThrow(
      "已停止创建空数据库",
    )
    expect(existsSync(database)).toBeFalse()
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}, 60000)

test("空工作区迁移后沿用历史会话和项目身份", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "chipmate-empty-workspace-"))
  const source = path.join(root, "source")
  const location = storageLocation(source, { home: root, env: {}, host: "空工作区验收" })
  const original = path.join(source, "v2")
  const current = path.join(location.directory, "v2")
  try {
    const before = await server(original, original, true)
    const session = (await before.request(original, "/session", "POST", {})) as { id: string; projectID: string }
    await before.stop()
    await migrateStorage({
      location,
      safe: async () => {},
      validate: async (directory) =>
        (await verifyStorage(directory, directory === source ? source : location.directory)).digest,
      prepareCandidate: (directory) => rebaseDatabasePaths(directory, source, location.directory),
      finalizeCandidate: (directory) => rebaseSnapshotReferences(directory, source, location.directory),
    })
    const after = await server(current, original, true)
    try {
      const restored = (await after.request(current, `/session/${session.id}`)) as {
        id: string
        projectID: string
        directory: string
      }
      expect(restored.id).toBe(session.id)
      expect(restored.projectID).toBe(session.projectID)
      expect(restored.directory).toBe(current)
      expect(await realpath(restored.directory)).toBe(await realpath(current))
      const created = (await after.request(current, "/session", "POST", {})) as { projectID: string }
      expect(created.projectID).toBe(session.projectID)
    } finally {
      await after.stop()
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}, 60000)
