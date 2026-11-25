import { createHash, randomUUID } from "node:crypto"
import * as fs from "node:fs/promises"
import path from "node:path"
import { readSkillArchive, SKILL_LIMITS, validateSkillFiles, type SkillInputFile } from "@chipmate/skill-spec"
import { pathError } from "@chipmate/skill-spec/paths"
import { isSkillId } from "@opencode-ai/core/chipmate/skill-identity"
import { missing, recoverExternalSkillWrite, skillDirectorySnapshot } from "@opencode-ai/core/chipmate/skill-write"
import {
  windowsLegacyUpgradePhases,
  windowsSkillTakeoverPrefix,
  windowsSkillTransactions,
} from "@opencode-ai/core/chipmate/windows-skill-lock"
import { Flock } from "@opencode-ai/core/util/flock"
import type { WindowsRecoveryFiles } from "./windows-recovery-files"

const manifest = "SKILL.md"
const hash = (data: Buffer) => createHash("sha256").update(data).digest("hex")
const sha = /^[a-f0-9]{64}$/

function present(file: string) {
  return fs.lstat(file, { bigint: true }).catch((error: unknown) => {
    if (!missing(error)) throw error
  })
}

function samePath(first: unknown, second: string) {
  return typeof first === "string" && path.resolve(first) === second
}

function artifact(home: string, value: unknown, prefix: string): string {
  if (
    typeof value !== "string" ||
    path.dirname(value) !== home ||
    !path.basename(value).startsWith(prefix) ||
    !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(path.basename(value).slice(prefix.length))
  ) {
    throw new Error("旧版 Skill 事务的备份或暂存路径无效")
  }
  return value
}

function digest(files: SkillInputFile[]) {
  // 旧安装器的备份摘要按目录深度优先顺序计算。
  const sum = createHash("sha256")
  for (const file of files) sum.update(file.path.normalize("NFC")).update("\0").update(file.data).update("\0")
  return sum.digest("hex")
}

function exited(data: Buffer) {
  const owner = JSON.parse(data.toString("utf8"))
  if (
    !Number.isSafeInteger(owner?.pid) ||
    owner.pid < 1 ||
    owner.pid > 0x7fffffff ||
    typeof owner.createdAt !== "string" ||
    !Number.isFinite(Date.parse(owner.createdAt))
  ) {
    throw new Error("无法确认旧版 Skill 锁的归属")
  }
  try {
    process.kill(owner.pid, 0)
    return false
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error
    return true
  }
}

type Files = Omit<WindowsRecoveryFiles, "close">

