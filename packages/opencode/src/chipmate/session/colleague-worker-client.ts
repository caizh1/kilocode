import { Effect } from "effect"
import type { Progress } from "./colleague-snapshot"
import type { WorkerEvent, WorkerInput } from "./colleague-snapshot-worker"

declare const CHIPMATE_COLLEAGUE_WORKER_PATH: string

export function runColleagueWorker<T>(input: WorkerInput, progress?: Progress) {
  return Effect.tryPromise({
    try: (signal) => new Promise<T>((resolve, reject) => {
      signal.throwIfAborted()
      const target = typeof CHIPMATE_COLLEAGUE_WORKER_PATH === "undefined"
        ? new URL("./colleague-snapshot-worker.ts", import.meta.url)
        : CHIPMATE_COLLEAGUE_WORKER_PATH
      const worker = new Worker(target)
      const stop = () => {
        signal.removeEventListener("abort", abort)
        worker.terminate()
      }
      const abort = () => {
        stop()
        reject(signal.reason)
      }
      signal.addEventListener("abort", abort, { once: true })
      worker.addEventListener("error", (event) => {
        event.preventDefault()
        stop()
        reject(new Error(event.message || "读取分享快照失败"))
      })
      worker.addEventListener("message", ({ data }: MessageEvent<WorkerEvent>) => {
        if ("bytes" in data) return progress?.(data.bytes)
        stop()
        if ("result" in data) resolve(data.result as T)
        else reject(new Error(data.error))
      })
      try {
        worker.postMessage(input)
      } catch (error) {
        stop()
        reject(error)
      }
    }),
    catch: (cause) => new Error("读取分享记录失败", { cause }),
  })
}
