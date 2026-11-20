import { AppNodeBuilder } from "@opencode-ai/core/effect/app-node-builder"
import { EffectFlock } from "@opencode-ai/core/util/effect-flock"
import { Effect } from "effect"
import { Database } from "@opencode-ai/core/database/database"
import type { Binding, Check } from "@opencode-ai/core/chipmate/pr-autopilot/types"
import { makeStore as makePrStore } from "../../src/chipmate/pr-autopilot/store"
import { makeStore as makeSchedulerStore } from "../../src/chipmate/scheduler/store"
import { afterAll, expect, test } from "bun:test"
import { Config } from "../../src/config/config"
import { Instruction } from "../../src/session/instruction"
import { AppLayer, AppRuntime } from "../../src/effect/app-runtime"
import { attach } from "../../src/effect/run-service"
import { provide } from "../../src/chipmate/instance"
import { randomUUID } from "node:crypto"
import { Server } from "../../src/server/server"
import { disposeTestRuntime, tmpdir } from "../fixture/fixture"
import { targetFromURL } from "../../src/chipmate/pr-autopilot/forge"
import { createFile, file } from "../../src/chipmate/pr-autopilot/workspace"
import { maintenanceDirectory } from "../../src/chipmate/pr-autopilot/workspace-path"
import { makeRuntime } from "../../src/chipmate/pr-autopilot/runtime"
import { schedulerScope } from "../../src/chipmate/scheduler/context"
import { output } from "../../src/chipmate/pr-autopilot/workspace"
import { attribute, newest, workflowPath } from "../../src/chipmate/pr-autopilot/ci"
import { feedback, linesIn, references, reviewWork } from "../../src/chipmate/pr-autopilot/review"
import path from "node:path"
import { link, rm, symlink } from "node:fs/promises"

afterAll(disposeTestRuntime)

test("大补丁通过真实持久化状态分页读取，重建运行时后继续导出并拒绝旧版本", async () => {
  await using project = await tmpdir({ git: true })
  const signal = AbortSignal.timeout(15000)
  await Bun.write(path.join(project.path, "large.c"), "/* 基线 */\n")
  await output(project.path, ["add", "."], signal)
  await output(project.path, ["commit", "-m", "分页基线"], signal)
  const head = await output(project.path, ["rev-parse", "HEAD"], signal)
  await Bun.write(path.join(project.path, "large.c"), "/* 中文长差异，验证字符边界 */\n".repeat(20000))
  await output(project.path, ["commit", "-am", "分页候选"], signal)
  const commit = await output(project.path, ["rev-parse", "HEAD"], signal)
  const profile = "c".repeat(64)
  const binding = {
    id: randomUUID(),
    directory: project.path,
    version: 1,
    device: randomUUID(),
    operations: [],
    runs: [{ id: randomUUID(), head, commit, workspace: project.path }],
  } as unknown as Binding
  await provide({
    directory: project.path,
    fn: () =>
      Effect.runPromise(
        attach(
          Effect.gen(function* () {
            const store = yield* makePrStore
            yield* store.insert(schedulerScope(profile, project.path), binding.id, binding)
            const first = yield* makeRuntime
            const restored = yield* makeRuntime
            yield* Effect.promise(async () => {
              let runtime = first
              const read = (op: "diff" | "export", offset?: number, version = 1) =>
                runtime.handle({
                  op,
                  profile,
                  client: randomUUID(),
                  device: binding.device,
                  id: binding.id,
                  run: binding.runs[0].id,
                  version,
                  offset,
                })
              const chunks: Buffer[] = []
              let offset = 0
              for (;;) {
                const page = await read("diff", offset)
                const bytes = Buffer.from(page.patch!, "base64")
                expect(() => new TextDecoder("utf-8", { fatal: true }).decode(bytes)).not.toThrow()
                chunks.push(bytes)
                offset = page.offset!
                runtime = restored
                if (offset === page.size) break
              }
              const exported = await read("export")
              expect(Buffer.concat(chunks).toString()).toBe(exported.patch!)
              expect(offset).toBeGreaterThan(256 * 1024)
              await expect(read("diff", 0, 0)).rejects.toThrow("版本已变化")
            })
          }),
        ).pipe(Effect.provide(AppLayer), Effect.provide(AppNodeBuilder.build(EffectFlock.node))),
      ),
  })
}, 20000)

