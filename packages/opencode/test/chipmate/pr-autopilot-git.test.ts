import { expect, mock, test } from "bun:test"
import { tmpdir } from "../fixture/fixture"
import { mkdir } from "node:fs/promises"
import { gitState, output, publishReady, push } from "../../src/chipmate/pr-autopilot/workspace"
import type { Binding, Run } from "@opencode-ai/core/chipmate/pr-autopilot/types"

async function scenario() {
  await using project = await tmpdir({ git: true })
  const signal = AbortSignal.timeout(25000)
  const git = (...args: string[]) => output(project.path, args, signal)
  await Bun.write(`${project.path}/value.c`, "int value = 0;\n")
  await git("add", ".")
  await git("commit", "-m", "共同基线")
  const base = await git("rev-parse", "HEAD")
  for (let index = 1; index <= 8; index++) {
    await Bun.write(`${project.path}/part-${index}.c`, `int part_${index} = ${index};\n`)
    await git("add", ".")
    await git("commit", "-m", `补丁 ${index}`)
  }
  const head = await git("rev-parse", "HEAD")
  let calls = 0
  const sessions: unknown[] = []
  await mock.module("../../src/chipmate/pr-autopilot/worker", () => ({
    worker: async (
      _cwd: string,
      _title: string,
      evidence: any,
      _signal: AbortSignal,
      started: (id: string) => Promise<unknown>,
      access: any,
    ) => {
      calls++
      sessions.push(access.session)
      await started("同一维护会话")
      if (calls === 1) {
        // 真实交互式 rebase 停在第一提交。编辑器通过 Git 配置提供。
        await git("-c", "sequence.editor=sed -i.bak '1s/^pick /edit /'", "rebase", "-i", base)
        expect((await gitState(project.path, signal)).operations).toContain("rebase-merge")
        return { disposition: "change", summary: "尚未收尾的模型结果" }
      }
      expect(evidence.resumeReason).toContain("rebase-merge")
      await Bun.write(`${project.path}/part-1.c`, "int part_1 = 10;\n")
      await git("add", "part-1.c")
      await git("-c", "commit.gpgsign=false", "commit", "--amend", "--no-edit")
      await git("-c", "core.editor=true", "rebase", "--continue")
      await Bun.write(`${project.path}/temporary.log`, "保留为未跟踪的诊断文件\n")
      return { disposition: "change", summary: "完整处理八个补丁" }
    },
  }))
  const { candidate } = await import("../../src/chipmate/pr-autopilot/candidate")
  const binding = {
    id: "绑定",
    target: { number: 1 },
    runs: [],
    snapshot: {
      head: { sha: head, repository: 1, ref: "feature" },
      base: { sha: base, repository: 1, ref: "main" },
      checks: [],
      feedback: [],
      writable: true,
    },
    policy: { paths: ["*"], checks: [], mode: "auto", merge: false },
  } as unknown as Binding
  const run = {
    id: "轮次",
    kind: process.env.CHIPMATE_LINEAR_CASE ? "conflict" : "ci",
    head,
    base,
    status: "running",
    workspace: project.path,
  } as Run
  let stored = run
  const result = await candidate(binding, run, "测试凭证", signal, async (patch) => {
    stored = { ...stored, ...patch }
  })
  expect(calls).toBe(2)
  expect(sessions).toEqual([undefined, "同一维护会话"])
  expect(result.historyRewritten).toBe(true)
  expect(result.status).toBe("approval")
  expect(await git("rev-list", "--count", `${base}..${result.commit}`)).toBe("8")
  expect(await git("show", `${result.commit}:part-8.c`)).toContain("part_8 = 8")
  expect(await git("ls-tree", "--name-only", result.commit!, "temporary.log")).toBe("")
  expect((await gitState(project.path, signal)).operations).toEqual([])
  expect(await git("rev-parse", "HEAD")).toBe(result.commit!)
  await publishReady(binding, project.path, result.commit!, signal)
  const recovered = await candidate(
    binding,
    { ...stored, ...result, phase: "validating" },
    "测试凭证",
    signal,
    async () => {},
  )
  expect(calls).toBe(2)
  expect(recovered.commit).toBe(result.commit)
  await mkdir(`${project.path}/team`)
  const remote = `${project.path}/team/repo.git`
  await git("clone", "--bare", project.path, remote)
  await output(remote, ["update-ref", "refs/heads/feature", head], signal)
  binding.target = { origin: `file://${project.path}`, owner: "team", repo: "repo", number: 1 }
  binding.snapshot.head.owner = "team"
  binding.snapshot.head.repo = "repo"
  await push(binding, project.path, result.commit!, "测试凭证", signal)
  expect(await output(remote, ["rev-parse", "refs/heads/feature"], signal)).toBe(result.commit!)
  // 并行人工更新后，预期旧 SHA 的发布必须失败并保留远端提交。
  await output(remote, ["update-ref", "refs/heads/feature", head], signal)
  await Bun.write(`${project.path}/value.c`, "int value = 3;\n")
  await git("commit", "-am", "人工更新")
  const human = await git("rev-parse", "HEAD")
  await output(remote, ["fetch", project.path, human], signal)
  await output(remote, ["update-ref", "refs/heads/feature", human], signal)
  await git("checkout", "--detach", result.commit!)
  await expect(push(binding, project.path, result.commit!, "测试凭证", signal)).rejects.toThrow("远端未确认发布")
  expect(await output(remote, ["rev-parse", "refs/heads/feature"], signal)).toBe(human)
  await git("-c", "sequence.editor=sed -i.bak '1s/^pick /edit /'", "rebase", "-i", base)
  const stopped = await git("rev-parse", "HEAD")
  await expect(publishReady(binding, project.path, stopped, signal)).rejects.toThrow("Git 操作尚未收尾")
  await git("rebase", "--abort")
}

if (process.env.CHIPMATE_GIT_CASE === "1")
  test("rebase 未完回到原会话，保留模型提交、八补丁和未跟踪诊断文件", scenario, 30000)
else
  test("rebase 未完回到原会话，保留模型提交、八补丁和未跟踪诊断文件", async () => {
    const child = Bun.spawn([process.execPath, "test", import.meta.filename], {
      env: { ...process.env, CHIPMATE_GIT_CASE: "1" },
      stdout: "pipe",
      stderr: "pipe",
    })
    const [code, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ])
    expect({ code, output: stdout + stderr }).toMatchObject({ code: 0 })
  }, 35000)
