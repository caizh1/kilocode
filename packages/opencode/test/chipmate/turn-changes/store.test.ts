import { afterEach, describe, expect, test } from "bun:test"
import { rejects } from "node:assert/strict"
import * as fs from "node:fs/promises"
import path from "node:path"
import os from "node:os"
import { TurnStore } from "../../../src/chipmate/turn-changes/store"
import * as Files from "../../../src/chipmate/turn-changes/files"
import { Process } from "../../../src/util/process"

const temporary: string[] = []
afterEach(async () => {
  for (const directory of temporary.splice(0)) await fs.rm(directory, { recursive: true, force: true })
})
async function setup(files: Record<string, string | Buffer>) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "chipmate-turn-test-"))
  temporary.push(directory)
  const root = path.join(directory, "项目")
  await fs.mkdir(root)
  await Process.run(["git", "init", "-q"], { cwd: root })
  for (const [name, content] of Object.entries(files)) await fs.writeFile(path.join(root, name), content)
  const snapshot = async () => {
    await Process.run(["git", "add", "-A"], { cwd: root })
    return (await Process.run(["git", "write-tree"], { cwd: root })).stdout.toString().trim()
  }
  const store = new TurnStore(root, path.join(directory, "记录"), path.join(root, ".git"))
  const begin = async (message = "第一轮") => store.begin("会话", message, await snapshot())
  const finish = async (message = "第一轮", outcome: "completed" | "interrupted" | "error" = "completed") =>
    store.capture("会话", message, await snapshot(), outcome)
  const get = (message = "第一轮") => store.get("会话", message).then((summary) => summary!)
  const edit = (file: string, text: string | Buffer) => fs.writeFile(path.join(root, file), text)
  const read = (file: string) => fs.readFile(path.join(root, file), "utf8")
  return { root, store, snapshot, begin, finish, get, edit, read }
}
const source = Array.from({ length: 40 }, (_, index) => `第 ${index + 1} 行\n`).join("")

