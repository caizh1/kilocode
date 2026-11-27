import { expect, test } from "bun:test"
import { Deferred, Effect, Fiber } from "effect"
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { skillCatalog, waitForSkill } from "../../src/chipmate/skill/project-catalog"
import { replaceSkillDirectory } from "@opencode-ai/core/chipmate/skill-write"

test("一个项目 Skill 读得很慢时，另一个 Skill 仍能独立解析", async () => {
  const base = await mkdtemp(path.join(os.tmpdir(), "skill-catalog-isolation-"))
  try {
    for (const id of ["slow-skill", "ready-skill"]) {
      const folder = path.join(base, id)
      await mkdir(folder)
      await writeFile(path.join(folder, "SKILL.md"), "测试清单")
    }

    await Effect.runPromise(
      Effect.gen(function* () {
        const started = yield* Deferred.make<void>()
        const release = yield* Deferred.make<void>()
        const catalog = skillCatalog(
          base,
          (manifest) =>
            Effect.gen(function* () {
              const name = path.basename(path.dirname(manifest))
              if (name === "slow-skill") {
                yield* Deferred.succeed(started, undefined)
                yield* Deferred.await(release)
              }
              return name
            }),
          true,
          base,
          () => Effect.void,
        )
        const pending = yield* Effect.forkScoped(catalog.read("slow-skill"))
        yield* Deferred.await(started)
        const unrelated = yield* catalog.read("ready-skill").pipe(Effect.timeout("500 millis"))
        expect(unrelated).toEqual({ status: "ready", skill: "ready-skill" })
        yield* Deferred.succeed(release, undefined)
        expect(yield* Fiber.join(pending)).toEqual({ status: "ready", skill: "slow-skill" })
      }).pipe(Effect.scoped),
    )
  } finally {
    await rm(base, { recursive: true, force: true })
  }
})

test("慢磁盘读取不会被归类为市场正在写入", async () => {
  const read = Effect.sleep("40 millis").pipe(Effect.as({ status: "ready", skill: "已安装" } as const))
  const result = await Effect.runPromise(waitForSkill(read, performance.now() + 10))
  expect(result).toEqual({ status: "ready", skill: "已安装" })
})

test("关闭自动发现时，卸载回执不会登记后来手动复制的同名 Skill", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "skill-catalog-disabled-"))
  try {
    const base = path.join(root, "skills")
    const recovery = path.join(root, "profile")
    const stage = path.join(root, "stage")
    const id = "openspec-propose"
    const makeCatalog = () =>
      skillCatalog(
        base,
        (file) => Effect.tryPromise(() => readFile(file, "utf8")),
        false,
        recovery,
        () => Effect.void,
      )
    await mkdir(stage)
    await writeFile(path.join(stage, "SKILL.md"), "市场安装的正文")
    await replaceSkillDirectory({ base, id, recovery, stage })
    const installed = makeCatalog()
    expect(await Effect.runPromise(installed.names)).toContain(id)
    expect(await Effect.runPromise(installed.read(id))).toEqual({ status: "ready", skill: "市场安装的正文" })
    await replaceSkillDirectory({ base, id, recovery })
    const removed = makeCatalog()
    await Effect.runPromise(removed.names)
    expect(await Effect.runPromise(removed.read(id))).toEqual({ status: "missing" })
    await mkdir(path.join(base, id))
    await writeFile(path.join(base, id, "SKILL.md"), "手动复制的正文")
    expect(await Effect.runPromise(removed.read(id))).toEqual({ status: "missing" })
    const refreshed = makeCatalog()
    expect(await Effect.runPromise(refreshed.names)).toContain(id)
    expect(await Effect.runPromise(refreshed.read(id))).toEqual({ status: "ready", skill: "手动复制的正文" })
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test("关闭自动发现时，另一个市场安装刷新后仍能读取已回滚的项目版本", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "skill-catalog-rollback-"))
  try {
    const base = path.join(root, "skills")
    const recovery = path.join(root, "profile")
    const id = "openspec-propose"
    const target = path.join(base, id)
    const stage = path.join(root, "stage")
    await mkdir(target, { recursive: true })
    await mkdir(stage)
    await writeFile(path.join(target, "SKILL.md"), "应当恢复的项目正文")
    await writeFile(path.join(stage, "SKILL.md"), "不能留下的新版正文")
    const fresh = skillCatalog(
      base,
      (file) => Effect.tryPromise(() => readFile(file, "utf8")),
      false,
      recovery,
      () => Effect.void,
    )
    const { rename } = await import("node:fs/promises")
    const result = replaceSkillDirectory({
      base,
      id,
      recovery,
      stage,
      move: async (from, to) => {
        if (from === stage) throw new Error("注入更新失败")
        await rename(from, to)
        if (from === target) {
          await Effect.runPromise(fresh.names)
          expect(await Effect.runPromise(fresh.read(id))).toEqual({ status: "updating" })
        }
      },
    })
    await expect(result).rejects.toThrow("注入更新失败")
    expect(await Effect.runPromise(fresh.read(id))).toEqual({ status: "ready", skill: "应当恢复的项目正文" })
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
