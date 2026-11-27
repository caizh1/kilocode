export * as BackgroundJob from "./background-job"

import { Cause, Clock, Context, Deferred, Effect, Exit, Layer, Scope, SynchronizedRef } from "effect"
import { Queue } from "effect" // chipmate_change
import { Identifier } from "./id/id"
import { makeGlobalNode } from "./effect/app-node"
import { pruneTaskResults, taskResult, type TaskResult } from "./chipmate/session/task-results" // chipmate_change

export type Status = "running" | "completed" | "error" | "cancelled"

export type Info = {
  id: string
  type: string
  title?: string
  status: Status
  started_at: number
  completed_at?: number
  output?: string
  error?: string
  metadata?: Record<string, unknown>
}

type Active = {
  info: Info
  done: Deferred.Deferred<Info>
  scope: Scope.Closeable
  token: object
  pending: number
  next: number
  output?: { sequence: number; text: string }
  tail: Deferred.Deferred<void>
  promoted: Deferred.Deferred<Info>
  onPromote?: StartInput["onPromote"] // chipmate_change
  retained?: undefined // chipmate_change
}

type Entry = Active | { info: Info; retained?: TaskResult } // chipmate_change

type State = {
  jobs: SynchronizedRef.SynchronizedRef<Map<string, Entry>> // chipmate_change
  scope: Scope.Scope
}

type FinishResult = {
  info?: Info
  done?: Deferred.Deferred<Info>
  scope?: Scope.Closeable
}

type PromoteResult = {
  info?: Info
  promoted?: Deferred.Deferred<Info>
  onPromote?: StartInput["onPromote"] // chipmate_change
  completion?: Effect.Effect<Info> // chipmate_change
}

type StartResult = { job: Active; started: boolean } // chipmate_change

type ExtendResult =
  | { extended: false }
  | {
      extended: true
      previous: Deferred.Deferred<void>
      scope: Scope.Closeable
      tail: Deferred.Deferred<void>
      token: object
      sequence: number
      job: Active // chipmate_change
    }

export type StartInput = {
  id?: string
  type: string
  title?: string
  metadata?: Record<string, unknown>
  onPromote?: Effect.Effect<void> | ((completion: Effect.Effect<Info>) => Effect.Effect<void>) // chipmate_change
  run: Effect.Effect<string | undefined, unknown> // chipmate_change - undefined skips cancelled task invocation output
}

export type ExtendInput = {
  id: string
  run: Effect.Effect<string | undefined, unknown> // chipmate_change - undefined skips cancelled task invocation output
}

export type WaitInput = {
  id: string
  timeout?: number
}

export type WaitResult = {
  info?: Info
  timedOut: boolean
}

// chipmate_change start - bind observers to this invocation, even after eviction or ID reuse
export type Run = {
  info: Info
  completion: Effect.Effect<Info>
  promotion: Effect.Effect<Info>
  cancel: Effect.Effect<Info | undefined>
}
// chipmate_change end

export interface Interface {
  readonly list: () => Effect.Effect<Info[]>
  readonly get: (id: string) => Effect.Effect<Info | undefined>
  readonly start: (input: StartInput) => Effect.Effect<Info>
  readonly extend: (input: ExtendInput) => Effect.Effect<boolean>
  readonly startRun: (input: StartInput) => Effect.Effect<Run & { started: boolean }> // chipmate_change
  readonly extendRun: (input: ExtendInput) => Effect.Effect<Run | undefined> // chipmate_change
  readonly wait: (input: WaitInput) => Effect.Effect<WaitResult>
  readonly waitForPromotion: (id: string) => Effect.Effect<Info>
  readonly promote: (id: string) => Effect.Effect<Info | undefined>
  readonly cancel: (id: string) => Effect.Effect<Info | undefined>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/BackgroundJob") {}

function snapshot(job: Entry): Info { // chipmate_change
  return {
    ...job.info,
    ...(job.info.metadata ? { metadata: { ...job.info.metadata } } : {}),
  }
}

function errorText(error: unknown) {
  if (error instanceof Error) return error.message
  return String(error)
}

/**
 * Makes one scoped, process-local registry. Entries are intentionally not
 * durable: process restart or owner-scope closure loses status and interrupts
 * live work. Persisted observation, restart recovery, and remote workers need a
 * separate durable ownership slice rather than pretending this registry has
 * those semantics.
 */
export const make = Effect.gen(function* () {
  const state: State = {
    jobs: yield* SynchronizedRef.make(new Map()),
    scope: yield* Scope.Scope,
  }

  // chipmate_change start - expire finished task results while the workspace is idle
  const changed = yield* Queue.sliding<void>(1)
  yield* Effect.forever(
    Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis
      const next = yield* SynchronizedRef.modify(state.jobs, (entries) => {
        const jobs = new Map(entries)
        return [pruneTaskResults(jobs, now), jobs] as const
      })
      if (next === undefined) yield* Queue.take(changed)
      else yield* Effect.raceFirst(Queue.take(changed), Effect.sleep(Math.max(0, next - now)))
    }),
  ).pipe(Effect.forkIn(state.scope))

