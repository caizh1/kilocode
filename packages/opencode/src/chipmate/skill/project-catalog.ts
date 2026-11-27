import {
  missing,
  recordedSkills,
  recoverSkillWrite,
  skillDirectoryEntries,
  skillDirectorySnapshot,
  skillWriteVersion,
} from "@opencode-ai/core/chipmate/skill-write"
import { isSkillId } from "@opencode-ai/core/chipmate/skill-identity"
import { Effect, Schema } from "effect"
import { BusEvent } from "@/bus/bus-event"
import { lstat } from "node:fs/promises"
import path from "node:path"

export const SkillRecoveryRequested = BusEvent.define(
  "chipmate.skill.recovery_requested",
  Schema.Struct({
    id: Schema.String,
    owner: Schema.String,
    scope: Schema.Literals(["project", "global"]),
  }),
)

export type SkillResolution<A> =
  | { status: "ready"; skill: A }
  | { status: "missing" | "updating" | "incomplete" | "unavailable" | "recovery" }

export const skillMessage = (name: string, status: Exclude<SkillResolution<unknown>["status"], "ready">) => {
  const detail = {
    missing: "未安装",
    updating: "正在更新，请稍后重试",
    incomplete: "文件未齐或无效",
    unavailable: "无法确认安装版本",
    recovery: "待恢复，已保留事务文件",
  }[status]
  return `Skill "${name}" ${detail}`
}

async function stat(file: string) {
  return lstat(file, { bigint: true }).catch((error: unknown) => {
    if (!missing(error)) throw error
    return undefined
  })
}

type Info = NonNullable<Awaited<ReturnType<typeof stat>>>
function stamp(info: Info | undefined) {
  return info && `${info.dev}:${info.ino}:${info.mode}:${info.size}:${info.mtimeNs}:${info.ctimeNs}`
}

async function inspect(base: string, id: string) {
  const control = await skillWriteVersion(base, id)
  if (control.pending) return { control }
  const dir = path.join(base, id)
  const target = await stat(dir)
  if (!target?.isDirectory()) return { control, target }
  const [manifest, metadata] = await Promise.all([stat(path.join(dir, "SKILL.md")), stat(path.join(dir, "skill.json"))])
  return { control, target, manifest, metadata }
}

export const waitForSkill = <A>(read: Effect.Effect<SkillResolution<A>>, deadline: number) =>
  Effect.gen(function* () {
    const first = yield* read
    if (first.status !== "updating") return first
    const remaining = deadline - performance.now()
    if (remaining <= 0) return first
    return yield* Effect.gen(function* () {
      while (true) {
        yield* Effect.sleep("50 millis")
        const result = yield* read
        if (result.status !== "updating") return result
      }
    }).pipe(Effect.timeoutOrElse({ duration: remaining, orElse: () => Effect.succeed(first) }))
  })

export function autoDiscoverProjectSkills() {
  return process.env.CHIPMATE_PROJECT_SKILL_AUTO_DISCOVERY === "1"
}

