import { cmd } from "@/cli/cmd/cmd"
import { assertStoragePaths, verifyStorage } from "@/chipmate/storage/verify"
import {
  identity,
  participants,
  blockers,
  withStorageLock,
  beginCoordination,
  readCoordination,
  finishCoordination,
  live,
  registerParticipant,
} from "@opencode-ai/core/chipmate/storage-migration/coordination"
import { resolveStorageLocation } from "@opencode-ai/core/chipmate/storage-migration/location"
import {
  migrateStorage,
  readState,
  recordMigrationError,
} from "@opencode-ai/core/chipmate/storage-migration/transaction"
import { durable } from "@opencode-ai/core/chipmate/storage-migration/files"
import { readFile } from "node:fs/promises"
import path from "node:path"
import { createInterface } from "node:readline"
import { rebaseDatabasePaths, rebaseSnapshotReferences } from "@/chipmate/storage/paths"
import { auditStorage } from "@/chipmate/storage/audit"

async function claimLegacy(source: string) {
  const location = await resolveStorageLocation(source, { home: process.env.CHIPMATE_TEST_STORAGE_HOME })
  return withStorageLock(location, async () => {
    const request = await readCoordination(location)
    if (request && ["pending", "migrating"].includes(request.status) && (await live(request)))
      throw new Error("同一数据目录仍在协调迁移，暂不能恢复写入")
    const state = await readState(location)
    if (state && ["source-moved", "committed", "complete"].includes(state.phase)) {
      throw new Error("数据目录已经开始切换，无法继续使用旧位置")
    }
    const file = path.join(location.control, "participants", `${process.ppid}.json`)
    const participant = JSON.parse(await readFile(file, "utf8")) as { pid: number; mode: string }
    if (participant.pid !== process.ppid) throw new Error("迁移参与者身份不一致")
    await durable(file, { ...participant, mode: "legacy" })
  })
}

export const StorageLegacyCommand = cmd({
  command: "storage-claim-legacy <source>",
  describe: "协调恢复原有数据目录",
  builder: (args) => args.positional("source", { type: "string", demandOption: true }),
  handler: async (args) => claimLegacy(args.source),
})

