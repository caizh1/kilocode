import { expect, test } from "bun:test"
import { Cause, Deferred, Effect, Exit, Fiber, Scope } from "effect"
import { EffectFlock } from "@opencode-ai/core/util/effect-flock"
import { Global } from "@opencode-ai/core/global"
import { AppNodeBuilder } from "@opencode-ai/core/effect/app-node-builder"
import { Runner } from "../../src/effect/runner"
import { tmpdir } from "../fixture/fixture"

test("等待文件锁时停止会及时结束，且不会释放其他任务持有的锁", async () => {
  await using directory = await tmpdir()
  const runtime = AppNodeBuilder.build(EffectFlock.node, [
    [
      Global.node,
      Global.layerWith({
        home: directory.path,
        data: directory.path,
        cache: directory.path,
        config: directory.path,
        state: directory.path,
        bin: directory.path,
        log: directory.path,
      }),
    ],
  ])
  await Effect.runPromise(
    Effect.gen(function* () {
      const lock = yield* EffectFlock.Service
      const ready = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      const holder = yield* lock
        .withLock(Deferred.succeed(ready, undefined).pipe(Effect.andThen(Deferred.await(release))), "恢复回归")
        .pipe(Effect.forkChild)
      yield* Deferred.await(ready)
      const waiter = yield* lock.withLock(Effect.die("取消后不得进入临界区"), "恢复回归").pipe(Effect.forkChild)
      // 持锁任务已就绪；给等待者一个实际竞争窗口，再验证取消的完成时限。
      yield* Effect.sleep("100 millis")
      yield* Fiber.interrupt(waiter).pipe(Effect.forkChild)
      const stopped = yield* Fiber.await(waiter).pipe(Effect.timeoutOption("500 millis"))
      yield* Deferred.succeed(release, undefined)
      yield* Fiber.await(holder)
      yield* Fiber.await(waiter)
      expect(stopped._tag).toBe("Some")
      if (stopped._tag === "Some")
        expect(Exit.isFailure(stopped.value) && Cause.hasInterruptsOnly(stopped.value.cause)).toBe(true)
      yield* lock.withLock(Effect.void, "恢复回归")
    }).pipe(Effect.scoped, Effect.provide(runtime)),
  )
}, 10_000)

test("结束状态通知失败仍结算原任务，下一条请求可以运行", async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      const scope = yield* Scope.Scope
      const runner = Runner.make<string>(scope, { onIdle: Effect.die("状态通知失败") })
      const fiber = yield* runner.ensureRunning(Effect.succeed("第一条完成")).pipe(Effect.forkChild)
      const result = yield* Fiber.await(fiber).pipe(Effect.timeoutOption("500 millis"))
      // 旧实现卡在 done 上；先取消以保证反例测试本身不会留下等待。
      yield* Fiber.interrupt(fiber).pipe(Effect.forkChild)
      expect(result._tag).toBe("Some")
      expect(runner.busy).toBe(false)
      expect(yield* runner.ensureRunning(Effect.succeed("第二条完成"))).toBe("第二条完成")
    }).pipe(Effect.scoped),
  )
})