test("批准入口接受已核验的空附加检查，仍拒绝未核验和过期候选", async () => {
  await using project = await tmpdir({ git: true })
  const profile = "d".repeat(64)
  const snapshot = {
    state: "open",
    repository: 1,
    actorID: 2,
    writable: true,
    head: { repository: 1, ref: "feature", sha: "源提交" },
    base: { repository: 1, ref: "main", sha: "目标提交" },
    feedback: [],
  } as unknown as Binding["snapshot"]
  const { digest } = await import("../../src/chipmate/pr-autopilot/forge")
  const binding = {
    id: randomUUID(),
    directory: project.path,
    version: 1,
    device: randomUUID(),
    status: "active",
    operations: [],
    policy: { mode: "candidate", checks: [] },
    policyVersion: 1,
    snapshot,
    runs: [
      {
        id: randomUUID(),
        status: "approval",
        kind: "ci",
        head: snapshot.head.sha,
        base: snapshot.base.sha,
        policyVersion: 1,
        identity: digest([
          snapshot.repository,
          snapshot.actorID,
          snapshot.head.repository,
          snapshot.head.ref,
          snapshot.base.repository,
          snapshot.base.ref,
        ]),
        commit: "候选提交",
        checks: [],
      },
    ],
  } as unknown as Binding
  await provide({
    directory: project.path,
    fn: () =>
      Effect.runPromise(
        attach(
          Effect.gen(function* () {
            const store = yield* makePrStore
            const scope = schedulerScope(profile, project.path)
            yield* store.insert(scope, binding.id, binding)
            const runtime = yield* makeRuntime
            yield* Effect.promise(async () => {
              const request = {
                op: "approve" as const,
                profile,
                client: randomUUID(),
                device: binding.device,
                id: binding.id,
                run: binding.runs[0].id,
              }
              const result = await runtime.handle({ ...request, version: 1, key: randomUUID() })
              expect(result.bindings[0].runs[0].status).toBe("publishing")
              await expect(runtime.handle({ ...request, version: 1, key: randomUUID() })).rejects.toThrow("状态已更新")
            })
            const changed = yield* store.change(scope, binding.id, (value) => ({
              ...value,
              runs: value.runs.map((run) => ({ ...run, status: "approval", checks: undefined })),
            }))
            yield* Effect.promise(async () => {
              await expect(
                runtime.handle({
                  op: "approve",
                  profile,
                  client: randomUUID(),
                  device: binding.device,
                  id: binding.id,
                  run: binding.runs[0].id,
                  version: changed.version,
                  key: randomUUID(),
                }),
              ).rejects.toThrow("候选已变化")
            })
          }),
        ).pipe(Effect.provide(AppLayer), Effect.provide(AppNodeBuilder.build(EffectFlock.node))),
      ),
  })
}, 20000)

