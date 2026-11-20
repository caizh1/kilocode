import { expect, mock, test } from "bun:test"
import { tmpdir } from "../fixture/fixture"
import type { Binding, Run } from "@opencode-ai/core/chipmate/pr-autopilot/types"

async function scenario() {
  const answers: { summary: string; valid?: boolean; disposition?: "change" | "satisfied" }[] = []
  const observed: string[][] = []
  await using project = await tmpdir({ git: true })
  const git = async (...args: string[]) => {
    const child = Bun.spawn(["git", ...args], { cwd: project.path, stdout: "pipe", stderr: "pipe" })
    const [code, text, error] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ])
    if (code) throw new Error(error)
    return text.trim()
  }
  await Bun.write(`${project.path}/value.c`, "int value(void) { return 0; }\n")
  await Bun.write(`${project.path}/title.rst`, "=======\n共同祖先\n=======\n")
  await Bun.write(`${project.path}/removed.c`, "int removed;\n")
  await git("add", ".")
  await git("commit", "-m", "共同祖先")
  const ancestor = await git("rev-parse", "HEAD")
  await Bun.write(`${project.path}/value.c`, "int value(void) { return 2; }\n")
  await Bun.write(`${project.path}/title.rst`, "=======\n源分支\n=======\n")
  await git("commit", "-am", "源分支")
  const head = await git("rev-parse", "HEAD")
  await git("checkout", "--detach", ancestor)
  await Bun.write(`${project.path}/value.c`, "int value(void) { return 3; }\n")
  await Bun.write(`${project.path}/title.rst`, "=======\n目标分支\n=======\n")
  await git("rm", "removed.c")
  await git("commit", "-am", "目标分支")
  const base = await git("rev-parse", "HEAD")
  await git("checkout", "--detach", head)
  await mock.module("../../src/chipmate/pr-autopilot/worker", () => ({
    worker: async (
      _cwd: string,
      _title: string,
      evidence: { files: string[] },
      _signal: AbortSignal,
      started: (id: string) => Promise<unknown>,
    ) => {
      observed.push(evidence.files)
      await started("原维护会话")
      const answer = answers.shift()
      if (!answer) throw new Error("不应再次调用模型")
      await Bun.write(`${project.path}/value.c`, "int value(void) { return 2; }\n")
      await Bun.write(`${project.path}/title.rst`, "=======\n合并结果\n=======\n")
      await git("add", "value.c", "title.rst")
      return {
        disposition: answer.disposition ?? "change",
        summary: answer.summary,
        citations: answer.valid
          ? [
              {
                key: "conflict",
                commit: head.slice(0, 8),
                path: "value.c",
                start: 1,
                end: 1,
                quote: "int value(void) { return 2; }",
              },
            ]
          : [{ key: "conflict", commit: head, path: "value.c", start: 1, end: 1, quote: "错误的引用" }],
      }
    },
  }))
  const { candidate } = await import("../../src/chipmate/pr-autopilot/candidate")
  const binding = {
    id: "绑定",
    snapshot: {
      head: { sha: head },
      base: { sha: base },
      feedback: [],
      checks: [],
      mergeAllowed: true,
      writable: true,
    },
    target: { number: 1 },
    policy: {
      checks: [],
      paths: ["value.c", "title.rst", "removed.c"],
      merge: true,
      mode: "candidate",
    },
    runs: [],
  } as unknown as Binding
  const run = { id: "轮次", kind: "conflict", workspace: project.path, head, base, status: "running" } as Run
  answers.push(
    { summary: "先解决再纠正引用" },
    { summary: "文件与源分支一致，认为无需提交", valid: true, disposition: "satisfied" },
    { summary: "保留源分支行为并核对两侧", valid: true },
  )
  const updates: Partial<Run>[] = []
  const result = await candidate(binding, run, "测试凭证", AbortSignal.timeout(15000), async (patch) => {
    updates.push(patch)
  })
  expect(observed.map((files) => [...files].sort())).toEqual([
    ["title.rst", "value.c"],
    ["title.rst", "value.c"],
    ["title.rst", "value.c"],
  ])
  expect(updates.some((patch) => patch.conflictFiles?.includes("value.c"))).toBe(true)
  expect(await git("ls-tree", "--name-only", result.commit!, "removed.c")).toBe("")
  expect(result.status).toBe("approval")
  expect(result.checks).toEqual([])
  expect(updates.findLast((patch) => patch.citations?.length)?.citations?.[0].commit).toBe(head)
  expect(result.summary).toBe("保留源分支行为并核对两侧")
  expect((await git("show", "-s", "--format=%P", result.commit!)).split(" ")).toEqual([head, base])
}

if (process.env.CHIPMATE_CONFLICT_CASE === "1") test("冲突暂存后引用纠正仍继续原会话", scenario)
else
  test("冲突暂存后引用纠正仍继续原会话", async () => {
    const child = Bun.spawn([process.execPath, "test", import.meta.filename], {
      env: { ...process.env, CHIPMATE_CONFLICT_CASE: "1" },
      stdout: "pipe",
      stderr: "pipe",
    })
    const [code, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ])
    expect({ code, output: stdout + stderr }).toMatchObject({ code: 0 })
  }, 20000)
