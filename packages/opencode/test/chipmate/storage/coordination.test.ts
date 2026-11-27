import { expect, test } from "bun:test"
import { mkdtemp, mkdir, readdir, rm } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { resolveStorageLocation } from "@opencode-ai/core/chipmate/storage-migration/location"
import {
  beginCoordination,
  blockers,
  identity,
  participants,
  readCoordination,
  registerParticipant,
  withStorageLock,
  unregister,
} from "@opencode-ai/core/chipmate/storage-migration/coordination"
import { durable } from "@opencode-ai/core/chipmate/storage-migration/files"

async function fixture(
  run: (root: string, location: Awaited<ReturnType<typeof resolveStorageLocation>>) => Promise<void>,
) {
  const root = await mkdtemp(path.join(os.tmpdir(), "chipmate-coordination-"))
  const source = path.join(root, "source")
  await mkdir(source)
  try {
    await run(root, await resolveStorageLocation(source, { home: root, env: { XDG_DATA_HOME: root } }))
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}

test("同一数据目录的请求合并，独立目录互不阻塞", async () =>
  fixture(async (root, location) => {
    const owner = (await identity(process.pid))!
    const first = await beginCoordination(location, owner)
    const second = await beginCoordination(location, owner)
    expect(second.id).toBe(first.id)
    await expect(registerParticipant(location, owner, "backend", "legacy", "测试")).rejects.toThrow("协调停写")
    const other = await resolveStorageLocation(path.join(root, "other"), { home: root, env: { XDG_DATA_HOME: root } })
    await expect(registerParticipant(other, owner, "backend", "legacy", "测试")).resolves.toMatchObject({
      id: other.id,
    })
    expect(await blockers(location)).toEqual([])
  }))

test("过期的待协调请求可取消，实际迁移不因时间戳失效", async () =>
  fixture(async (_root, location) => {
    const owner = (await identity(process.pid))!
    const request = await beginCoordination(location, owner)
    await durable(path.join(location.control, "retry.json"), { ...request, deadline: 0 })
    await registerParticipant(location, owner, "backend", "legacy", "测试")
    expect((await readCoordination(location))?.status).toBe("cancelled")
    await durable(path.join(location.control, "retry.json"), { ...request, status: "migrating", deadline: 0 })
    await expect(registerParticipant(location, owner, "backend", "legacy", "测试")).rejects.toThrow("协调停写")
  }))

test("同目录真实写入者被识别，旧启动身份不能借用复用的 PID", async () =>
  fixture(async (_root, location) => {
    const owner = (await identity(process.pid))!
    const record = await registerParticipant(location, owner, "backend", "legacy", "测试")
    expect((await blockers(location))[0].pid).toBe(process.pid)
    await durable(path.join(location.control, "participants", `${process.pid}.json`), {
      ...record,
      instance: "已结束的进程实例",
    })
    expect((await participants(location))[0].alive).toBe(false)
    expect(await blockers(location)).toEqual([])
  }))

test("等待锁的写入者不能越过迁移门禁", async () =>
  fixture(async (_root, location) => {
    const owner = (await identity(process.pid))!
    await beginCoordination(location, owner)
    let release!: () => void
    let entered!: () => void
    const ready = new Promise<void>((resolve) => {
      entered = resolve
    })
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const held = withStorageLock(location, async () => {
      entered()
      await gate
    })
    await ready
    const admission = registerParticipant(location, owner, "indexer", "legacy", "测试")
    release()
    await held
    await expect(admission).rejects.toThrow("协调停写")
  }))

test("迟到清理不能删除同一进程的新登记", async () =>
  fixture(async (_root, location) => {
    const owner = (await identity(process.pid))!
    const first = await registerParticipant(location, owner, "extension", "starting", "测试")
    const second = await registerParticipant(location, owner, "extension", "starting", "测试")
    await unregister(location, first)
    expect((await participants(location))[0].registration).toBe(second.registration)
    await unregister(location, second)
    expect(await participants(location)).toEqual([])
  }))

test("其他主机的写入者不能当成本机过期进程忽略", async () =>
  fixture(async (_root, location) => {
    const owner = (await identity(process.pid))!
    const record = await registerParticipant(location, owner, "extension", "starting", "测试")
    await durable(path.join(location.control, "participants", `${process.pid}.json`), { ...record, host: "另一台主机" })
    await expect(participants(location)).rejects.toThrow("其他主机")
  }))

test(
  "宿主不回答时迁移命令取消，不无限持有目录锁",
  async () =>
    fixture(async (root, location) => {
      const child = Bun.spawn(
        [process.execPath, "run", "--conditions=node", "src/index.ts", "storage-migrate", location.source],
        {
          cwd: path.resolve(import.meta.dir, "../../.."),
          env: { ...process.env, CHIPMATE_TEST_STORAGE_HOME: root, XDG_DATA_HOME: root },
          stdin: "pipe",
          stdout: "pipe",
          stderr: "pipe",
        },
      )
      try {
        const output = await new Response(child.stdout).text()
        expect(await child.exited).toBe(1)
        expect(output).toContain("未及时确认停写")
        await withStorageLock(location, async () => expect(await readdir(location.source)).toEqual([]))
      } finally {
        child.kill()
        await child.exited
      }
    }),
  10000,
)

test(
  "真实 CLI 状态查询不会创建业务文件，后端导入前执行准入检查",
  async () =>
    fixture(async (root, location) => {
      const env = {
        ...process.env,
        CHIPMATE_TEST_STORAGE_HOME: root,
        XDG_DATA_HOME: root,
        CHIPMATE_PRODUCT_PROFILE: "chipmate-v2",
        CHIPMATE_STORAGE_ROOT: path.join(location.source, "v2"),
        CHIPMATE_VSCODE_GLOBAL_STORAGE: path.join(location.source, "v2"),
        CHIPMATE_STORAGE_SOURCE: path.join(location.source, "v2"),
        CHIPMATE_STORAGE_GENERATION: "1",
      }
      const before = await readdir(root)
      const status = Bun.spawn(
        [process.execPath, "run", "--conditions=node", "src/index.ts", "storage-status", location.source, "--json"],
        {
          cwd: path.resolve(import.meta.dir, "../../.."),
          env,
          stdout: "pipe",
          stderr: "pipe",
        },
      )
      const output = await new Response(status.stdout).text()
      expect(await status.exited).toBe(0)
      expect(JSON.parse(output).phase).toBe("pending")
      expect(await readdir(root)).toEqual(before)
      const request = await beginCoordination(location, (await identity(process.pid))!)
      const server = Bun.spawn([process.execPath, "run", "--conditions=node", "src/index.ts", "serve", "--port", "0"], {
        cwd: path.resolve(import.meta.dir, "../../.."),
        env,
        stdout: "pipe",
        stderr: "pipe",
      })
      const error = new Response(server.stderr).text()
      try {
        const timeout = setTimeout(() => server.kill("SIGKILL"), 10000)
        const code = await server.exited
        clearTimeout(timeout)
        expect(code).not.toBe(0)
        expect(await error).toContain("协调停写")
      } finally {
        server.kill("SIGKILL")
        await server.exited
      }
      expect(await readdir(location.source)).toEqual([])
      expect((await readCoordination(location))?.id).toBe(request.id)
    }),
  20000,
)