export const StorageMigrateCommand = cmd({
  command: "storage-migrate <source>",
  describe: "安全迁移扩展的本地数据目录",
  builder: (args) => args.positional("source", { type: "string", demandOption: true }),
  handler: async (args) => {
    const location = await resolveStorageLocation(args.source, { home: process.env.CHIPMATE_TEST_STORAGE_HOME })
    const lines = createInterface({ input: process.stdin })
    const input = lines[Symbol.asyncIterator]()
    // 父宿主消失后停止全部操作，SQLite 锁与迁移进程一起退出。
    const closed = () => process.exit(2)
    process.stdin.once("end", closed)
    const output = (value: unknown) => process.stdout.write(`${JSON.stringify(value)}\n`)
    let previousPhase = ""
    let previousProgress = 0
    const progress = (phase: string, bytes: number, total: number) => {
      const now = performance.now()
      if (phase === previousPhase && now - previousProgress < 100 && bytes < total) return
      previousPhase = phase
      previousProgress = now
      output({ type: "progress", phase, bytes, total })
    }
    const safe = async () => {
      output({ type: "safety" })
      let timer: ReturnType<typeof setTimeout> | undefined
      const line = await Promise.race([
        input.next(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error("扩展宿主未及时确认停写，已取消本次优化")), 6000)
        }),
      ]).finally(() => clearTimeout(timer))
      if (line.done || JSON.parse(line.value).safe !== true) throw new Error("相关进程尚未停止写入")
      const blocked = await blockers(location, [process.pid])
      if (blocked.length) throw new Error(`数据写入者尚未停止：PID ${blocked.map((item) => item.pid).join(", ")}`)
    }
    let request: Awaited<ReturnType<typeof beginCoordination>> | undefined
    try {
      const owner = await identity(process.pid)
      if (!owner) throw new Error("无法确认迁移进程身份")
      for (;;) {
        const active = await readCoordination(location)
        if (
          active &&
          active.pid !== process.pid &&
          (active.status === "migrating" || (active.status === "pending" && active.deadline > Date.now())) &&
          (await live(active))
        ) {
          output({ type: "progress", phase: "waiting", bytes: 0, total: 0 })
          await new Promise((resolve) => setTimeout(resolve, 100))
          continue
        }
        if ((await readState(location))?.phase === "complete") {
          await withStorageLock(location, async () => {
            const result = await migrateStorage({ location, safe, validate: async () => "" })
            output({ type: "complete", directory: result.directory })
          })
          return
        }
        request = await beginCoordination(location, owner)
        if (request.pid === process.pid) break
        // 同目录并发启动加入现有迁移，不能另起事务或恢复旧目录写入。
        const existing = await readCoordination(location)
        if (existing && (await live(existing)) && ["pending", "migrating"].includes(existing.status)) {
          output({ type: "progress", phase: "waiting", bytes: 0, total: 0 })
          await new Promise((resolve) => setTimeout(resolve, 100))
        }
      }
      // 跨窗口停写确认发生在排他锁外。
      await safe()
      await withStorageLock(location, async () => {
        const current = await readCoordination(location)
        if (
          current?.id !== request!.id ||
          current.instance !== owner.instance ||
          current.status !== "pending" ||
          current.deadline <= Date.now()
        )
          throw new Error("数据协调请求已经变化")
        await durable(path.join(location.control, "retry.json"), { ...current, status: "migrating" })
        const result = await migrateStorage({
          location,
          preflight: async () => {
            if (process.platform !== "win32") return
            const state = await readState(location)
            if (!state) throw new Error("迁移事务尚未建立")
            for (const target of [
              location.directory,
              path.join(path.dirname(location.control), "staging", state.transaction),
              path.join(path.dirname(location.control), "backups", state.transaction),
            ])
              await assertStoragePaths(location.source, target)
          },
          safe,
          validate: async (root) =>
            (await verifyStorage(root, root === location.source ? location.source : location.directory)).digest,
          prepareCandidate: (root) => rebaseDatabasePaths(root, location.source, location.directory),
          finalizeCandidate: (root) => rebaseSnapshotReferences(root, location.source, location.directory),
          progress,
        })
        await finishCoordination(location, request!, "complete")
        output({ type: "complete", directory: result.directory })
      })
    } catch (error) {
      await withStorageLock(location, async () => {
        const state = await recordMigrationError(location, error)
        if (request?.pid === process.pid) await finishCoordination(location, request, "cancelled")
        if (state && ["source-moved", "committed", "complete"].includes(state.phase)) return
        const file = path.join(location.control, "participants", `${process.ppid}.json`)
        try {
          const participant = JSON.parse(await readFile(file, "utf8")) as { pid: number }
          if (participant.pid !== process.ppid) throw new Error("迁移参与者身份不一致")
          await durable(file, { ...participant, mode: "legacy" })
        } catch (failure) {
          if ((failure as NodeJS.ErrnoException).code !== "ENOENT") throw failure
        }
      })
      output({ type: "error", message: error instanceof Error ? error.message : "数据迁移失败，原始数据已保留" })
      process.exitCode = 1
    } finally {
      process.stdin.removeListener("end", closed)
      lines.close()
    }
  },
})

export const StorageCommand = cmd({
  command: "storage-verify <root>",
  describe: "只读校验本地数据迁移候选目录",
  builder: (args) => args.positional("root", { type: "string", demandOption: true }),
  handler: async (args) => {
    try {
      process.stdout.write(`${JSON.stringify(await verifyStorage(args.root))}\n`)
    } catch {
      process.stderr.write("本地数据库读取校验失败，原始数据已保留。\n")
      process.exitCode = 1
    }
  },
})

export const StorageAuditCommand = cmd({
  command: "storage-audit <source>",
  describe: "检查迁移收据、完整原始备份与当前数据读取",
  builder: (args) => args.positional("source", { type: "string", demandOption: true }),
  handler: async (args) => {
    try {
      process.stdout.write(`${JSON.stringify(await auditStorage(args.source))}\n`)
    } catch (error) {
      process.stderr.write(`${error instanceof Error ? error.message : "迁移验收失败"}\n`)
      process.exitCode = 1
    }
  },
})

