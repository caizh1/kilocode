import { describe, expect, test } from "bun:test"
import { mkdtemp, mkdir, readFile, readlink, realpath, rm, writeFile, symlink, chmod, lstat } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { build } from "esbuild"
import {
  storageLocation,
  relocatedPath,
  resolveStorageLocation,
  sameStoragePath,
  storageLocator,
} from "@opencode-ai/core/chipmate/storage-migration/location"
import { migrateStorage, readState } from "@opencode-ai/core/chipmate/storage-migration/transaction"
import { copyTree, hash, verifyTree } from "@opencode-ai/core/chipmate/storage-migration/files"
import { extensionHostPids } from "../../src/chipmate/storage-migration/processes"
import { assertStorageRuntime } from "@opencode-ai/core/chipmate/storage-migration/runtime"

async function fixture(run: (root: string, source: string) => Promise<void>) {
  const root = await mkdtemp(path.join(os.tmpdir(), "chipmate-storage-test-"))
  const source = path.join(root, "Code", "User", "globalStorage", "chipmate.chipmate")
  await mkdir(path.join(source, "v2", "data"), { recursive: true })
  await writeFile(path.join(source, "v2", "data", "unknown.bin"), Buffer.from([0, 255, 1, 7]))
  await writeFile(path.join(source, "旧的记录.json"), '{"消息":"必须完整保留"}')
  try {
    await run(root, source)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}

function options(root: string, source: string) {
  return {
    location: storageLocation(source, { home: root, env: {}, host: "测试主机" }),
    safe: async () => {},
    validate: async (folder: string) => hash(path.join(folder, "v2", "data", "unknown.bin")),
  }
}

describe("独立数据目录迁移", () => {
  test("完整迁移路径较长的内置 Skill 缓存文件", async () =>
    fixture(async (root, source) => {
      const relative = path.join("v2", "cache", "builtin-skills", "version".repeat(10), "reference".repeat(13), "note.md")
      const original = path.join(source, relative)
      await mkdir(path.dirname(original), { recursive: true })
      await writeFile(original, "内置 Skill 引用内容")
      const input = options(root, source)
      expect(path.join(input.location.directory, relative).length).toBeGreaterThan(240)
      const result = await migrateStorage(input)
      expect(await readFile(path.join(result.directory, relative), "utf8")).toBe("内置 Skill 引用内容")
    }))

  test("旧版 VS Code 扩展宿主可以原子写入延后迁移提示", async () =>
    fixture(async (root) => {
      const output = path.join(root, "extension.cjs")
      await build({
        stdin: {
          contents: 'export { durable } from "@opencode-ai/core/chipmate/storage-migration/files"',
          resolveDir: path.resolve(import.meta.dir, "../.."),
        },
        outfile: output,
        bundle: true,
        platform: "node",
        format: "cjs",
      })
      const notice = path.join(root, "control", "deferred-notice.json")
      const result = Bun.spawnSync([
        "node",
        "-e",
        `const { readFileSync } = require("node:fs")
        const { compileFunction } = require("node:vm")
        const record = { exports: {} }
        compileFunction(readFileSync(process.argv[1], "utf8"), ["module", "exports", "require"])(record, record.exports, require)
        record.exports.durable(process.argv[2], { message: "当前继续使用原有数据" }).catch((error) => {
          console.error(error)
          process.exitCode = 1
        })`,
        output,
        notice,
      ])
      expect(result.stderr.toString()).toBe("")
      expect(result.exitCode).toBe(0)
      expect(JSON.parse(await readFile(notice, "utf8"))).toEqual({ message: "当前继续使用原有数据" })
    }))

  test("中断的跨盘备份保留完整只读文件并修复不完整副本", async () =>
    fixture(async (root, source) => {
      const target = path.join(root, "backup")
      await mkdir(target)
      await writeFile(path.join(source, "readonly.txt"), "完整原始文件")
      await chmod(path.join(source, "readonly.txt"), 0o444)
      const fresh = path.join(root, "fresh")
      await copyTree(source, fresh)
      await expect(verifyTree(source, fresh)).resolves.toMatchObject({ count: 5 })
      expect((await lstat(path.join(fresh, "readonly.txt"))).mode & 0o200).toBe(0)
      await writeFile(path.join(target, "readonly.txt"), "完整原始文件")
      await chmod(path.join(target, "readonly.txt"), 0o444)
      await writeFile(path.join(target, "旧的记录.json"), "中断的副本")
      await copyTree(source, target, undefined, true)
      await expect(verifyTree(source, target)).resolves.toMatchObject({ count: 5 })
      expect((await lstat(path.join(target, "readonly.txt"))).mode & 0o200).toBe(0)
    }))

  test("保留所有文件并保留独立原始备份，重复升级不会复制旧数据覆盖新数据", async () =>
    fixture(async (root, source) => {
      const input = options(root, source)
      const result = await migrateStorage(input)
      expect(await readFile(path.join(result.directory, "旧的记录.json"), "utf8")).toBe('{"消息":"必须完整保留"}')
      const state = (await readState(result))!
      const backup = path.join(path.dirname(result.control), "backups", state.transaction)
      expect(await verifyTree(backup, result.directory)).toEqual({
        count: 4,
        bytes: 4 + Buffer.byteLength('{"消息":"必须完整保留"}'),
      })
      await writeFile(path.join(result.directory, "升级后记录.json"), "新增记录")
      await migrateStorage(input)
      expect(await readFile(path.join(result.directory, "升级后记录.json"), "utf8")).toBe("新增记录")
    }))

  for (const phase of [
    "checking",
    "quiescing",
    "copying",
    "verifying",
    "ready",
    "source-moved",
    "committed",
    "complete",
    "candidate-renamed",
    "source-renamed",
    "locator-written",
    "backup-renamed",
    "receipt-written",
  ] as const) {
    test(`${phase} 阶段中断后可以恢复`, async () =>
      fixture(async (root, source) => {
        const input = options(root, source)
        await expect(
          migrateStorage({
            ...input,
            checkpoint: async (at) => {
              if (at === phase) throw new Error("模拟进程中断")
            },
          }),
        ).rejects.toThrow("模拟进程中断")
        const result = await migrateStorage(input)
        expect((await readState(result))?.phase).toBe("complete")
        expect(await readFile(path.join(result.directory, "v2", "data", "unknown.bin"))).toEqual(
          Buffer.from([0, 255, 1, 7]),
        )
      }))
  }

  test("校验失败时源数据和旧位置保留", async () =>
    fixture(async (root, source) => {
      const input = options(root, source)
      await expect(migrateStorage({ ...input, validate: async (folder) => folder })).rejects.toThrow("读取结果不一致")
      expect(await readFile(path.join(source, "v2", "data", "unknown.bin"))).toEqual(Buffer.from([0, 255, 1, 7]))
    }))

  test("存在活动写入者时不复制和切换", async () =>
    fixture(async (root, source) => {
      await expect(
        migrateStorage({
          ...options(root, source),
          safe: async () => {
            throw new Error("仍有写入者")
          },
        }),
      ).rejects.toThrow("仍有写入者")
      expect(await readFile(path.join(source, "旧的记录.json"), "utf8")).toContain("必须完整保留")
    }))

  test("切换前重新出现写入者时保留候选副本，下一次迁移包含旧位置的新增数据", async () =>
    fixture(async (root, source) => {
      const input = options(root, source)
      let checks = 0
      await expect(
        migrateStorage({
          ...input,
          safe: async () => {
            if (++checks > 1) throw new Error("窗口重新开始写入")
          },
        }),
      ).rejects.toThrow("窗口重新开始写入")
      const interrupted = (await readState(input.location))!
      expect(interrupted.restart).toBeTrue()
      await writeFile(path.join(source, "later.txt"), "重试前新增内容")
      const result = await migrateStorage(input)
      expect(await readFile(path.join(result.directory, "later.txt"), "utf8")).toBe("重试前新增内容")
      const saved = path.join(path.dirname(result.control), "abandoned", interrupted.transaction, "candidate")
      expect(await readFile(path.join(saved, "旧的记录.json"), "utf8")).toContain("必须完整保留")
    }))

  test("未知目标文件不被覆盖", async () =>
    fixture(async (root, source) => {
      const input = options(root, source)
      await mkdir(input.location.directory, { recursive: true })
      await writeFile(path.join(input.location.directory, "外部数据"), "保留")
      await expect(migrateStorage(input)).rejects.toThrow("目标数据目录已经存在")
      expect(await readFile(path.join(input.location.directory, "外部数据"), "utf8")).toBe("保留")
    }))

  test("损坏事务不允许创建空环境", async () =>
    fixture(async (root, source) => {
      const input = options(root, source)
      await mkdir(input.location.control, { recursive: true })
      await writeFile(
        path.join(input.location.control, "migration.json"),
        JSON.stringify({ value: {}, sha256: "错误" }),
      )
      await expect(migrateStorage(input)).rejects.toThrow("迁移记录损坏")
    }))

  test("完成后目标丢失必须报错，旧位置不能重新变成空数据库", async () =>
    fixture(async (root, source) => {
      const input = options(root, source)
      await migrateStorage(input)
      await rm(input.location.directory, { recursive: true })
      await expect(migrateStorage(input)).rejects.toThrow("停止初始化空数据库")
    }))

  test("定位信息损坏时停止加载，不能静默选择新空目录", async () =>
    fixture(async (root, source) => {
      await migrateStorage(options(root, source))
      const pointer = path.join(source, ".chipmate-storage.json")
      const envelope = JSON.parse(await readFile(pointer, "utf8"))
      envelope.value.directory += "-other"
      await writeFile(pointer, JSON.stringify(envelope))
      await expect(resolveStorageLocation(source)).rejects.toThrow("定位记录校验失败")
    }))

  test("旧进程迟到写入会被保留并阻止继续迁移", async () =>
    fixture(async (root, source) => {
      const input = options(root, source)
      await migrateStorage(input)
      await writeFile(path.join(source, "late.json"), "迟到数据")
      await expect(migrateStorage(input)).rejects.toThrow("原位置出现新的业务数据")
      expect(await readFile(path.join(source, "late.json"), "utf8")).toBe("迟到数据")
      expect(await readFile(path.join(input.location.directory, "v2", "data", "unknown.bin")))
        .toEqual(Buffer.from([0, 255, 1, 7]))
    }))

  test("切换后拒绝旧位置和旧代次的后端，新位置通过", async () =>
    fixture(async (root, source) => {
      const result = await migrateStorage(options(root, source))
      expect(() => assertStorageRuntime(path.join(source, "v2"), path.join(source, "v2"), "1")).toThrow("旧位置写入")
      expect(() => assertStorageRuntime(path.join(result.directory, "v2"), path.join(source, "v2"), "0")).toThrow(
        "迁移代次",
      )
      expect(() => assertStorageRuntime(path.join(result.directory, "v2"), path.join(source, "v2"), "1")).not.toThrow()
    }))

  test.skipIf(process.platform !== "win32")("后端读取已迁移的定位记录时接受盘符的四种组合", async () =>
    fixture(async (root, source) => {
      const result = await migrateStorage(options(root, source))
      const pointer = path.join(source, ".chipmate-storage.json")
      const drive = result.directory[0]!
      expect(result.directory[1]).toBe(":")
      for (const recorded of [drive.toUpperCase(), drive.toLowerCase()]) {
        const location = {
          ...result,
          directory: recorded + result.directory.slice(1),
          control: recorded + result.control.slice(1),
        }
        const contents = JSON.stringify(storageLocator(location))
        await writeFile(pointer, contents)
        for (const passed of [drive.toUpperCase(), drive.toLowerCase()]) {
          const directory = passed + result.directory.slice(1)
          expect(() => assertStorageRuntime(path.join(directory, "v2"), path.join(source, "v2"), "1")).not.toThrow()
        }
        expect(await readFile(pointer, "utf8")).toBe(contents)
      }
      const contents = storageLocator(result)
      await writeFile(pointer, JSON.stringify({ ...contents, sha256: "损坏" }))
      expect(() => assertStorageRuntime(path.join(result.directory, "v2"), path.join(source, "v2"), "1"))
        .toThrow("数据定位记录校验失败")
    }))

  test("相对链接保留且不会展开外部目录", async () =>
    fixture(async (root, source) => {
      await symlink("data", path.join(source, "v2", "数据链接"))
      const result = await migrateStorage(options(root, source))
      expect(await readFile(path.join(result.directory, "v2", "数据链接", "unknown.bin"))).toEqual(
        Buffer.from([0, 255, 1, 7]),
      )
    }))

  test("绝对内部链接在提交后正确指向新目录，原始备份保留旧目标", async () =>
    fixture(async (root, source) => {
      const input = options(root, source)
      const target = path.join(source, "v2", "data", "unknown.bin")
      await symlink(target, path.join(source, "absolute-link"))
      const result = await migrateStorage(input)
      expect(await readlink(path.join(result.directory, "absolute-link"))).toBe(
        path.join(result.directory, "v2", "data", "unknown.bin"),
      )
      const state = (await readState(result))!
      expect(
        await readlink(path.join(path.dirname(result.control), "backups", state.transaction, "absolute-link")),
      ).toBe(target)
    }))

  test("相对外部链接迁移后仍指向原来的外部文件", async () =>
    fixture(async (root, source) => {
      const external = path.join(root, "external.txt")
      await writeFile(external, "外部文件保持原位置")
      await symlink(path.relative(source, external), path.join(source, "external-link"))
      const result = await migrateStorage(options(root, source))
      expect(await readFile(path.join(result.directory, "external-link"), "utf8")).toBe("外部文件保持原位置")
      expect(await readFile(external, "utf8")).toBe("外部文件保持原位置")
    }))

  test("篡改复制结果能够被独立校验发现", async () =>
    fixture(async (root, source) => {
      const input = options(root, source)
      await expect(
        migrateStorage({
          ...input,
          checkpoint: async (phase) => {
            if (phase !== "verifying") return
            const state = (await readState(input.location))!
            await writeFile(
              path.join(path.dirname(input.location.control), "staging", state.transaction, "旧的记录.json"),
              "损坏",
            )
          },
        }),
      ).rejects.toThrow("文件大小不一致")
    }))
})

describe("存储身份和协调", () => {
  test.each([
    ["C:/data/v2", "C:/data/v2"],
    ["C:/data/v2", "c:/data/v2"],
    ["c:/data/v2", "C:/data/v2"],
    ["c:/data/v2", "c:/data/v2"],
    ["D:/data/v2", "d:/data/v2"],
  ])("Windows 存储路径允许等价盘符 %s 和 %s", (first, second) => {
    expect(sameStoragePath(first, second, "win32")).toBe(true)
  })
  test("Windows 存储路径仍区分不同磁盘、目录和目录名大小写", () => {
    expect(sameStoragePath("C:/data/v2", "D:/data/v2", "win32")).toBe(false)
    expect(sameStoragePath("C:/data/v2", "c:/other/v2", "win32")).toBe(false)
    expect(sameStoragePath("C:/Data/v2", "c:/data/v2", "win32")).toBe(false)
    expect(sameStoragePath("/C:/data/v2", "/c:/data/v2", "linux")).toBe(false)
  })
  test("Windows 大小写归一且不同用户数据目录隔离", () => {
    const input = { platform: "win32" as const, home: "C:\\Users\\a", host: "pc", env: {} }
    expect(storageLocation("C:\\Code\\Storage", input).id).toBe(storageLocation("c:\\code\\storage", input).id)
    expect(storageLocation("C:\\Code\\Storage", input).id).not.toBe(storageLocation("C:\\Other\\Storage", input).id)
  })
  test("只映射旧目录内部的路径", () => {
    expect(relocatedPath("/old/data/a", "/old/data", "/new")).toBe("/new/a")
    expect(relocatedPath("/old/database/a", "/old/data", "/new")).toBe("/old/database/a")
  })
  test("目录别名与物理路径共享同一存储身份，物理资源引用可以重定位", async () =>
    fixture(async (root, source) => {
      const alias = path.join(root, "alias")
      await symlink(path.dirname(source), alias)
      const alternative = path.join(alias, path.basename(source))
      const first = await resolveStorageLocation(source)
      const second = await resolveStorageLocation(alternative)
      expect(first.id).toBe(second.id)
      expect(relocatedPath(path.join(await realpath(source), "asset.png"), alternative, "/new")).toBe("/new/asset.png")
    }))
  test("解析 VS Code 内部进程树并拒绝无法确认的结果", () => {
    expect([...extensionHostPids("    0  74  1234 extensionHost [1]\n  0 40 567 shared-process")]).toEqual([1234])
    expect(() => extensionHostPids("仅有窗口数据")).toThrow()
  })
})