test("PR 工作区中的配置文件与指令不会覆盖宿主的模型配置", async () => {
  const directory = maintenanceDirectory(randomUUID())
  const marker = "来自候选分支的指令不应进入系统提示"
  await using project = await tmpdir({ git: true })
  const resolve = (directory: string) =>
    provide({
      directory,
      fn: () =>
        AppRuntime.runPromise(
          Effect.gen(function* () {
            const config = yield* Config.Service
            const instruction = yield* Instruction.Service
            return { model: (yield* config.get()).model, instructions: yield* instruction.system() }
          }),
        ),
    })
  try {
    for (const pathRoot of [directory, project.path]) {
      for (const file of ["chipmate.json", ".chipmate/chipmate.json"]) {
        await Bun.write(path.join(pathRoot, file), JSON.stringify({ model: "forbidden-test/branch-model" }))
      }
      await Bun.write(path.join(pathRoot, "AGENTS.md"), marker)
    }
    const result = await resolve(directory)
    expect(result.model).not.toBe("forbidden-test/branch-model")
    expect(result.instructions.join("\n")).not.toContain(marker)
    expect((await resolve(project.path)).instructions.join("\n")).toContain(marker)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}, 15000)

test("普通讨论和 CI 日志的行号只绑定到匹配的证据文件", () => {
  expect(linesIn("请查看 ./src/file.c:173\nsrc/file.c:182:4: error\nother/file.c:23", "src/file.c")).toEqual([173, 182])
  expect(linesIn("src/file.c:12345678", "src/file.c")).toEqual([])
})

test("CI 归因要求当前工作流、相同矩阵作业与可比日志", () => {
  const workflow = ".gitea/workflows/verify.yml"
  const head: Check = {
    id: 8,
    name: workflow,
    workflow,
    attempt: 1,
    status: "failure",
    jobs: [
      { id: 1, name: "verify (gcc)", status: "failure", log: "2026-11-14T01:20:00.000Z error: assertion expected 4" },
    ],
  }
  const base: Check = {
    id: 3,
    name: workflow,
    workflow,
    attempt: 2,
    status: "success",
    jobs: [{ id: 2, name: "verify (gcc)", status: "success" }],
  }
  expect(workflowPath(workflow + "@refs/heads/main")).toBe(workflow)
  expect(workflowPath(".gitea/workflows/../../verify.yml")).toBeUndefined()
  expect(newest([head, { ...head, name: workflow + "@refs/heads/main", id: 12 }]).map((check) => check.id)).toEqual([
    12,
  ])
  expect(attribute(head, base, true)).toMatchObject({ kind: "regression", baseRun: 3, baseAttempt: 2 })
  expect(attribute(head, undefined, false).kind).toBe("unknown")
  expect(attribute(head, base, false).kind).toBe("unknown")
  expect(attribute(head, { ...base, jobs: [{ ...base.jobs[0], name: "verify (clang)" }] }, true).kind).toBe("unknown")
  expect(attribute(head, { ...base, status: "failure", jobs: head.jobs }, true).kind).toBe("inherited")
  expect(attribute({ ...head, jobs: [{ ...head.jobs[0], log: "##[error]exit status 1" }] }, base, true).kind).toBe(
    "unknown",
  )
  const offline = { ...head.jobs[0], id: 4, log: "Runner is offline" }
  expect(attribute({ ...head, jobs: [offline] }, undefined, false).kind).toBe("infrastructure")
  expect(attribute({ ...head, jobs: [offline, ...head.jobs] }, undefined, false).kind).toBe("unknown")
  expect(
    attribute(
      { ...head, jobs: [{ ...offline, log: "Runner is offline\nerror: assertion expected 4" }] },
      undefined,
      false,
    ).kind,
  ).toBe("unknown")
})

test("PR 管理入口即使在无全局密码的服务上也要求认证", async () => {
  await using project = await tmpdir({ git: true })
  const window = randomUUID()
  const result = await Server.Default().app.request("/pr-autopilot/command", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-chipmate-directory": project.path,
      "x-chipmate-client-id": window,
    },
    body: JSON.stringify({ op: "list", client: window, device: randomUUID(), profile: "a".repeat(64) }),
  })
  expect(result.status).toBe(401)
})

test("Gitea 链接不接受携带凭证或指向明文远端的地址", () => {
  expect(targetFromURL("https://forge.example.test/team/repo/pulls/5").number).toBe(5)
  expect(targetFromURL("http://127.0.0.1:3000/team/repo", true).repo).toBe("repo")
  expect(() => targetFromURL("https://bot:secret@forge.example.test/team/repo/pulls/5")).toThrow()
  expect(() => targetFromURL("http://forge.example.test/team/repo/pulls/5")).toThrow()
})

test("候选输入阻挡绝对路径、跳出工作区及符号链接和硬链接", async () => {
  await using worktree = await tmpdir()
  await using external = await tmpdir()
  const sensitive = path.join(external.path, "outside.txt")
  await Bun.write(sensitive, "外部文件")
  await Bun.write(path.join(worktree.path, "valid.txt"), "正常文件")
  await symlink(sensitive, path.join(worktree.path, "symbol.txt"))
  await link(sensitive, path.join(worktree.path, "hard.txt"))
  expect((await file(worktree.path, "valid.txt")).text).toBe("正常文件")
  for (const invalid of [sensitive, "../outside.txt", "symbol.txt", "hard.txt", ".git/config"]) {
    await expect(file(worktree.path, invalid)).rejects.toThrow()
  }
}, 10000)

