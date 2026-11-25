import { Effect } from "effect"
import type { MessageID, SessionID } from "@/session/schema"

type TrackedTask = { abort(): void; running(): Promise<void> | undefined }

function beginTurn() {
  const tasks = new Set<TrackedTask>()
  let stopping = false
  return {
    add(task: TrackedTask) {
      if (stopping) task.abort()
      else tasks.add(task)
    },
    remove(task: TrackedTask) {
      tasks.delete(task)
    },
    stop() {
      stopping = true
      for (const task of tasks) task.abort()
    },
    async settled() {
      await Promise.all([...tasks].map((task) => task.running()))
    },
  }
}

type Turn = ReturnType<typeof beginTurn>
const current = new Map<SessionID, { messageID: MessageID; turn: Turn }>()

export function trackTurn(sessionID: SessionID, messageID: MessageID) {
  const entry = { messageID, turn: beginTurn() }
  current.set(sessionID, entry)
  return {
    ...entry.turn,
    release() { if (current.get(sessionID) === entry) current.delete(sessionID) },
  }
}

export function invocation(sessionID: SessionID, messageID: MessageID) {
  const entry = current.get(sessionID)
  const turn = entry?.messageID === messageID ? entry.turn : undefined
  const stopped = Promise.withResolvers<void>()
  let done: PromiseWithResolvers<void> | undefined
  let cancelled = false
  const task = {
    owned: turn !== undefined,
    abort() {
      cancelled = true
      stopped.resolve()
    },
    running: () => done?.promise,
    release() { turn?.remove(task) },
    run<A, E>(work: Effect.Effect<A, E>) {
      return Effect.suspend(() => {
        if (cancelled) return Effect.succeed(undefined)
        done = Promise.withResolvers<void>()
        return Effect.raceFirst(work, Effect.promise(() => stopped.promise).pipe(Effect.as(undefined)))
      }).pipe(Effect.ensuring(Effect.sync(() => {
        done?.resolve()
        task.release()
      })))
    },
  }
  turn?.add(task)
  return task
}