  function remember(jobs: Map<string, Entry>, info: Info, now: number) {
    const next = new Map(jobs)
    next.delete(info.id)
    next.set(info.id, { info: snapshot({ info }), ...(info.type === "task" ? { retained: taskResult(info, now) } : {}) })
    pruneTaskResults(next, now)
    return next
  }

  function observe(job: Active): Run {
    const info = snapshot(job)
    return {
      info,
      completion: Deferred.await(job.done),
      promotion: job.info.metadata?.background === true ? Effect.succeed(info) : Deferred.await(job.promoted),
      cancel: cancelRun(info.id, job.token),
    }
  }
  // chipmate_change end

  const settle = Effect.fn("BackgroundJob.settle")(function* (
    id: string,
    token: object,
    sequence: number,
    exit: Exit.Exit<string | undefined, unknown>, // chipmate_change
  ) {
    const completed_at = yield* Clock.currentTimeMillis
    const result = yield* SynchronizedRef.modify(state.jobs, (jobs): readonly [FinishResult, Map<string, Entry>] => { // chipmate_change
      const job = jobs.get(id)
      if (!job || !("token" in job)) return [{}, jobs] // chipmate_change
      if (job.token !== token) return [{}, jobs]
      if (job.info.status !== "running") return [{ info: snapshot(job) }, jobs]
      const pending = job.pending - 1
      const output =
        Exit.isSuccess(exit) && exit.value !== undefined && (!job.output || sequence > job.output.sequence) // chipmate_change
          ? { sequence, text: exit.value }
          : job.output
      if (Exit.isSuccess(exit) && pending > 0) {
        return [{}, new Map(jobs).set(id, { ...job, pending, output })]
      }
      const status: Exclude<Status, "running"> = Exit.isSuccess(exit)
        ? (output ? "completed" : "cancelled") // chipmate_change
        : Cause.hasInterruptsOnly(exit.cause)
          ? "cancelled"
          : "error"
      // chipmate_change start - only the result is retained, never the Active entry
      const info = {
        ...snapshot(job),
        status,
        completed_at,
        ...(output ? { output: output.text } : {}),
        ...(Exit.isFailure(exit) ? { error: errorText(Cause.squash(exit.cause)) } : {}),
      }
      return [{ info, done: job.done, scope: job.scope }, remember(jobs, info, completed_at)]
      // chipmate_change end
    })
    if (result.info && result.done) yield* Deferred.succeed(result.done, result.info).pipe(Effect.ignore)
    if (result.info?.type === "task") yield* Queue.offer(changed, undefined) // chipmate_change
    if (result.scope) {
      yield* Scope.close(result.scope, Exit.void).pipe(Effect.forkIn(state.scope, { startImmediately: true }))
    }
    return result.info
  }, Effect.uninterruptible) // chipmate_change