test("PR 执行和普通定时任务共享同一 SQLite 额度，取消 PR 后普通任务继续领取", async () => {
  await using project = await tmpdir()
  const scope = { directory: project.path, key: "测试项目" }
  await Effect.runPromise(
    Effect.gen(function* () {
      const { db } = yield* Database.Service
      const pr = yield* makePrStore
      const schedule = makeSchedulerStore(db)
      const binding: Binding = {
        id: "pr-测试",
        directory: project.path,
        target: { origin: "https://gitea.example.test", owner: "team", repo: "repo", number: 1 },
        snapshot: {
          title: "待维护",
          url: "https://gitea.example.test/team/repo/pulls/1",
          state: "open",
          repository: 1,
          head: { owner: "team", repo: "repo", repository: 1, ref: "work", sha: "a".repeat(40) },
          base: { owner: "team", repo: "repo", repository: 1, ref: "main", sha: "b".repeat(40) },
          version: "1.26.4",
          actor: "tester",
          actorID: 1,
          writable: true,
          mergeAllowed: true,
          conflict: "no",
          feedback: [],
          checks: [],
          ci: "supported",
          at: Date.now(),
        },
        policy: {
          mode: "observe",
          reviewers: [],
          paths: [],
          checks: [],
          merge: false,
          rerun: false,
          daily: 8,
          minutes: 30,
        },
        policyVersion: 1,
        version: 1,
        status: "active",
        device: "执行端",
        nextAt: 0,
        changedAt: Date.now(),
        runs: [],
        operations: [],
        processed: [],
      }
      const original = {
        key: "line:1",
        revision: "旧反馈",
        author: "reviewer",
        body: "修正边界",
        resolved: false,
        review: 8,
      }
      const peer = { ...original, key: "line:2", revision: "并列反馈", body: "补充测试" }
      binding.snapshot.feedback = [original, { ...peer, key: "line:3", revision: "其他反馈", review: 9 }, peer]
      binding.policy.reviewers = ["reviewer"]
      const group = reviewWork(binding)!
      expect(group.feedbackRefs?.map(({ key }) => key)).toEqual(["line:1", "line:2", "line:3"])
      expect(
        feedback({ ...binding.snapshot, feedback: [{ ...original, revision: "新反馈" }, peer] }, original),
      ).toBeUndefined()
      expect(references({ ...group, feedback: original.key })).toEqual(group.feedbackRefs!)
      yield* Effect.promise(async () => {
        binding.policy.paths = ["new-test.txt"]
        await createFile(binding, project.path, { path: "new-test.txt", text: "新测试" })
        await expect(createFile(binding, project.path, { path: "new-test.txt", text: "覆盖" })).rejects.toThrow()
        await expect(createFile(binding, project.path, { path: "outside.txt", text: "禁止" })).rejects.toThrow()
        expect((await file(project.path, "new-test.txt")).text).toBe("新测试")
      })
      yield* pr.insert(scope, "测试 PR", binding)
      expect(yield* pr.claim(scope, binding.id, "PR 租约", binding.device)).toBeDefined()
      expect(yield* pr.model(scope, binding.id, "PR 租约")).toBe(true)
      expect(yield* pr.claim(scope, binding.id, "另一个持有者", binding.device)).toBeUndefined()
      const peers = yield* Effect.forEach(["项目一", "项目二"], (directory) =>
        Effect.gen(function* () {
          const target = { ...scope, directory }
          const task = yield* schedule.command(target, {
            action: "create",
            key: directory,
            definition: {
              name: "普通任务",
              prompt: "报告结果",
              timezone: "UTC",
              schedule: { kind: "interval", minutes: 10, anchor: new Date().toISOString() },
              agent: "ask",
              model: { providerID: "test", modelID: "test" },
              timeoutMinutes: 1,
            },
          })
          yield* schedule.command(target, { action: "run_now", taskID: task.id, key: directory + "运行" })
          return target
        }),
      )
      expect(yield* schedule.tick(peers[0], "窗口一")).toHaveLength(1)
      expect(yield* schedule.tick(peers[1], "窗口二")).toHaveLength(0)
      yield* pr.release(binding.id, "PR 租约")
      expect(yield* pr.claim(scope, binding.id, "新 PR 租约", binding.device)).toBeDefined()
      expect(yield* pr.model(scope, binding.id, "新 PR 租约")).toBe(false)
      yield* pr.release(binding.id, "新 PR 租约")
      expect((yield* schedule.tasks(peers[0]))[0]?.name).toBe("普通任务")
      yield* pr.change(scope, binding.id, (value) => ({
        ...value,
        status: "paused",
        runs: [
          {
            ...group,
            id: "待核对的维护轮次",
            head: value.snapshot.head.sha,
            base: value.snapshot.base.sha,
            policyVersion: value.policyVersion,
            identity: "已核对的远端身份",
            at: Date.now(),
            status: "uncertain",
            push: "uncertain",
          },
        ],
      }))
      expect(yield* pr.claim(scope, binding.id, "恢复租约", binding.device)).toMatchObject({ status: "paused" })
      expect(yield* pr.renew(binding.id, "恢复租约")).toBe(true)
      expect(yield* pr.renew(binding.id, "恢复租约", true)).toBe(false)
      expect(yield* pr.model(scope, binding.id, "恢复租约")).toBe(false)
      expect(yield* schedule.tick(peers[1], "窗口二")).toHaveLength(1)
    }).pipe(Effect.provide(Database.layerFromPath(path.join(project.path, "test.db")))),
  )
})
