import { expect, test } from "bun:test"
import { tmpdir } from "../fixture/fixture"
import { difference, fingerprint, output, verify } from "../../src/chipmate/pr-autopilot/workspace"
import type { Binding } from "@opencode-ai/core/chipmate/pr-autopilot/types"
import { policy } from "../../src/chipmate/pr-autopilot/schema"

test("仓库 CI 自主验证允许不配置附加命令，仍要求修改范围", () => {
  const input = {
    mode: "candidate",
    reviewers: [],
    paths: ["src"],
    checks: [],
    merge: false,
    rerun: false,
    daily: 8,
    minutes: 30,
  }
  expect(policy.parse(input).checks).toEqual([])
  expect(policy.safeParse({ ...input, paths: [] }).success).toBe(false)
})

test("完整差异超过旧上限仍可生成预览且检查末尾风险", async () => {
  await using project = await tmpdir({ git: true })
  const signal = AbortSignal.timeout(20000)
  await Bun.write(`${project.path}/large.c`, "int old_value;\n".repeat(30000))
  await output(project.path, ["add", "."], signal)
  await output(project.path, ["commit", "-m", "大差异基线"], signal)
  const head = await output(project.path, ["rev-parse", "HEAD"], signal)
  await Bun.write(`${project.path}/large.c`, "int new_value;\n".repeat(30000) + "volatile int hardware;\n")
  await output(project.path, ["commit", "-am", "大差异修改"], signal)
  const commit = await output(project.path, ["rev-parse", "HEAD"], signal)
  const result = await difference(project.path, head, commit, signal)
  expect(result.diffBytes).toBeGreaterThan(256 * 1024)
  expect(result.diff.length).toBeLessThanOrEqual(80000)
  expect(result.diffTruncated).toBe(true)
  expect(result.behaviorRisk).toBe(true)
})

test("验证代码树保留合并新增和暂存删除，忽略未跟踪构建产物", async () => {
  await using project = await tmpdir({ git: true })
  const signal = AbortSignal.timeout(20000)
  await Bun.write(`${project.path}/removed.c`, "int removed;\n")
  await output(project.path, ["add", "."], signal)
  await output(project.path, ["commit", "-m", "合并基线"], signal)
  await Bun.write(`${project.path}/added.c`, "int added;\n")
  await output(project.path, ["add", "added.c"], signal)
  await output(project.path, ["rm", "removed.c"], signal)
  const expected = await fingerprint(project.path, signal)
  await Bun.write(`${project.path}/build.log`, "构建日志\n")
  expect(await fingerprint(project.path, signal, true)).toBe(expected)
  await output(project.path, ["commit", "-m", "合并候选"], signal)
  expect(await fingerprint(project.path, signal, true)).toBe(
    await output(project.path, ["rev-parse", "HEAD^{tree}"], signal),
  )
})

test("模型自行验证后仍执行必跑检查，拒绝失败检查及候选版本变化", async () => {
  await using project = await tmpdir({ git: true })
  const signal = AbortSignal.timeout(20000)
  await Bun.write(`${project.path}/value.c`, "int value;\n")
  await output(project.path, ["add", "."], signal)
  await output(project.path, ["commit", "-m", "固定候选"], signal)
  const commit = await output(project.path, ["rev-parse", "HEAD"], signal)
  const binding = { policy: { checks: [["git", "diff", "--check"]] } } as unknown as Binding
  expect(await verify(binding, project.path, commit, signal)).toHaveLength(1)
  binding.policy.checks = []
  expect(await verify(binding, project.path, commit, signal)).toEqual([])
  await Bun.write(`${project.path}/value.c`, "int changed;\n")
  await expect(verify(binding, project.path, commit, signal)).rejects.toThrow("候选不一致")
  await Bun.write(`${project.path}/value.c`, "int value;\n")
  binding.policy.checks = [["git", "rev-parse", "--verify", "missing-ref"]]
  await expect(verify(binding, project.path, commit, signal)).rejects.toThrow("验证失败")
  binding.policy.checks = [["git", "diff", "--check"]]
  await Bun.write(`${project.path}/value.c`, "int changed;\n")
  await expect(verify(binding, project.path, commit, signal)).rejects.toThrow("候选不一致")
})