export async function recoverWindowsLegacySkill(
  scope: "project" | "global",
  config: string,
  workspace: string,
  id: string,
  disk: Files,
) {
  if (!isSkillId(id)) throw new Error("无效的 Skill ID")
  const base = path.join(scope === "project" ? path.join(workspace, ".chipmate-v2") : config, "skills")
  const root = path.join(path.dirname(base), windowsSkillTransactions)
  const locks = path.join(root, ".locks")
  const oldLock = path.join(locks, id + ".lock")
  const home = path.join(root, id)
  const recordFile = path.join(home, "record.json")
  const target = path.join(base, id)
  const pins = new Map<string, ReturnType<Files["pin"]>>()
  const pin = (dir: string) => {
    if (dir === path.dirname(dir) || pins.has(dir)) return
    pin(path.dirname(dir))
    pins.set(dir, disk.pin(dir))
  }
  const unpin = (dir: string) => {
    pins.get(dir)?.close()
    pins.delete(dir)
  }

  async function identity() {
    const stat = await present(target)
    if (!stat?.isDirectory()) throw new Error("Skill 目标已被卸载或替换")
    return Buffer.from(`${stat.dev}:${stat.ino}:${stat.birthtimeNs}`)
  }

  function record() {
    const raw = disk.read(recordFile, 128 * 1024)
    const value = JSON.parse(raw.toString("utf8"))
    if (
      value?.version !== 1 ||
      value.id !== id ||
      value.scope !== scope ||
      !samePath(value.target, target) ||
      value.previousExists !== true ||
      value.guarded ||
      value.operationId !== undefined ||
      !windowsLegacyUpgradePhases.includes(value.phase) ||
      (value.phase !== "prepared" && !sha.test(value.backupSha256 ?? "")) ||
      !sha.test(value.snapshotSha256 ?? "")
    ) {
      throw new Error("无法核实旧版 Skill 升级记录")
    }
    return {
      raw,
      key: hash(raw),
      phase: value.phase as string,
      backup: artifact(home, value.backup, "backup-"),
      staging: artifact(home, value.staging, "staging-"),
      backupSha256: value.backupSha256 as string,
      snapshotSha256: value.snapshotSha256 as string,
      modes: value.fileModes as Partial<Record<string, number>> | undefined,
    }
  }

  async function snapshot(dir: string) {
    let remaining = SKILL_LIMITS.extractedBytes
    let entries = 0
    const files: SkillInputFile[] = []
    const visit = async (folder: string, prefix: string) => {
      pin(folder)
      for (const entry of (await fs.readdir(folder, { withFileTypes: true })).sort((a, b) =>
        a.name.localeCompare(b.name),
      )) {
        const name = prefix + entry.name
        if (++entries > 4 * SKILL_LIMITS.files || pathError(name, SKILL_LIMITS.pathBytes)) {
          throw new Error("Skill 恢复目录超出可校验范围")
        }
        const file = path.join(folder, entry.name)
        if (entry.isDirectory()) {
          await visit(file, name + "/")
          continue
        }
        const data = disk.read(file, Math.min(remaining, SKILL_LIMITS.fileBytes))
        remaining -= data.length
        files.push({ path: name, data })
      }
    }
    await visit(dir, "")
    return files
  }

  const durableFile = async (to: string, data: Buffer) => {
    const temp = path.join(home, "restore-" + randomUUID() + ".tmp")
    await fs.writeFile(temp, data, { flag: "wx", flush: true })
    try {
      disk.publish(temp, to)
    } finally {
      await fs.rm(temp, { force: true }).catch((error: unknown) => console.warn("无法清理 Skill 恢复临时文件", error))
    }
  }

  function verify(files: SkillInputFile[], modes?: Partial<Record<string, number>>, exact = false) {
    const checked = validateSkillFiles(
      id,
      files.map((file) => ({
        ...file,
        mode: modes?.[file.path] ?? (file.path.startsWith("scripts/") ? 0o755 : 0o644),
      })),
    )
    if (!checked.valid || checked.spec.id !== id || !files.some((file) => file.path === manifest)) {
      throw new Error("旧版 Skill 文件身份校验失败")
    }
    if (exact) {
      const canonical = new Map(readSkillArchive(checked.archive).map((file) => [file.path, Buffer.from(file.data)]))
      if (canonical.size !== files.length || files.some((file) => !canonical.get(file.path)?.equals(file.data))) {
        throw new Error("已提交的 Skill 文件与已验证版本不一致")
      }
    }
    return checked.snapshotSha256
  }

  async function restore(current: SkillInputFile[], previous: SkillInputFile[], staged: SkillInputFile[]) {
    const old = new Map(previous.map((file) => [file.path, Buffer.from(file.data)]))
    const next = new Map(staged.map((file) => [file.path, Buffer.from(file.data)]))
    for (const file of current) {
      const data = Buffer.from(file.data)
      if (!old.get(file.path)?.equals(data) && !next.get(file.path)?.equals(data)) {
        throw new Error("Skill 内容在中断后已变更，已保留现场")
      }
    }
    for (const file of current) {
      const data = Buffer.from(file.data)
      if (file.path !== manifest && old.get(file.path)?.equals(data)) {
        old.delete(file.path)
        continue
      }
      const handle = disk.lock(path.join(target, file.path))
      try {
        if (!handle.read(SKILL_LIMITS.fileBytes).equals(data)) throw new Error("Skill 文件正在修改，已保留现场")
        handle.remove()
      } finally {
        handle.close()
      }
    }
    for (const [name, data] of old) {
      if (name === manifest) continue
      const file = path.join(target, name)
      const dir = path.dirname(file)
      // 逐层固定目录，避免并发改名或链接替换导致写到其他位置。
      const folders: string[] = []
      for (let parent = dir; !pins.has(parent); parent = path.dirname(parent)) folders.unshift(parent)
      for (const folder of folders) {
        await fs.mkdir(folder).catch((error: NodeJS.ErrnoException) => {
          if (error.code !== "EEXIST") throw error
        })
        pin(folder)
      }
      await durableFile(file, data)
    }
    await durableFile(path.join(target, manifest), old.get(manifest)!)
  }

  let recovered = false
  let selected: ReturnType<typeof record> | undefined
  let expected: Buffer | undefined
  try {
    pin(base)
    pin(locks)
    await recoverExternalSkillWrite(
      base,
      id,
      "windows-copy",
      config,
      async (previous, finish) => {
        pin(home)
        pin(target)
        const legacy = record()
        if (
          !expected?.equals(await identity()) ||
          legacy.key !== selected?.key ||
          (previous && previous.state !== "done") ||
          (await present(path.join(path.dirname(base), ".chipmate-skill-copy", id, "record.json")))
        ) {
          throw new Error("存在另一份 Skill 写入记录，已保留现场")
        }
        const current = await snapshot(target)
        if (legacy.phase === "committed") {
          if (verify(current, legacy.modes, true) !== legacy.snapshotSha256)
            throw new Error("已提交的 Skill 摘要不匹配")
        } else if (legacy.phase === "prepared" || legacy.phase === "backup-ready") {
          // 旧安装器在这两个阶段还没有改动目标。只核实并收尾。
          verify(current)
          if (legacy.phase === "backup-ready" && digest(current) !== legacy.backupSha256) {
            throw new Error("Skill 内容在中断后已变更，已保留现场")
          }
        } else {
          const backup = await snapshot(legacy.backup)
          const staged = await snapshot(legacy.staging)
          verify(backup)
          if (digest(backup) !== legacy.backupSha256 || verify(staged, legacy.modes) !== legacy.snapshotSha256) {
            throw new Error("Skill 备份或暂存摘要不匹配")
          }
          if (digest(current) !== legacy.backupSha256) await restore(current, backup, staged)
          if (digest(await snapshot(target)) !== legacy.backupSha256) throw new Error("恢复后的 Skill 摘要不匹配")
        }
        const result = await skillDirectorySnapshot(target)
        if (!result) throw new Error("Skill 目标目录已移走")
        const handle = disk.lock(recordFile)
        try {
          if (!handle.read(128 * 1024).equals(legacy.raw)) throw new Error("旧版 Skill 升级记录已变化")
          await finish(legacy.phase === "committed" ? "committed" : "restored", result)
          handle.move(path.join(home, "cleanup-" + randomUUID() + ".json"))
        } finally {
          handle.close()
        }
        recovered = true
        const prefix = windowsSkillTakeoverPrefix + legacy.key
        for (const name of await fs.readdir(home)) {
          if (name === prefix || /^restore-[a-f0-9-]{36}\.tmp$/.test(name)) {
            await fs
              .rm(path.join(home, name), { force: true })
              .catch((error: unknown) => console.warn("无法清理已完成的 Skill 接管记录", error))
          }
        }
        for (const name of (await fs.readdir(locks)).filter((name) => name.startsWith(id + "." + prefix + ".lock-"))) {
          await fs
            .rm(path.join(locks, name), { force: true })
            .catch((error: unknown) => console.warn("无法清理已移存的旧版 Skill 锁", error))
        }
      },
      async () => {
        const lock = (await present(oldLock))?.isFile() ? disk.lock(oldLock) : undefined
        try {
          if (lock && !exited(lock.read(4096))) throw new Flock.TimeoutError("旧版 Skill 仍在更新")
          pin(home)
          selected = record()
          pin(target)
          expected = await identity()
          const receipt = path.join(home, windowsSkillTakeoverPrefix + selected.key)
          if (await present(receipt)) {
            if (!disk.read(receipt, 1024).equals(expected)) throw new Error("Skill 目录已被替换")
          } else {
            if (!lock) throw new Flock.TimeoutError("旧版 Skill 锁已变化")
            await durableFile(receipt, expected)
          }
          // 先放开旧安装器会清理的目录。若旧窗口抢先取得锁，它可独立完成操作。
          unpin(target)
          unpin(home)
          lock?.move(path.join(locks, id + "." + windowsSkillTakeoverPrefix + selected.key + ".lock-" + randomUUID()))
        } finally {
          lock?.close()
        }
      },
    )
    return recovered
  } finally {
    for (const value of [...pins.values()].reverse()) value.close()
  }
}
