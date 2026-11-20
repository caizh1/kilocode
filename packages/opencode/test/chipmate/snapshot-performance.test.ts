import { expect } from "bun:test"
import { $ } from "bun"
import fs from "node:fs/promises"
import { existsSync } from "node:fs"
import path from "node:path"
import { Effect, Layer } from "effect"
import { AppNodeBuilder } from "@opencode-ai/core/effect/app-node-builder"
import { CrossSpawnSpawner } from "@opencode-ai/core/cross-spawn-spawner"
import { Global } from "@opencode-ai/core/global"
import { Hash } from "@opencode-ai/core/util/hash"
import { Snapshot } from "../../src/snapshot"
import { InstanceState } from "../../src/effect/instance-state"
import { ChipMateSnapshotConfig } from "../../src/chipmate/snapshot/config"
import { FSUtil } from "@opencode-ai/core/fs-util"
import { provideInstance, testInstanceStoreLayer, tmpdirScoped } from "../fixture/fixture"
import { testEffect, pollWithTimeout } from "../lib/effect"

const it = testEffect(
  Layer.mergeAll(
    AppNodeBuilder.build(Snapshot.node),
    AppNodeBuilder.build(FSUtil.node),
    AppNodeBuilder.build(CrossSpawnSpawner.node),
    testInstanceStoreLayer,
  ),
)

const withEnv = <A, E, R>(name: string, value: string, work: Effect.Effect<A, E, R>) =>
  Effect.acquireUseRelease(
    Effect.sync(() => {
      const previous = process.env[name]
      process.env[name] = value
      return previous
    }),
    () => work,
    (previous) =>
      Effect.sync(() => {
        if (previous === undefined) delete process.env[name]
        else process.env[name] = previous
      }),
  )

const gitdir = Effect.gen(function* () {
  const ctx = yield* InstanceState.context
  return path.join(Global.Path.data, "snapshot", ctx.project.id, Hash.fast(ctx.worktree))
})

it.live(
  "连续快照重置打包空闲计时，最终对象仍可独立恢复",
  () =>
    Effect.gen(function* () {
      const dir = yield* tmpdirScoped({
        git: true,
        init: (dir) =>
          Effect.promise(async () => {
            await fs.writeFile(path.join(dir, "note.txt"), "原始内容\n")
            await $`git add .`.cwd(dir).quiet()
            await $`git commit -m 快照基线`.cwd(dir).quiet()
          }),
      })
      yield* withEnv(
        "CHIPMATE_SNAPSHOT_MATERIALIZE_IDLE_MS",
        "1500",
        Effect.gen(function* () {
          const snapshot = yield* Snapshot.Service
          const repo = yield* gitdir
          const alt = path.join(repo, "objects", "info", "alternates")
          const first = yield* snapshot.track()
          expect(first).toBeTruthy()
          // 此处等待就是被测空闲计时，不能用事件代替时间条件。
          yield* Effect.sleep("1 second")
          expect(existsSync(alt)).toBe(true)
          yield* Effect.promise(() => fs.writeFile(path.join(dir, "note.txt"), "修改后的内容\n"))
          const second = yield* snapshot.track()
          expect(second).toBeTruthy()
          expect(second).not.toBe(first)
          yield* Effect.sleep("1 second")
          expect(existsSync(alt)).toBe(true)
          yield* pollWithTimeout(
            Effect.sync(() => (!existsSync(alt) && !existsSync(`${alt}.materializing`) ? true : undefined)),
            "空闲后快照对象未完成独立保存",
            "10 seconds",
          )
          expect(yield* Effect.promise(() => $`git --git-dir=${repo} show ${first}:note.txt`.text())).toBe("原始内容\n")
          expect(yield* Effect.promise(() => $`git --git-dir=${repo} show ${second}:note.txt`.text())).toBe(
            "修改后的内容\n",
          )
          const changes = yield* snapshot.diffFull(first!, second!)
          expect(
            changes.map((item) => ({ file: item.file, additions: item.additions, deletions: item.deletions })),
          ).toEqual([{ file: "note.txt", additions: 1, deletions: 1 }])
          yield* snapshot.restore(first!)
          expect(yield* Effect.promise(() => fs.readFile(path.join(dir, "note.txt"), "utf8"))).toBe("原始内容\n")
        }).pipe(provideInstance(dir)),
      )
    }),
  { timeout: 30_000 },
)

