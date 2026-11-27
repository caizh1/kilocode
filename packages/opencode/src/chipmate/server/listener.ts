import { AppLayer, AppRuntime } from "@/effect/app-runtime"
import { memoMap } from "@opencode-ai/core/effect/memo-map"
import { Effect, Layer, Scope } from "effect"
import { collectColleagueDiffs } from "@/chipmate/session/colleague-diff-reader"

export function build<A, E, R>(layer: Layer.Layer<A, E, R>, scope: Scope.Scope) {
  // Keep listener transport state fresh while AppLayer reuses the process-wide services.
  return Layer.buildWithMemoMap(Layer.fresh(layer).pipe(Layer.provide(AppLayer)), memoMap, scope)
}

export const maintainColleagueDiffs = (scope: Scope.Scope) => Effect.gen(function* () {
  yield* Effect.sleep("30 seconds")
  for (;;) {
    yield* Effect.tryPromise((signal) => AppRuntime.runPromise(collectColleagueDiffs(), { signal })).pipe(
      Effect.catch((error) => Effect.logWarning("分享差异后台回收失败", error)),
    )
    yield* Effect.sleep("15 minutes")
  }
}).pipe(Effect.forkIn(scope))
