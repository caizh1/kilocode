import { Effect, type Duration } from "effect"
import { ChipMateShutdown } from "./cli/shutdown"

export function boundMcpShutdown<A, E, R>(work: Effect.Effect<A, E, R>, duration: Duration.Input, message: string, fallback: A) {
  if (!ChipMateShutdown.sharedEditorStopping()) return work
  return work.pipe(
    Effect.timeoutOrElse({
      duration,
      orElse: () => Effect.logWarning(message).pipe(Effect.as(fallback)),
    }),
    Effect.interruptible,
  )
}