it.live("大仓库配置只作用于独立快照并可幂等补齐旧快照", () =>
  Effect.gen(function* () {
    const dir = yield* tmpdirScoped({ git: true })
    const source = yield* Effect.promise(() => fs.readFile(path.join(dir, ".git", "config")))
    yield* Effect.gen(function* () {
      const snapshot = yield* Snapshot.Service
      expect(yield* snapshot.track()).toBeTruthy()
      const repo = yield* gitdir
      const fsys = yield* FSUtil.Service
      for (const [key, value] of [
        ["core.untrackedCache", "true"],
        ["feature.manyFiles", "true"],
        ["index.version", "4"],
        ["index.threads", "true"],
      ]) {
        expect((yield* Effect.promise(() => $`git --git-dir=${repo} config --get ${key}`.text())).trim()).toBe(value)
      }
      const file = path.join(repo, "config")
      const configured = yield* Effect.promise(() => fs.readFile(file))
      yield* ChipMateSnapshotConfig.configure({ gitdir: repo, fs: fsys })
      expect(yield* Effect.promise(() => fs.readFile(file))).toEqual(configured)
      // 独立构造旧配置，确认补齐时既保留原配置，也不会反复追加。
      yield* Effect.promise(() => fs.writeFile(file, "[core]\n\tbare = false\n\tautocrlf = false\n"))
      yield* ChipMateSnapshotConfig.configure({ gitdir: repo, fs: fsys })
      const migrated = yield* Effect.promise(() => fs.readFile(file))
      yield* ChipMateSnapshotConfig.configure({ gitdir: repo, fs: fsys })
      expect(yield* Effect.promise(() => fs.readFile(file))).toEqual(migrated)
      expect((yield* Effect.promise(() => $`git --git-dir=${repo} config --get core.bare`.text())).trim()).toBe("false")
    }).pipe(provideInstance(dir))
    expect(yield* Effect.promise(() => fs.readFile(path.join(dir, ".git", "config")))).toEqual(source)
  }),
)

for (const filtered of [false, true]) {
  it.live(
    filtered ? "批量修改遇到大文件和嵌套仓库时保留过滤边界" : "大候选集合走整体暂存并准确记录全部修改",
    () =>
      Effect.gen(function* () {
        const dir = yield* tmpdirScoped({ git: true })
        const temporary = yield* tmpdirScoped()
        const trace = path.join(temporary, "git-trace.txt")
        const files = Array.from({ length: 1101 }, (_, index) => path.join(dir, `source-${index}.txt`))
        yield* Effect.promise(async () => {
          await fs.writeFile(path.join(dir, ".gitignore"), "ignored/\n")
          await Promise.all(files.map((file) => fs.writeFile(file, "初始内容\n")))
          await $`git add .`.cwd(dir).quiet()
          await $`git commit -m 批量基线`.cwd(dir).quiet()
        })
        yield* withEnv(
          "CHIPMATE_SNAPSHOT_MATERIALIZE_IDLE_MS",
          "0",
          Effect.gen(function* () {
            const snapshot = yield* Snapshot.Service
            const first = yield* snapshot.track()
            expect(first).toBeTruthy()
            yield* Effect.promise(async () => {
              await Promise.all(files.map((file) => fs.writeFile(file, "修改后内容\n")))
              if (!filtered) return
              await fs.writeFile(path.join(dir, "huge.bin"), new Uint8Array(2 * 1024 * 1024 + 1))
              await fs.mkdir(path.join(dir, "ignored"))
              await fs.writeFile(path.join(dir, "ignored", "generated.txt"), "忽略内容\n")
              await $`git init nested`.cwd(dir).quiet()
              await fs.writeFile(path.join(dir, "nested", "keep.txt"), "嵌套仓库内容\n")
            })
            const second = yield* withEnv("GIT_TRACE", trace, snapshot.track())
            expect(second).toBeTruthy()
            const calls = (yield* Effect.promise(() => fs.readFile(trace, "utf8")))
              .split("\n")
              .filter((line) => /built-in: git .*add --all/.test(line))
            expect(calls.length).toBeGreaterThan(0)
            expect(calls.some((line) => line.endsWith(" -- ."))).toBe(!filtered)
            const patch = yield* snapshot.patch(first!)
            expect(patch.files.sort()).toEqual(files.map((file) => file.replaceAll("\\", "/")).sort())
            yield* snapshot.revert([patch])
            expect(yield* Effect.promise(() => fs.readFile(files[0], "utf8"))).toBe("初始内容\n")
            if (filtered) {
              expect(yield* Effect.promise(() => fs.readFile(path.join(dir, "nested", "keep.txt"), "utf8"))).toBe(
                "嵌套仓库内容\n",
              )
              const repo = yield* gitdir
              const tracked = yield* Effect.promise(() =>
                $`git --git-dir=${repo} ls-tree -r --name-only ${second}`.text(),
              )
              expect(tracked).not.toContain("huge.bin")
              expect(tracked).not.toContain("generated.txt")
              expect(tracked).not.toContain("nested")
            }
          }).pipe(provideInstance(dir)),
        )
      }),
    { timeout: 30_000 },
  )
}