export function skillCatalog<T>(
  base: string,
  load: (manifest: string, reference: (file: string) => void) => Effect.Effect<T | undefined, unknown>,
  live: boolean,
  recovery: string,
  requestRecovery: (id: string, owner: string) => Effect.Effect<void>,
) {
  const entries = new Map<string, { stamp: string; token: string | undefined; skill: T }>()
  let registered: Set<string> | undefined
  const deferred = new Set<string>()
  let listed: string[] | undefined
  let scanning: Promise<string[]> | undefined
  const names = Effect.tryPromise(() => {
    if (!live && listed) return Promise.resolve(listed)
    if (scanning) return scanning
    scanning = skillDirectoryEntries(base)
      .then(async (entries) => {
        const writing = await recordedSkills(base).catch((error: unknown) => {
          if (!["EACCES", "EPERM"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error
          console.warn("无法枚举 Skill 事务目录", { base, error })
          return undefined
        })
        const found = entries.filter((file) => file.isDirectory() && isSkillId(file.name)).map((file) => file.name)
        const visible = [...new Set([...found, ...(writing ?? [])])]
        if (!live && writing) {
          const directories = new Set(found)
          await Promise.all(
            writing
              .filter((id) => !directories.has(id))
              .map(async (id) => {
                const entry = await inspect(base, id).catch((error: unknown) => {
                  console.warn("无法登记待恢复的 Skill", { base, id, error })
                })
                if (!entry || entry.control.pending) deferred.add(id)
                else if (entry.target?.isDirectory()) directories.add(id)
              }),
          )
          registered = directories
          listed = visible
        }
        return visible
      })
      .finally(() => {
        scanning = undefined
      })
    return scanning
  })
  const requested = new Map<string, number>()

  const read = Effect.fnUntraced(function* (id: string) {
    if (!isSkillId(id)) return { status: "missing" } as const
    const before = yield* Effect.tryPromise(() => inspect(base, id))
    if (before.control.pending) {
      const recoveryStatus = yield* Effect.tryPromise(() => recoverSkillWrite(base, id, recovery))
      if ((recoveryStatus === "host" || before.control.legacy) && before.control.owner) {
        const last = requested.get(id)
        if (last === undefined || performance.now() - last > 1_000) {
          requested.set(id, performance.now())
          yield* requestRecovery(id, before.control.owner)
        }
        return { status: recoveryStatus === "updating" ? "updating" : "recovery" } as const
      }
      if (recoveryStatus !== "done") return { status: recoveryStatus === "host" ? "recovery" : recoveryStatus } as const
      return yield* inspectReady(id)
    }
    return yield* inspectReady(id, before)
  })

  const inspectReady = Effect.fnUntraced(function* (id: string, first?: Awaited<ReturnType<typeof inspect>>) {
    const before = first ?? (yield* Effect.tryPromise(() => inspect(base, id)))
    if (before.control.pending) return { status: "updating" } as const
    const previous = entries.get(id)
    const unregistered = !live && registered && !registered.has(id)
    if (unregistered) {
      if (!deferred.has(id)) return { status: "missing" } as const
      if (before.control.digest === null) {
        deferred.delete(id)
        return { status: "missing" } as const
      }
      // 刷新恰逢市场移走目录。仅登记该操作已验证的结果。
      if (!before.control.digest || !before.target) return { status: "unavailable" } as const
      const digest = yield* Effect.tryPromise(() => skillDirectorySnapshot(path.join(base, id)))
      if (digest !== before.control.digest) return { status: "unavailable" } as const
    }
    const signature = JSON.stringify([stamp(before.target), stamp(before.manifest), stamp(before.metadata)])
    const refs = new Map<string, Promise<Info | undefined>>()
    const reused = previous?.stamp === signature && previous.token === before.control.token
    const result: SkillResolution<T> = reused
      ? { status: "ready", skill: previous.skill }
      : yield* Effect.gen(function* (): Effect.fn.Return<SkillResolution<T>, unknown> {
          if (!before.target) return { status: "missing" }
          if (!before.target.isDirectory() || !before.manifest?.isFile()) return { status: "incomplete" }
          const skill = yield* load(path.join(base, id, "SKILL.md"), (file) => {
            if (!refs.has(file))
              refs.set(
                file,
                stat(file).catch(() => undefined),
              )
          })
          return skill ? { status: "ready", skill } : { status: "incomplete" }
        })
    for (const [file, started] of refs) {
      const original = yield* Effect.promise(() => started)
      const latest = yield* Effect.tryPromise(() => stat(file))
      if (stamp(original) !== stamp(latest)) return { status: "incomplete" } as const
    }
    const after = yield* Effect.tryPromise(() => inspect(base, id))
    const settled =
      !after.control.pending &&
      after.control.token === before.control.token &&
      signature === JSON.stringify([stamp(after.target), stamp(after.manifest), stamp(after.metadata)])
    if (after.control.pending) return { status: "updating" } as const
    if (!settled) return { status: "unavailable" } as const
    if (result.status === "ready" && unregistered) {
      registered?.add(id)
      deferred.delete(id)
    }
    if (result.status === "ready" && refs.size === 0)
      entries.set(id, { stamp: signature, token: after.control.token, skill: result.skill })
    return result
  })
  return {
    names,
    read: (id: string) =>
      read(id).pipe(
        Effect.catch((error) =>
          Effect.logWarning("无法确认 Skill 文件", { base, id, error }).pipe(
            Effect.as({ status: "unavailable" } as const),
          ),
        ),
      ),
  }
}