  const fork = Effect.fn("BackgroundJob.fork")(function* (
    scope: Scope.Scope,
    id: string,
    token: object,
    sequence: number,
    run: Effect.Effect<string | undefined, unknown>, // chipmate_change
  ) {
    return yield* run.pipe(
      Effect.matchCauseEffect({
        onSuccess: (output) => settle(id, token, sequence, Exit.succeed(output)),
        onFailure: (cause) => settle(id, token, sequence, Exit.failCause(cause)),
      }),
      Effect.asVoid,
      Effect.forkIn(scope, { startImmediately: true }),
    )
  })

  const list: Interface["list"] = Effect.fn("BackgroundJob.list")(function* () {
    return Array.from((yield* SynchronizedRef.get(state.jobs)).values())
      .map(snapshot)
      .toSorted((a, b) => a.started_at - b.started_at)
  })

  const get: Interface["get"] = Effect.fn("BackgroundJob.get")(function* (id) {
    const job = (yield* SynchronizedRef.get(state.jobs)).get(id)
    if (!job) return
    return snapshot(job)
  })

  const startRun: Interface["startRun"] = Effect.fn("BackgroundJob.startRun")(function* (input) { // chipmate_change
    return yield* Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        const id = input.id ?? Identifier.ascending("job")
        const started_at = yield* Clock.currentTimeMillis
        const done = yield* Deferred.make<Info>()
        const promoted = yield* Deferred.make<Info>()
        const tail = yield* Deferred.make<void>()
        const result = yield* SynchronizedRef.modifyEffect(
          state.jobs,
          Effect.fnUntraced(function* (jobs) {
            const existing = jobs.get(id)
            if (existing && "token" in existing) { // chipmate_change
              return [{ job: existing, started: false }, jobs] as readonly [StartResult, Map<string, Entry>] // chipmate_change
            }
            const scope = yield* Scope.fork(state.scope, "parallel")
            const token = {}
            const job = {
              info: {
                id,
                type: input.type,
                title: input.title,
                status: "running" as const,
                started_at,
                metadata: input.metadata,
              },
              done,
              scope,
              token,
              pending: 1,
              next: 1,
              tail,
              promoted,
              onPromote: input.onPromote,
            }
            return [{ job, started: true }, new Map(jobs).set(id, job)] as readonly [ // chipmate_change
              StartResult,
              Map<string, Entry>, // chipmate_change
            ]
          }),
        )
        if (result.started) // chipmate_change
          yield* fork(
            result.job.scope, // chipmate_change
            id,
            result.job.token, // chipmate_change
            0,
            restore(input.run).pipe(Effect.ensuring(Deferred.succeed(tail, undefined))),
          )
        return { ...observe(result.job), started: result.started } // chipmate_change
      }),
    )
  })

  const extendRun: Interface["extendRun"] = Effect.fn("BackgroundJob.extendRun")(function* (input) { // chipmate_change
    return yield* Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        const tail = yield* Deferred.make<void>()
        const result = yield* SynchronizedRef.modify(
          state.jobs,
          (jobs): readonly [ExtendResult, Map<string, Entry>] => { // chipmate_change
            const job = jobs.get(input.id)
            if (!job || !("token" in job)) return [{ extended: false }, jobs] // chipmate_change
            return [
              { extended: true, previous: job.tail, scope: job.scope, tail, token: job.token, sequence: job.next, job }, // chipmate_change
              new Map(jobs).set(input.id, {
                ...job,
                pending: job.pending + 1,
                next: job.next + 1,
                tail,
              }),
            ]
          },
        )
        if (!result.extended) return undefined // chipmate_change
        yield* fork(
          result.scope,
          input.id,
          result.token,
          result.sequence,
          Deferred.await(result.previous).pipe(
            Effect.andThen(restore(input.run)),
            Effect.ensuring(Deferred.succeed(result.tail, undefined)),
          ),
        )
        return observe(result.job) // chipmate_change
      }),
    )
  })

  const wait: Interface["wait"] = Effect.fn("BackgroundJob.wait")(function* (input) {
    const job = (yield* SynchronizedRef.get(state.jobs)).get(input.id)
    if (!job) return { timedOut: false }
    if (!("token" in job)) return { info: snapshot(job), timedOut: false } // chipmate_change
    if (input.timeout === undefined) return { info: yield* Deferred.await(job.done), timedOut: false }
    if (input.timeout <= 0) return { info: snapshot(job), timedOut: true }
    const info = yield* Deferred.await(job.done).pipe(Effect.timeoutOption(input.timeout))
    if (info._tag === "Some") return { info: info.value, timedOut: false }
    return { info: snapshot(job), timedOut: true }
  })

  const waitForPromotion: Interface["waitForPromotion"] = Effect.fn("BackgroundJob.waitForPromotion")(function* (id) {
    const job = (yield* SynchronizedRef.get(state.jobs)).get(id)
    if (!job || !("token" in job)) return yield* Effect.never // chipmate_change
    if (job.info.metadata?.background === true) return snapshot(job)
    return yield* Deferred.await(job.promoted)
  })

  const promote: Interface["promote"] = Effect.fn("BackgroundJob.promote")(function* (id) {
    const result = yield* SynchronizedRef.modifyEffect(
      state.jobs,
      Effect.fnUntraced(function* (jobs) {
        const job = jobs.get(id)
        if (!job || !("token" in job)) return [{}, jobs] as readonly [PromoteResult, Map<string, Entry>] // chipmate_change
        if (job.info.metadata?.background === true)
          return [{ info: snapshot(job) }, jobs] as readonly [PromoteResult, Map<string, Entry>] // chipmate_change
        const next = {
          ...job,
          onPromote: undefined,
          info: {
            ...job.info,
            metadata: { ...job.info.metadata, background: true },
          },
        }
        return [
          { info: snapshot(next), onPromote: job.onPromote, promoted: job.promoted, completion: Deferred.await(job.done) }, // chipmate_change
          new Map(jobs).set(id, next),
        ] as readonly [PromoteResult, Map<string, Entry>] // chipmate_change
      }),
    )
    if (result.info && result.promoted) yield* Deferred.succeed(result.promoted, result.info).pipe(Effect.ignore)
    // chipmate_change start - the callback observes the exact promoted run
    if (typeof result.onPromote === "function" && result.completion)
      yield* result.onPromote(result.completion).pipe(Effect.ignore)
    else if (result.onPromote && typeof result.onPromote !== "function") yield* result.onPromote.pipe(Effect.ignore)
    // chipmate_change end
    return result.info
  })

  const cancelRun = Effect.fn("BackgroundJob.cancel")(function* (id: string, token?: object) { // chipmate_change
    const completed_at = yield* Clock.currentTimeMillis
    const result = yield* SynchronizedRef.modify(state.jobs, (jobs): readonly [FinishResult, Map<string, Entry>] => { // chipmate_change
      const job = jobs.get(id)
      if (!job) return [{}, jobs]
      // chipmate_change start
      if (token && (!("token" in job) || job.token !== token)) return [{}, jobs]
      if (!("token" in job)) return [{ info: snapshot(job) }, jobs]
      const info = { ...snapshot(job), status: "cancelled" as const, completed_at }
      return [{ info, done: job.done, scope: job.scope }, remember(jobs, info, completed_at)]
      // chipmate_change end
    })
    if (result.info && result.done) yield* Deferred.succeed(result.done, result.info).pipe(Effect.ignore)
    if (result.done && result.info?.type === "task") yield* Queue.offer(changed, undefined) // chipmate_change
    if (result.scope) yield* Scope.close(result.scope, Exit.void)
    return result.info
  }, Effect.uninterruptible) // chipmate_change

  // chipmate_change start
  return Service.of({
    list,
    get,
    start: (input) => startRun(input).pipe(Effect.map((run) => run.info)),
    extend: (input) => extendRun(input).pipe(Effect.map((run) => run !== undefined)),
    startRun,
    extendRun,
    wait,
    waitForPromotion,
    promote,
    cancel: (id) => cancelRun(id),
  })
  // chipmate_change end
})

const layer = Layer.effect(Service, make)

export const node = makeGlobalNode({ service: Service, layer, deps: [] })
