import { Effect } from "effect"

/** 把调用方取消信号接回独立 Effect 的交互等待，等待清理后结束。 */
export const interruptOnAbort =
  (signal?: AbortSignal) =>
  <A, E, R>(work: Effect.Effect<A, E, R>) => {
    if (!signal) return work
    const aborted = Effect.callback<never>((resume) => {
      const stop = () => resume(Effect.interrupt)
      if (signal.aborted) stop()
      else signal.addEventListener("abort", stop, { once: true })
      return Effect.sync(() => signal.removeEventListener("abort", stop))
    })
    return Effect.suspend(() =>
      signal.aborted
        ? Effect.interrupt
        : Effect.raceFirst(work.pipe(Effect.interruptible), aborted.pipe(Effect.interruptible)),
    )
  }