export const StorageStatusCommand = cmd({
  command: "storage-status <source>",
  describe: "只读查看目录迁移状态和相关进程",
  builder: (args) =>
    args
      .positional("source", { type: "string", demandOption: true })
      .option("json", { type: "boolean", default: false }),
  handler: async (args) => {
    const location = await resolveStorageLocation(args.source, { home: process.env.CHIPMATE_TEST_STORAGE_HOME })
    const state = await readState(location)
    const request = await readCoordination(location)
    const members = await participants(location)
    let reason = state?.error?.message
    if (!reason && state?.phase !== "complete") {
      try {
        reason = JSON.parse(await readFile(path.join(location.control, "deferred-notice.json"), "utf8")).message
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error
      }
    }
    process.stdout.write(
      `${JSON.stringify({
        schema: 1,
        location,
        phase: state?.phase ?? "pending",
        reason: state?.phase === "complete" ? undefined : reason,
        request,
        participants: members.map(({ pid, role, mode, alive, generation }) => ({
          pid,
          role: role ?? "extension",
          mode,
          alive,
          generation,
        })),
        blockers: state?.phase === "complete" ? [] : await blockers(location),
      })}\n`,
    )
  },
})

export const StorageRegisterCommand = cmd({
  command: "storage-register <source>",
  describe: "在写入业务数据之前登记目录使用者",
  builder: (args) =>
    args
      .positional("source", { type: "string", demandOption: true })
      .option("pid", { type: "number", demandOption: true })
      .option("extension-version", { type: "string", demandOption: true }),
  handler: async (args) => {
    if (args.pid !== process.ppid) throw new Error("只能登记当前父宿主")
    const location = await resolveStorageLocation(args.source, { home: process.env.CHIPMATE_TEST_STORAGE_HOME })
    const owner = await identity(args.pid)
    if (!owner) throw new Error("父宿主已退出")
    const record = await registerParticipant(location, owner, "extension", "starting", args.extensionVersion)
    process.stdout.write(`${JSON.stringify(record)}\n`)
  },
})

export const StorageRequestCommand = cmd({
  command: "storage-request <source>",
  describe: "协调同一数据目录的相关窗口",
  builder: (args) => args.positional("source", { type: "string", demandOption: true }),
  handler: async (args) => {
    const location = await resolveStorageLocation(args.source, { home: process.env.CHIPMATE_TEST_STORAGE_HOME })
    const owner = await identity(process.ppid)
    if (!owner) throw new Error("无法确认请求宿主")
    process.stdout.write(`${JSON.stringify(await beginCoordination(location, owner, true))}\n`)
  },
})

export const StorageControlCommand = cmd({
  command: "storage-control <source>",
  describe: "提交当前窗口的停写和重载确认",
  builder: (args) =>
    args
      .positional("source", { type: "string", demandOption: true })
      .option("action", { choices: ["pause", "reload", "resume"] as const, demandOption: true })
      .option("request", { type: "string", demandOption: true })
      .option("backend", { type: "string" }),
  handler: async (args) => {
    const location = await resolveStorageLocation(args.source, { home: process.env.CHIPMATE_TEST_STORAGE_HOME })
    await withStorageLock(location, async () => {
      const request = await readCoordination(location)
      const state = await readState(location)
      if (state && ["source-moved", "committed", "complete"].includes(state.phase))
        throw new Error("目录已开始切换，请重载后恢复")
      if (request?.id !== args.request) throw new Error("协调请求已更新，旧确认失效")
      if (request.status === "migrating") throw new Error("迁移正在执行，不能恢复旧位置写入")
      const file = path.join(location.control, "participants", `${process.ppid}.json`)
      const record = JSON.parse(await readFile(file, "utf8"))
      if (!(await live(record))) throw new Error("窗口登记已经失效")
      if (args.action === "resume") {
        await finishCoordination(location, request, "cancelled")
        await durable(file, { ...record, mode: "legacy", request: undefined })
        return
      }
      if (request.status !== "pending" || Date.now() > request.deadline) throw new Error("协调请求已过期")
      if (args.action === "pause") {
        await durable(file, {
          ...record,
          mode: "paused",
          request: request.id,
          backend: args.backend,
          confirmed: Date.now(),
        })
        return
      }
      const members = (await participants(location)).filter((item) => item.alive)
      if (
        !members.every(
          (item) =>
            (item.role === "extension" || !item.role) &&
            (item.mode === "starting" || (item.mode === "paused" && item.request === request.id)),
        )
      )
        return
      await durable(path.join(location.control, "retry.json"), { ...request, reload: true })
    })
  },
})
