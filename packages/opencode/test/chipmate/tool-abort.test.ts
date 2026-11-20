import { expect, test } from "bun:test"
import { Effect, Exit } from "effect"
import { interruptOnAbort } from "../../src/chipmate/tool/abort"

test("取消信号中断独立的交互等待并等候清理完成", async () => {
  const controller = new AbortController()
  const entered = Promise.withResolvers<void>()
  const released = Promise.withResolvers<void>()
  const cleaning = Promise.withResolvers<void>()
  const work = Effect.acquireUseRelease(
    Effect.sync(() => entered.resolve()),
    () => Effect.never,
    () =>
      Effect.promise(async () => {
        cleaning.resolve()
        await released.promise
      }),
  ).pipe(interruptOnAbort(controller.signal))
  let settled = false
  const pending = Effect.runPromiseExit(work).then((exit) => {
    settled = true
    return exit
  })
  await entered.promise
  controller.abort()
  await cleaning.promise
  expect(settled).toBe(false)
  released.resolve()
  expect(Exit.isFailure(await pending)).toBe(true)
})

test("已取消时不启动交互；成功和失败移除取消监听", async () => {
  let started = false
  const work = Effect.sync(() => {
    started = true
  })
  const cancelled = await Effect.runPromiseExit(work.pipe(interruptOnAbort(AbortSignal.abort())))
  expect(Exit.isFailure(cancelled)).toBe(true)
  expect(started).toBe(false)
  for (const failure of [false, true]) {
    const controller = new AbortController()
    let listeners = 0
    const add = controller.signal.addEventListener.bind(controller.signal)
    const remove = controller.signal.removeEventListener.bind(controller.signal)
    controller.signal.addEventListener = ((...args: Parameters<typeof add>) => {
      listeners++
      add(...args)
    }) as typeof add
    controller.signal.removeEventListener = ((...args: Parameters<typeof remove>) => {
      listeners--
      remove(...args)
    }) as typeof remove
    const result = await Effect.runPromiseExit(
      Effect.promise(() => Promise.resolve(7)).pipe(
        Effect.flatMap((value) => (failure ? Effect.fail("预期失败") : Effect.succeed(value))),
        interruptOnAbort(controller.signal),
      ),
    )
    expect(Exit.isFailure(result)).toBe(failure)
    expect(listeners).toBe(0)
    controller.abort()
  }
})
