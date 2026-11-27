import { expect, mock, test } from "bun:test"
import { mkdir } from "node:fs/promises"
import { tmpdir } from "../fixture/fixture"
import type { Binding, Run } from "@opencode-ai/core/chipmate/pr-autopilot/types"

async function scenario() {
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
  await mkdir(`${project.path}/unrelated`)
  await Promise.all(
    Array.from({ length: 5000 }, (_, index) =>
      Bun.write(`${project.path}/unrelated/entry-${index}.c`, "int unrelated;\n"),
    ),
  )
  await Bun.write(`${project.path}/value.c`, "int value(void) { return 0; }\n")
  await Bun.write(`${project.path}/large.c`, "/* padding */\n".repeat(25000) + "\nint tail = 1;\n")
  await git("add", ".")
  await git("commit", "-m", "大型仓库基线")
  const base = await git("rev-parse", "HEAD")
  await Bun.write(`${project.path}/value.c`, "int value(void) { return 1; }\n")
  await git("commit", "-am", "待修复提交")
  const head = await git("rev-parse", "HEAD")
  const { committedLines } = await import("../../src/chipmate/pr-autopilot/workspace")
  expect(await committedLines(project.path, `${head}:large.c`, 25001, 25002, AbortSignal.timeout(10000))).toBe(
    "\nint tail = 1;",
  )
  expect((await git("ls-files", "--stage")).length).toBeGreaterThan(256 * 1024)
  let calls = 0
  await mock.module("../../src/chipmate/pr-autopilot/worker", () => ({
    worker: async () => {
      calls++
      await Bun.write(`${project.path}/value.c`, "int value(void) { return 2; }\n")
      await Bun.write(`${project.path}/tests/value.py`, "assert 2 > 1\n")
      await git("add", "value.c", "tests/value.py")
      return {
        disposition: "change",
        summary: "修复单个文件",
      }
    },
  }))
  const { candidate } = await import("../../src/chipmate/pr-autopilot/candidate")
  const binding = {
    id: "绑定",
    snapshot: { head: { sha: head }, base: { sha: base }, feedback: [], checks: [], writable: true },
    target: { number: 1 },
    policy: { checks: [["git", "diff", "--check"]], paths: ["value.c", "tests"], mode: "candidate" },
    runs: [],
  } as unknown as Binding
  const run = { id: "轮次", kind: "ci", workspace: project.path, head, base, status: "running" } as Run
  let stored = run
  await expect(
    candidate(binding, run, "测试凭证", AbortSignal.timeout(15000), async (patch) => {
      stored = { ...stored, ...patch }
      if (patch.phase === "validating") throw new Error("模拟冻结后进程中断")
    }),
  ).rejects.toThrow("模拟冻结后进程中断")
  expect(stored.commit).toBeDefined()
  expect(stored.tree).toBeDefined()
  stored.verificationMissing = "升级前缺少反例验证记录"
  const result = await candidate(binding, stored, "测试凭证", AbortSignal.timeout(15000), async () => {})
  expect(calls).toBe(1)
  expect(result.verification).toBeUndefined()
  expect(result.status).toBe("approval")
  expect(result.files).toEqual(["tests/value.py", "value.c"])
  expect(result.validationRequired).toBe(true)
  expect(await git("show", `${result.commit}:value.c`)).toContain("return 2")
}

if (process.env.CHIPMATE_LARGE_INDEX_CASE === "1") test("大型仓库只校验候选涉及的索引条目", scenario, 15000)
else
  test("大型仓库只校验候选涉及的索引条目", async () => {
    const child = Bun.spawn([process.execPath, "test", import.meta.filename], {
      env: { ...process.env, CHIPMATE_LARGE_INDEX_CASE: "1" },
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
