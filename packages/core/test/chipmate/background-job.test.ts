import { expect } from "bun:test"
import { BackgroundJob } from "@opencode-ai/core/background-job"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { Deferred, Effect } from "effect"
import * as TestClock from "effect/testing/TestClock"
import { it, testEffect } from "../lib/effect"

it.live("取消一项追加工作时保留原后台作业的结果和后续队列", () =>
  Effect.gen(function* () {
    const jobs = yield* BackgroundJob.Service
    const gate = yield* Deferred.make<void>()
    const job = yield* jobs.start({
      type: "测试",
      run: Deferred.await(gate).pipe(Effect.as("上一轮的结果")),
    })
    expect(yield* jobs.extend({ id: job.id, run: Effect.succeed(undefined) })).toBe(true)
    yield* Deferred.succeed(gate, undefined)
    expect(yield* jobs.wait({ id: job.id })).toMatchObject({
      info: { status: "completed", output: "上一轮的结果" },
    })

    const stopped = yield* jobs.start({ type: "测试", run: Effect.succeed(undefined) })
    expect(yield* jobs.wait({ id: stopped.id })).toMatchObject({ info: { status: "cancelled" } })
  }).pipe(Effect.provide(LayerNode.compile(BackgroundJob.node))),
)

const registry = testEffect(LayerNode.compile(BackgroundJob.node))

registry.live("完成一千个子任务后只保留最近的结果，原完成句柄仍可交付完整内容", () =>
  Effect.gen(function* () {
    const jobs = yield* BackgroundJob.Service
    const running = yield* jobs.startRun({ id: "running", type: "task", run: Effect.never })
    const first = yield* jobs.startRun({ id: "first", type: "task", run: Effect.succeed("最初的结果") })
    expect((yield* first.completion).output).toBe("最初的结果")
    for (let index = 0; index < 999; index++) {
      const run = yield* jobs.startRun({ id: `done-${index}`, type: "task", run: Effect.succeed("完成") })
      yield* run.completion
    }
    expect((yield* jobs.list()).filter((job) => job.status !== "running")).toHaveLength(128)
    expect(yield* jobs.get(first.info.id)).toBeUndefined()
    expect((yield* first.completion).output).toBe("最初的结果")
    const large = "结".repeat(3 * 1024 * 1024)
    const oversized = yield* jobs.startRun({ id: "large", type: "task", run: Effect.succeed(large) })
    expect((yield* oversized.completion).output?.length).toBe(large.length)
    expect(yield* jobs.get(oversized.info.id)).toBeUndefined()
    for (let index = 0; index < 3; index++) {
      const run = yield* jobs.startRun({
        id: `weighted-${index}`,
        type: "task",
        run: Effect.succeed("结".repeat(1024 * 1024)),
      })
      yield* run.completion
    }
    expect(yield* jobs.get("weighted-0")).toBeUndefined()
    expect((yield* jobs.get(running.info.id))?.status).toBe("running")
    yield* running.cancel
  }),
)

registry.effect("空闲工作区也会清除过期结果，重用编号后旧取消句柄不会影响本轮", () =>
  Effect.gen(function* () {
    const jobs = yield* BackgroundJob.Service
    const previous = yield* jobs.startRun({ id: "same", type: "task", run: Effect.succeed("上一轮") })
    yield* previous.completion
    yield* TestClock.adjust("10 minutes")
    expect(yield* jobs.get(previous.info.id)).toBeUndefined()
    const current = yield* jobs.startRun({ id: "same", type: "task", run: Effect.never })
    expect(yield* previous.cancel).toBeUndefined()
    expect((yield* jobs.get(current.info.id))?.status).toBe("running")
    yield* current.cancel
    expect((yield* current.completion).status).toBe("cancelled")
    expect((yield* previous.completion).output).toBe("上一轮")
  }),
)