describe("按轮审阅和安全撤销", () => {
  test.skipIf(process.platform === "win32")(
    "相同的非标准权限只存一份，按引用清理，重启后仍以各轮的起始权限撤销",
    async () => {
      const t = await setup({ "private.c": "原始内容" })
      const file = path.join(t.root, "private.c")
      const dir = path.join(t.store.storage, "permissions")
      const reopened = () => new TurnStore(t.root, t.store.storage, t.store.gitdir)
      await fs.chmod(file, 0o644)
      await t.begin("普通权限")
      await t.finish("普通权限")
      const record = (session: string, message: string) =>
        Bun.file(path.join(t.store.storage, t.store.key(session, message) + ".json")).json()
      expect((await record("会话", "普通权限")).permissions).toBeUndefined()
      expect((await record("会话", "普通权限")).permissionBaseline).toBeUndefined()

      await fs.chmod(file, 0o600)
      const tree = await t.snapshot()
      for (const session of ["甲", "乙"]) {
        await t.store.begin(session, "相同基线", tree)
        await t.store.capture(session, "相同基线", tree, "completed")
      }
      const first = await record("甲", "相同基线")
      expect(first.permissions).toBeUndefined()
      expect(first.permissionBaseline).toMatch(/^[a-f0-9]{64}$/)
      expect((await record("乙", "相同基线")).permissionBaseline).toBe(first.permissionBaseline)
      expect(await fs.readdir(dir)).toHaveLength(1)
      await reopened().remove("甲")
      expect(await fs.readdir(dir)).toHaveLength(1)

      // 0600 与 0640 有相同 Git 树，不能仅凭树 ID 复用上一轮的权限。
      await fs.chmod(file, 0o640)
      expect(await t.snapshot()).toBe(tree)
      await t.store.begin("丙", "修改", tree)
      expect((await record("丙", "修改")).permissionBaseline).not.toBe(first.permissionBaseline)
      await fs.writeFile(file, "新内容")
      await fs.chmod(file, 0o664)
      await reopened().capture("丙", "修改", await t.snapshot(), "completed")
      const summary = await reopened().get("丙", "修改")
      const reverted = await reopened().mutate("丙", "修改", {
        action: "revert",
        requestID: "撤销",
        revision: summary!.revision,
      })
      expect(await t.read("private.c")).toBe("原始内容")
      expect((await fs.stat(file)).mode & 0o777).toBe(0o640)
      await reopened().mutate("丙", "修改", { action: "restore", requestID: "恢复", revision: reverted.revision })
      expect(await t.read("private.c")).toBe("新内容")
      expect((await fs.stat(file)).mode & 0o777).toBe(0o664)
      await reopened().remove("丙")
      expect(await fs.readdir(dir)).toEqual([first.permissionBaseline + ".json.gz"])
      await reopened().remove("乙")
      expect(await fs.readdir(dir)).toHaveLength(0)
    },
  )

  test.skipIf(process.platform === "win32")("Git 忽略执行位时仍还原真实权限，特殊路径作为普通键处理", async () => {
    const t = await setup({ "run.sh": "原始脚本", ["__proto__"]: "私有内容" })
    const script = path.join(t.root, "run.sh")
    const special = path.join(t.root, "__proto__")
    await fs.chmod(script, 0o755)
    await fs.chmod(special, 0o600)
    await t.snapshot()
    await Process.run(["git", "config", "core.filemode", "false"], { cwd: t.root })
    await fs.chmod(script, 0o644)
    await t.begin()
    await t.edit("run.sh", "修改脚本")
    await fs.chmod(script, 0o755)
    await fs.rm(special)
    await t.finish()
    await t.store.mutate("会话", "第一轮", {
      action: "revert",
      requestID: "精确权限",
      revision: (await t.get()).revision,
    })
    expect((await fs.stat(script)).mode & 0o777).toBe(0o644)
    expect((await fs.stat(special)).mode & 0o777).toBe(0o600)
  })

  test.skipIf(process.platform === "win32")("旧版内联权限的未收尾记录可以精确撤销和恢复重命名文件", async () => {
    const t = await setup({ "original.c": source })
    const original = path.join(t.root, "original.c")
    const renamed = path.join(t.root, "renamed.c")
    await fs.chmod(original, 0o600)
    await t.begin()
    const file = path.join(t.store.storage, t.store.key("会话", "第一轮") + ".json")
    const legacy = await Bun.file(file).json()
    delete legacy.permissionBaseline
    legacy.permissions = { "original.c": 0o600 }
    await Files.atomic(file, JSON.stringify(legacy))
    await fs.rename(original, renamed)
    await fs.chmod(renamed, 0o640)
    const reopened = new TurnStore(t.root, t.store.storage, t.store.gitdir)
    await reopened.capture("会话", "第一轮", await t.snapshot(), "completed")
    const summary = await t.get()
    const compact = await Bun.file(file).json()
    expect(compact.permissions).toBeUndefined()
    expect(compact.permissionBaseline).toMatch(/^[a-f0-9]{64}$/)
    const reverted = await reopened.mutate("会话", "第一轮", {
      action: "revert",
      requestID: "撤销",
      revision: summary.revision,
    })
    expect(await fs.readFile(original, "utf8")).toBe(source)
    expect((await fs.stat(original)).mode & 0o777).toBe(0o600)
    await reopened.mutate("会话", "第一轮", { action: "restore", requestID: "恢复", revision: reverted.revision })
    expect(await fs.readFile(renamed, "utf8")).toBe(source)
    expect((await fs.stat(renamed)).mode & 0o777).toBe(0o640)
  })

  test.skipIf(process.platform === "win32")("旧记录压缩失败仍能读写历史和精确权限", async () => {
    const t = await setup({ "private.c": "旧内容" })
    await fs.chmod(path.join(t.root, "private.c"), 0o600)
    await t.begin()
    await t.edit("private.c", "修改内容")
    await t.finish()
    const file = path.join(t.store.storage, t.store.key("会话", "第一轮") + ".json")
    const legacy = await Bun.file(file).json()
    legacy.permissions = { "private.c": 0o600 }
    delete legacy.permissionBaseline
    await Files.atomic(file, JSON.stringify(legacy))
    const dir = path.join(t.store.storage, "permissions")
    await fs.rm(dir, { recursive: true })
    // 路径被占用时不能写入新基线，原始记录和操作仍然可用。
    await fs.writeFile(dir, "占用目录名")
    const before = await fs.readFile(file)
    const summary = await t.get()
    expect(await fs.readFile(file)).toEqual(before)
    expect(summary.canRevert).toBe(true)
    const reverted = await t.store.mutate("会话", "第一轮", {
      action: "revert",
      requestID: "旧记录撤销",
      revision: summary.revision,
    })
    expect(reverted.canRestore).toBe(true)
    expect(await t.read("private.c")).toBe("旧内容")
    expect((await fs.stat(path.join(t.root, "private.c"))).mode & 0o777).toBe(0o600)
  })

  test.skipIf(process.platform === "win32")("删除会话不循权限目录链接清理外部文件", async () => {
    const t = await setup({ "sample.txt": "内容" })
    await t.begin()
    await t.finish()
    const outside = path.join(t.root, "external")
    await fs.mkdir(outside)
    const file = path.join(outside, "a".repeat(64) + ".json.gz")
    await fs.writeFile(file, "外部数据")
    const dir = path.join(t.store.storage, "permissions")
    await fs.rm(dir, { recursive: true, force: true })
    await fs.symlink(outside, dir)
    await t.store.remove("会话")
    expect(await fs.readFile(file, "utf8")).toBe("外部数据")
  })

  test.skipIf(process.platform === "win32")("私有权限基线损坏时禁止结算，不用普通权限替代", async () => {
    const t = await setup({ "private.c": "原始内容" })
    await fs.chmod(path.join(t.root, "private.c"), 0o600)
    await t.begin()
    const dir = path.join(t.store.storage, "permissions")
    const [name] = await fs.readdir(dir)
    await fs.writeFile(path.join(dir, name), "损坏的权限基线")
    await t.edit("private.c", "用户内容")
    await rejects(t.finish())
    expect((await t.get()).canRevert).toBe(false)
    expect(await t.read("private.c")).toBe("用户内容")
  })

  test("没有 Git 或快照的只读记录仍可随会话删除", async () => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), "chipmate-turn-test-"))
    temporary.push(directory)
    const store = new TurnStore(directory, path.join(directory, "记录"), path.join(directory, "不存在的快照"))
    await store.begin("会话", "第一轮", undefined, "需要 Git 工作区并开启快照")
    await store.capture("会话", "第一轮", undefined, "completed")
    expect((await store.get("会话", "第一轮"))?.canRevert).toBe(false)
    await store.remove("会话")
    expect(await store.get("会话", "第一轮")).toBeUndefined()
    expect(await Bun.file(path.join(directory, "不存在的快照")).exists()).toBe(false)
  })
  test("中断保留已写入文件，整轮撤销和恢复不修改聊天数据", async () => {
    const t = await setup({ "主文件.ts": source })
    await t.begin()
    await t.edit("主文件.ts", source.replace("第 2 行", "第一处修改"))
    await t.store.phase("会话", "第一轮", "stopping")
    expect((await t.get()).canRevert).toBe(false)
    await t.finish("第一轮", "interrupted")
    const before = await t.get()
    expect(before.outcome).toBe("interrupted")
    expect(before.files).toHaveLength(1)
    expect(before.canRevert).toBe(true)
    const result = await t.store.mutate("会话", "第一轮", {
      revision: before.revision,
      requestID: "撤销一",
      action: "revert",
    })
    expect(await t.read("主文件.ts")).toBe(source)
    expect(result.files[0]?.state).toBe("reverted")
    await t.store.mutate("会话", "第一轮", { revision: result.revision, requestID: "恢复一", action: "restore" })
    expect(await t.read("主文件.ts")).toContain("第一处修改")
  })
  test("历史轮次的差异块撤销保留后续不重叠修改", async () => {
    const t = await setup({ "主文件.cpp": source })
    await t.begin()
    await t.edit("主文件.cpp", source.replace("第 2 行", "第一处修改").replace("第 20 行", "第二处修改"))
    await t.finish()
    const first = await t.get()
    const detail = await t.store.detail("会话", "第一轮", first.files[0]!.id)
    expect(detail.hunks).toHaveLength(2)
    await t.begin("第二轮")
    await t.edit("主文件.cpp", (await t.read("主文件.cpp")).replace("第 38 行", "后续修改"))
    await t.finish("第二轮")
    const result = await t.store.mutate("会话", "第一轮", {
      action: "revert",
      revision: first.revision,
      requestID: "撤销块",
      fileID: first.files[0]!.id,
      hunkID: detail.hunks[0]!.id,
    })
    expect(result.files[0]!.state).toBe("partial")
    expect(await t.read("主文件.cpp")).toBe(source.replace("第 20 行", "第二处修改").replace("第 38 行", "后续修改"))
    const all = await t.store.mutate("会话", "第一轮", {
      action: "revert",
      revision: result.revision,
      requestID: "撤销余下",
    })
    expect(await t.read("主文件.cpp")).toBe(source.replace("第 38 行", "后续修改"))
    await t.store.mutate("会话", "第一轮", { action: "restore", revision: all.revision, requestID: "恢复余下" })
    expect(await t.read("主文件.cpp")).toBe(source.replace("第 20 行", "第二处修改").replace("第 38 行", "后续修改"))
  })
  test("整轮任一文件冲突时不改动其他文件", async () => {
    const t = await setup({ "a.ts": source, "b.ts": source })
    await t.begin()
    await t.edit("a.ts", "本轮 A")
    await t.edit("b.ts", "本轮 B")
    await t.finish()
    await t.edit("b.ts", "用户后续编辑")
    const summary = await t.get()
    await expect(
      t.store.mutate("会话", "第一轮", { revision: summary.revision, requestID: "冲突", action: "revert" }),
    ).rejects.toThrow()
    expect(await t.read("a.ts")).toBe("本轮 A")
    expect(await t.read("b.ts")).toBe("用户后续编辑")
    expect((await t.get()).revision).toBe(summary.revision)
  })
  test("新增、删除、重命名及二进制可按文件撤销", async () => {
    const binary = Buffer.from([0, 1, 2, 3, 4])
    const t = await setup({ "旧名称.ts": source, "删除.ts": "原始内容", "图像.bin": binary })
    await t.begin()
    await fs.rename(path.join(t.root, "旧名称.ts"), path.join(t.root, "新名称.ts"))
    await fs.rm(path.join(t.root, "删除.ts"))
    await t.edit("新增.ts", "新增内容")
    await t.edit("图像.bin", Buffer.from([0, 9, 8, 7]))
    await t.finish()
    const summary = await t.get()
    expect(summary.files.map((file) => file.status)).toContain("renamed")
    await t.store.mutate("会话", "第一轮", { revision: summary.revision, requestID: "撤销文件", action: "revert" })
    expect(await t.read("旧名称.ts")).toBe(source)
    expect(await t.read("删除.ts")).toBe("原始内容")
    expect(await fs.readFile(path.join(t.root, "图像.bin"))).toEqual(binary)
    expect(await fs.stat(path.join(t.root, "新增.ts")).catch(() => null)).toBeNull()
    expect(await fs.stat(path.join(t.root, "新名称.ts")).catch(() => null)).toBeNull()
  })
  test("保留 BOM、CRLF、无末尾换行及本轮前人工修改", async () => {
    const original = "\ufeff人工内容\r\n第二行\r\n末尾"
    const t = await setup({ "格式.ts": original })
    await t.begin()
    await t.edit("格式.ts", original.replace("第二行", "本轮修改"))
    await t.finish()
    const summary = await t.get()
    await t.store.mutate("会话", "第一轮", { revision: summary.revision, requestID: "编码", action: "revert" })
    expect(await t.read("格式.ts")).toBe(original)
  })
  test("拒绝过期版本、伪造差异块、运行中操作并使重复请求幂等", async () => {
    const t = await setup({ "a.ts": source })
    await t.begin()
    await t.edit("a.ts", "修改")
    const running = await t.get()
    await expect(
      t.store.mutate("会话", "第一轮", { revision: running.revision, requestID: "运行中", action: "revert" }),
    ).rejects.toThrow()
    await t.finish()
    const summary = await t.get()
    await expect(
      t.store.mutate("会话", "第一轮", { revision: summary.revision - 1, requestID: "过期", action: "revert" }),
    ).rejects.toThrow()
    await expect(
      t.store.mutate("会话", "第一轮", {
        revision: summary.revision,
        requestID: "伪造",
        action: "revert",
        fileID: summary.files[0]!.id,
        hunkID: "伪造",
      }),
    ).rejects.toThrow()
    const request = { revision: summary.revision, requestID: "幂等", action: "revert" as const }
    const first = await t.store.mutate("会话", "第一轮", request)
    expect((await t.store.mutate("会话", "第一轮", request)).revision).toBe(first.revision)
    await expect(t.store.mutate("会话", "第一轮", { ...request, action: "restore" })).rejects.toThrow()
  })
  test("崩溃期间的部分写入按日志恢复，不覆盖日志之外的新编辑", async () => {
    const t = await setup({ "a.ts": "原始", "b.ts": "原始" })
    await t.begin()
    await t.edit("a.ts", "修改 A")
    await t.edit("b.ts", "修改 B")
    await t.finish()
    const before = await Files.read(t.root, "a.ts")
    const after = { data: Buffer.from("原始").toString("base64"), mode: 0o644 }
    await Files.atomic(
      path.join(t.store.storage, "journal.json"),
      JSON.stringify({
        key: t.store.key("会话", "第一轮"),
        operation: "未提交",
        changes: [{ file: "a.ts", before, after }],
      }),
    )
    await Files.write(t.root, "a.ts", after)
    await t.store.get("会话", "第一轮")
    expect(await t.read("a.ts")).toBe("修改 A")
    await Files.atomic(
      path.join(t.store.storage, "journal.json"),
      JSON.stringify({
        key: t.store.key("会话", "第一轮"),
        operation: "未提交",
        changes: [{ file: "a.ts", before, after }],
      }),
    )
    await t.edit("a.ts", "崩溃后人工修改")
    await expect(t.get()).rejects.toThrow("后续编辑")
    expect(await t.read("a.ts")).toBe("崩溃后人工修改")
  })
  test("长期引用抵抗 Git 清理，删除会话才释放", async () => {
    const t = await setup({ "a.ts": "旧内容" })
    await t.begin()
    await t.edit("a.ts", "新内容")
    await t.finish()
    await Process.run(["git", "gc", "--prune=now"], { cwd: t.root })
    const summary = await t.get()
    expect((await t.store.detail("会话", "第一轮", summary.files[0]!.id)).patch).toContain("旧内容")
    await t.store.remove("会话")
    expect(await t.store.get("会话", "第一轮")).toBeUndefined()
    expect(
      (await Process.run(["git", "for-each-ref", "refs/chipmate/turn-changes"], { cwd: t.root })).stdout.length,
    ).toBe(0)
  })
  test("并发会话和执行期间人工编辑均保留清单并禁用撤销", async () => {
    const t = await setup({ "a.ts": source })
    await t.begin()
    await t.store.begin("另一会话", "另一轮", await t.snapshot())
    await t.edit("a.ts", "无法确定归属")
    await t.finish()
    expect((await t.get()).canRevert).toBe(false)
    expect((await t.get()).reason).toContain("并发")
    await t.store.external("a.ts")
    expect((await t.store.get("另一会话", "另一轮"))?.reason).toContain("人工编辑")
  })
  test("基线遗漏的已有文件不能被误认成新增后删除", async () => {
    const t = await setup({ "a.ts": "原文" })
    const baseline = await t.snapshot()
    await t.edit("未收录.ts", "原来就存在")
    await t.store.begin("会话", "第一轮", baseline)
    await t.edit("未收录.ts", "改小后的内容")
    await t.finish()
    expect((await t.get()).canRevert).toBe(false)
    expect((await t.get()).reason).toContain("未收录")
    expect(await t.read("未收录.ts")).toBe("改小后的内容")
  })
  test("移动基线遗漏文件不能绕过原始内容完整性检查", async () => {
    const t = await setup({ "a.ts": "原文" })
    const baseline = await t.snapshot()
    await t.edit("未收录.ts", "已有内容")
    await t.store.begin("会话", "第一轮", baseline)
    await fs.rename(path.join(t.root, "未收录.ts"), path.join(t.root, "新路径.ts"))
    await t.finish()
    expect((await t.get()).canRevert).toBe(false)
  })
  test("删除私有权限文件后恢复保留原始权限", async () => {
    if (process.platform === "win32") return
    const t = await setup({ "权限.txt": "权限验收" })
    await fs.chmod(path.join(t.root, "权限.txt"), 0o600)
    await t.begin()
    await fs.rm(path.join(t.root, "权限.txt"))
    await t.finish()
    await t.store.mutate("会话", "第一轮", {
      revision: (await t.get()).revision,
      requestID: "还原私有文件",
      action: "revert",
    })
    expect((await fs.stat(path.join(t.root, "权限.txt"))).mode & 0o777).toBe(0o600)
  })
  test("拒绝符号链接绕出工作区且整轮预检不改其他文件", async () => {
    const t = await setup({ "a.ts": "原文", "b.ts": "原文" })
    await t.begin()
    await t.edit("a.ts", "本轮")
    await t.edit("b.ts", "本轮")
    await t.finish()
    const external = path.join(t.store.storage, "外部文件")
    await fs.writeFile(external, "外部内容")
    await fs.rm(path.join(t.root, "b.ts"))
    await fs.symlink(external, path.join(t.root, "b.ts"))
    await expect(
      t.store.mutate("会话", "第一轮", { revision: (await t.get()).revision, requestID: "链接", action: "revert" }),
    ).rejects.toThrow("符号链接")
    expect(await t.read("a.ts")).toBe("本轮")
    expect(await fs.readFile(external, "utf8")).toBe("外部内容")
  })
  test("进程异常结束后的记录保持未结算并要求核对磁盘", async () => {
    const t = await setup({ "a.ts": "原文" })
    await t.begin()
    await t.edit("a.ts", "已写入但未收尾")
    const active = path.join(t.store.storage, "active.json")
    await Files.atomic(
      active,
      JSON.stringify({
        [t.store.key("会话", "第一轮")]: {
          sessionID: "会话",
          messageID: "第一轮",
          pid: 2_147_483_647,
          owner: "退出的进程",
        },
      }),
    )
    const reopened = new TurnStore(t.root, t.store.storage, t.store.gitdir)
    const summary = await reopened.get("会话", "第一轮")
    expect(summary?.phase).toBe("unavailable")
    expect(summary?.canRevert).toBe(false)
    expect(await reopened.needsReconcile("会话", "第一轮")).toBe(true)
    await reopened.capture("会话", "第一轮", await t.snapshot(), "interrupted")
    expect((await reopened.get("会话", "第一轮"))?.files).toHaveLength(1)
    expect(await reopened.needsReconcile("会话", "第一轮")).toBe(false)
  })
  test("同一会话标识在不同工作树互不修改", async () => {
    const left = await setup({ "a.ts": "左原文" })
    const right = await setup({ "a.ts": "右原文" })
    await left.begin()
    await right.begin()
    await left.edit("a.ts", "左修改")
    await right.edit("a.ts", "右修改")
    await left.finish()
    await right.finish()
    await left.store.mutate("会话", "第一轮", {
      revision: (await left.get()).revision,
      requestID: "只撤销左边",
      action: "revert",
    })
    expect(await left.read("a.ts")).toBe("左原文")
    expect(await right.read("a.ts")).toBe("右修改")
  })

  test("显式编辑忽略文件会保留不可撤销原因而不是显示没有修改", async () => {
    const t = await setup({ ".gitignore": "忽略.txt\n", "忽略.txt": "原始内容" })
    await t.begin()
    await t.store.prepare("会话", "第一轮", ["忽略.txt"])
    await t.edit("忽略.txt", "实际改动")
    await t.finish("第一轮", "interrupted")
    const summary = await t.get()
    expect(summary.phase).toBe("unavailable")
    expect(summary.reason).toContain("忽略.txt")
    expect(summary.canRevert).toBe(false)
    expect(await t.read("忽略.txt")).toBe("实际改动")
  })
  test("UTF-16 文本按真实行数审阅，差异块撤销保留编码和后续编辑", async () => {
    const encode = (text: string) => Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text, "utf16le")])
    const t = await setup({ "宽字符.txt": encode(source) })
    await t.begin()
    await t.edit("宽字符.txt", encode(source.replace("第 2 行", "本轮修改")))
    await t.finish()
    const summary = await t.get()
    expect(summary.files[0]).toMatchObject({ binary: false, additions: 1, deletions: 1 })
    const detail = await t.store.detail("会话", "第一轮", summary.files[0]!.id)
    expect(detail.hunks).toHaveLength(1)
    await t.edit("宽字符.txt", encode(source.replace("第 2 行", "本轮修改").replace("第 38 行", "人工编辑")))
    await t.store.mutate("会话", "第一轮", {
      revision: summary.revision,
      requestID: "宽字符块",
      action: "revert",
      fileID: summary.files[0]!.id,
      hunkID: detail.hunks[0]!.id,
    })
    expect(await fs.readFile(path.join(t.root, "宽字符.txt"))).toEqual(encode(source.replace("第 38 行", "人工编辑")))
  })
})
