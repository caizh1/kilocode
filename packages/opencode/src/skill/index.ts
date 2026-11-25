import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { AppNodeBuilder } from "@opencode-ai/core/effect/app-node-builder"
import path from "path"
import { Bus } from "@/bus" // chipmate_change
import { randomUUID } from "crypto" // chipmate_change
import { pathToFileURL } from "url"
import { Effect, Layer, Context, Schema } from "effect"
import { ScopedCache } from "effect" // chipmate_change
import { NamedError } from "@opencode-ai/core/util/error"
import type { Agent } from "@/agent/agent"
import { EventV2Bridge } from "@/event-v2-bridge"
import { InstanceState } from "@/effect/instance-state"
import { Global } from "@opencode-ai/core/global"
import { Permission } from "@/permission"
import { FSUtil } from "@opencode-ai/core/fs-util"
import { Config } from "@/config/config"
import { FrontmatterError } from "@opencode-ai/core/v1/config/error"
import { ConfigMarkdown } from "@/config/markdown"
import { RuntimeFlags } from "@/effect/runtime-flags"
import { Glob } from "@opencode-ai/core/util/glob"
import { Discovery } from "./discovery"
import { lstat, rename, rm } from "fs/promises" // chipmate_change
import { materializeBuiltinSkill } from "../chipmate/skills/materialize" // chipmate_change
import { BUILTIN_SKILLS } from "../chipmate/skills/builtin" // chipmate_change
import { primaryPaths } from "../chipmate/primary-worktree" // chipmate_change
import { ProductProfile } from "../chipmate/product-profile" // chipmate_change
import { Git } from "@/git" // chipmate_change
import { isRecord } from "@/util/record"
import { Flag } from "@opencode-ai/core/flag/flag" // chipmate_change
import { validateInstalledSkill } from "@/chipmate/skill/identity" // chipmate_change
import { escapeHtml } from "@/util/html"
import { trustedInProject } from "../chipmate/skill/trust" // chipmate_change
import { autoDiscoverProjectSkills, skillCatalog, skillMessage, SkillRecoveryRequested, waitForSkill, type SkillResolution } from "@/chipmate/skill/project-catalog" // chipmate_change
import { checkSkillWriteSnapshot, replaceSkillDirectory, skillWriteSnapshot, type SkillWriteVersion } from "@opencode-ai/core/chipmate/skill-write" // chipmate_change

const CLAUDE_EXTERNAL_DIR = ".claude"
const AGENTS_EXTERNAL_DIR = ".agents"
// chipmate_change start
export const BUILTIN_LOCATION = "builtin"
// chipmate_change end
const EXTERNAL_SKILL_PATTERN = "skills/**/SKILL.md"
const CHIPMATE_SKILL_PATTERN = "{skill,skills}/**/SKILL.md"
const SKILL_PATTERN = "**/SKILL.md"

export const Info = Schema.Struct({
  name: Schema.String,
  description: Schema.optional(Schema.String),
  location: Schema.String,
  content: Schema.String,
  trusted: Schema.optional(Schema.Boolean), // chipmate_change - gate skill shell injection to trusted sources
})
export type Info = Schema.Schema.Type<typeof Info>

const Issue = Schema.StructWithRest(
  Schema.Struct({
    message: Schema.String,
    path: Schema.Array(Schema.String),
  }),
  [Schema.Record(Schema.String, Schema.Unknown)],
)

function isSkillFrontmatter(data: unknown): data is { name: string; description?: string } {
  return (
    isRecord(data) &&
    typeof data.name === "string" &&
    (data.description === undefined || typeof data.description === "string")
  )
}

export class InvalidError extends Schema.TaggedErrorClass<InvalidError>()("SkillInvalidError", {
  path: Schema.String,
  message: Schema.optional(Schema.String),
  issues: Schema.optional(Schema.Array(Issue)),
}) {}

export class NameMismatchError extends Schema.TaggedErrorClass<NameMismatchError>()("SkillNameMismatchError", {
  path: Schema.String,
  expected: Schema.String,
  actual: Schema.String,
}) {}

export class NotFoundError extends Schema.TaggedErrorClass<NotFoundError>()("Skill.NotFoundError", {
  name: Schema.String,
  available: Schema.Array(Schema.String),
}) {
  override get message() {
    return `Skill "${this.name}" not found. Available skills: ${this.available.join(", ") || "none"}`
  }
}

type State = {
  skills: Record<string, Info>
  dirs: Set<string>
}

// chipmate_change start - retain markdown trust provenance through discovery
type Match = {
  path: string
  scanRoot: string
  trusted: boolean
  root?: string
  sourceRoot?: string
  skillReference?: (file: string) => void
}

type DiscoveryState = {
  matches: Match[]
  dirs: string[]
}

type ScanState = {
  matches: Map<string, Match>
  dirs: Set<string>
}
// chipmate_change end

export interface Interface {
  readonly get: (name: string) => Effect.Effect<Info | undefined>
  readonly resolve: (name: string, deadline?: number) => Effect.Effect<SkillResolution<Info>> // chipmate_change
  readonly require: (name: string) => Effect.Effect<Info, NotFoundError>
  readonly all: () => Effect.Effect<Info[]>
  readonly dirs: () => Effect.Effect<string[]>
  readonly available: (agent?: Agent.Info) => Effect.Effect<Info[]>
  readonly refresh: (scope: "project" | "global") => Effect.Effect<void> // chipmate_change
  readonly remove: (location: string, scope: "project" | "global", expected?: SkillWriteVersion) => Effect.Effect<void, Error> // chipmate_change
}

// chipmate_change start
const add = Effect.fnUntraced(function* (state: State, match: Match, events: EventV2Bridge.Service["Service"]) {
  const source = match.sourceRoot ?? match.root
  // chipmate_change end
  const md = yield* Effect.tryPromise({
    // chipmate_change start - project skills cannot read env or files outside the project root
    try: () =>
      ConfigMarkdown.parse(match.path, {
        trusted: match.trusted,
        skillReference: match.skillReference,
        fileScope: match.trusted || !match.root ? undefined : { root: match.root, source: match.path },
        sourceScope: match.trusted || !source ? undefined : { root: source, source: match.path },
      }),
    // chipmate_change end
    catch: (err) => err,
  }).pipe(
    Effect.catch(
      Effect.fnUntraced(function* (err) {
        const message = FrontmatterError.isInstance(err) ? err.data.message : `Failed to parse skill ${match.path}` // chipmate_change
        if (!match.skillReference) { // chipmate_change
          const { Session } = yield* Effect.promise(() => import("@/session/session"))
          yield* events.publish(Session.Event.Error, { error: new NamedError.Unknown({ message }).toObject() })
        } // chipmate_change
        yield* Effect.logError("failed to load skill", { skill: match.path, error: err }) // chipmate_change
        return undefined
      }),
    ),
  )

  if (!md) return

  if (!isSkillFrontmatter(md.data)) return

  // chipmate_change start - ChipMate uses one canonical identity across CLI and Marketplace
  if (ProductProfile.chipmate) {
    const identity = yield* Effect.tryPromise({
      try: () => validateInstalledSkill(match.path, md.data.name),
      catch: (err) => err,
    }).pipe(
      Effect.catch((err) =>
        Effect.logWarning("invalid ChipMate skill identity", { skill: match.path, err }).pipe(Effect.as(undefined)),
      ),
    )
    if (!identity?.valid) {
      const message = identity?.message ?? `Failed to validate Skill identity: ${match.path}`
      if (!match.skillReference) {
        const { Session } = yield* Effect.promise(() => import("@/session/session"))
        yield* events.publish(Session.Event.Error, { error: new NamedError.Unknown({ message }).toObject() })
      }
      yield* Effect.logWarning("ignored invalid ChipMate skill", { skill: match.path, message })
      return
    }
  }
  // chipmate_change end

  if (state.skills[md.data.name]) {
    yield* Effect.logWarning("duplicate skill name", {
      name: md.data.name,
      existing: state.skills[md.data.name].location,
      duplicate: match.path, // chipmate_change
    })
  }

  state.dirs.add(path.dirname(match.path)) // chipmate_change
  state.skills[md.data.name] = {
    name: md.data.name,
    description: md.data.description,
    location: match.path, // chipmate_change
    content: md.content,
    trusted: match.trusted, // chipmate_change
  }
})

const scan = Effect.fnUntraced(function* (
  state: ScanState,
  root: string,
  pattern: string,
  opts?: { dot?: boolean; scope?: string; trusted?: boolean; root?: string; sourceRoot?: string; projectRoot?: string }, // chipmate_change
) {
  const matches = yield* Effect.tryPromise({
    try: () =>
      Glob.scan(pattern, {
        cwd: root,
        absolute: true,
        include: "file",
        symlink: true,
        dot: opts?.dot,
      }),
    catch: (error) => error,
  }).pipe(
    Effect.catch((error) => {
      if (!opts?.scope) return Effect.die(error)
      return Effect.logError(`failed to scan ${opts.scope} skills`, { dir: root, error: error }).pipe(
        Effect.as([] as string[]),
      )
    }),
  )

  for (const match of matches) {
    // chipmate_change start - a trusted match whose realpath resolves inside the project (e.g. a
    // symlink from ~/.agents/skills into the repo) must not mint trust for project-controlled content
    const trusted = (opts?.trusted ?? false) && !trustedInProject(match, opts?.projectRoot)
    state.matches.set(match, {
      path: match,
      scanRoot: root,
      trusted,
      root: trusted ? opts?.root : (opts?.root ?? opts?.projectRoot),
      sourceRoot: trusted ? opts?.sourceRoot : (opts?.sourceRoot ?? opts?.projectRoot),
    })
    // chipmate_change end
    state.dirs.add(path.dirname(match))
  }
})

const discoverSkills = Effect.fnUntraced(function* (
  config: Config.Interface,
  discovery: Discovery.Interface,
  fsys: FSUtil.Interface,
  global: Global.Interface,
  disableExternalSkills: boolean,
  disableClaudeCodeSkills: boolean,
  directory: string,
  worktree: string,
) {
  const state: ScanState = { matches: new Map(), dirs: new Set() } // chipmate_change
  const projectRoot = worktree === "/" ? directory : worktree // chipmate_change - project substitution boundary

  if (ProductProfile.chipmate) return { matches: [], dirs: [] } // chipmate_change - fixed roots use the market-aware catalog

  const externalDirs: string[] = []
  if (!disableExternalSkills) {
    if (!disableClaudeCodeSkills) externalDirs.push(CLAUDE_EXTERNAL_DIR)
    externalDirs.push(AGENTS_EXTERNAL_DIR)

    for (const dir of externalDirs) {
      const root = path.join(global.home, dir)
      if (!(yield* fsys.isDir(root))) continue
      yield* scan(state, root, EXTERNAL_SKILL_PATTERN, { dot: true, scope: "global", trusted: true, projectRoot }) // chipmate_change
    }

    // chipmate_change start
    const local = yield* fsys
      .up({ targets: externalDirs, start: directory, stop: projectRoot })
      .pipe(Effect.catch(() => Effect.succeed([] as string[])))
    const fallbacks = yield* primaryPaths(directory, worktree, externalDirs) // chipmate_change
    const upDirs = [...fallbacks, ...local]
    // chipmate_change end

    for (const root of upDirs) {
      const scope = fallbacks.includes(root) ? path.dirname(root) : projectRoot // chipmate_change
      // chipmate_change start
      yield* scan(state, root, EXTERNAL_SKILL_PATTERN, {
        dot: true,
        scope: "project",
        root: projectRoot,
        sourceRoot: scope,
      })
      // chipmate_change end
    }
  }

  // chipmate_change start - include primary-checkout ChipMate config roots for worktree sessions
  const primary = new Set(yield* primaryPaths(directory, worktree, [...ProductProfile.dirs]))
  const configDirs = yield* config.directories()
  // chipmate_change end
  for (const dir of configDirs) {
    // chipmate_change start - global and explicit CHIPMATE_CONFIG_DIR skills are trusted; project and primary-checkout
    // skills remain confined to the active project boundary.
    const rel = path.relative(projectRoot, dir)
    const local = primary.has(dir) || rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel))
    const trusted = dir === Flag.CHIPMATE_CONFIG_DIR || !local
    const sourceRoot = primary.has(dir) ? path.dirname(dir) : projectRoot
    yield* scan(state, dir, CHIPMATE_SKILL_PATTERN, {
      trusted,
      root: trusted ? undefined : projectRoot,
      sourceRoot: trusted ? undefined : sourceRoot,
      projectRoot,
    })
    // chipmate_change end
  }

  const cfg = yield* config.get()
  for (const item of cfg.skills?.paths ?? []) {
    const expanded = item.startsWith("~/") ? path.join(global.home, item.slice(2)) : item
    const dir = path.isAbsolute(expanded) ? expanded : path.join(directory, expanded)
    if (!(yield* fsys.isDir(dir))) {
      yield* Effect.logWarning("skill path not found", { path: dir })
      continue
    }

    // chipmate_change start - trust follows the config source that declared the path, never the selected path.
    const origin = cfg.skill_path_origins?.[item]
    const trusted = origin?.trusted === true && path.isAbsolute(expanded)
    yield* scan(state, dir, SKILL_PATTERN, {
      trusted,
      root: trusted ? undefined : (origin?.root ?? projectRoot),
      projectRoot,
    })
    // chipmate_change end
  }

  for (const url of cfg.skills?.urls ?? []) {
    const pulledDirs = yield* discovery.pull(url)
    for (const dir of pulledDirs) {
      yield* scan(state, dir, SKILL_PATTERN, { root: dir }) // chipmate_change - downloaded markdown is untrusted
    }
  }

  return {
    matches: Array.from(state.matches.values()), // chipmate_change
    dirs: Array.from(state.dirs),
  }
})

const loadSkills = Effect.fnUntraced(function* (
  state: State,
  discovered: DiscoveryState,
  events: EventV2Bridge.Service["Service"],
) {
  // chipmate_change start - seed built-in skills before discovery so user skills can override
  for (const skill of BUILTIN_SKILLS) {
    const location = yield* Effect.promise(() => materializeBuiltinSkill(skill, Global.Path.cache))
    if (location !== BUILTIN_LOCATION) state.dirs.add(path.dirname(location))
    state.skills[skill.name] = {
      name: skill.name,
      description: skill.description,
      location,
      content: skill.content,
      trusted: true, // chipmate_change - builtin skills ship in the binary
    }
  }
  // chipmate_change end

  for (const match of discovered.matches) yield* add(state, match, events) // chipmate_change

  yield* Effect.logInfo("init", { count: Object.keys(state.skills).length })
})


export class Service extends Context.Service<Service, Interface>()("@opencode/Skill") {}

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const discovery = yield* Discovery.Service
    const config = yield* Config.Service
    const events = yield* EventV2Bridge.Service
    const fsys = yield* FSUtil.Service
    const global = yield* Global.Service
    const flags = yield* RuntimeFlags.Service
    const git = yield* Git.Service // chipmate_change
    const bus = yield* Bus.Service // chipmate_change
    const discovered = yield* InstanceState.make(
      Effect.fn("Skill.discovery")(function* (ctx) {
        return yield* discoverSkills(
          config,
          discovery,
          fsys,
          global,
          flags.disableExternalSkills,
          flags.disableClaudeCodeSkills,
          ctx.directory,
          ctx.worktree, // chipmate_change
        ).pipe(Effect.provideService(Git.Service, git)) // chipmate_change
      }),
    )
    const state = yield* InstanceState.make(
      Effect.fn("Skill.state")(function* () {
        const s: State = { skills: {}, dirs: new Set() }
        yield* loadSkills(s, yield* InstanceState.get(discovered), events)
        return s
      }),
    )

    // chipmate_change start
    const load = (root?: string) => (manifest: string, reference: (file: string) => void) =>
      Effect.gen(function* () {
        const entry: State = { skills: {}, dirs: new Set() }
        yield* add(
          entry,
          {
            path: manifest,
            scanRoot: path.dirname(path.dirname(manifest)),
            trusted: !root,
            root,
            sourceRoot: root,
            skillReference: root ? reference : undefined,
          },
          events,
        )
        return Object.values(entry.skills)[0]
      })
    const catalog = (base: string, root?: string) => Effect.sync(() =>
      skillCatalog(base, load(root), Boolean(root) && autoDiscoverProjectSkills(), ProductProfile.config()!, (id, owner) =>
        bus.publish(SkillRecoveryRequested, { id, owner, scope: root ? "project" : "global" }),
      ),
    )
    const installed = yield* InstanceState.make(() => catalog(path.join(ProductProfile.config()!, "skills")))
    const local = yield* InstanceState.make((ctx) => {
      const root = ctx.worktree === "/" ? ctx.directory : ctx.worktree
      return catalog(ProductProfile.project(root, "skills"), root)
    })
    let globalGeneration = 0
    const generation = yield* InstanceState.make(() => Effect.succeed({ value: 0 }))
    const effective = Effect.fnUntraced(function* (name: string): Effect.fn.Return<SkillResolution<Info>> {
      if (ProductProfile.chipmate) {
        const project = Flag.CHIPMATE_DISABLE_PROJECT_CONFIG ? undefined : yield* InstanceState.get(local)
        const current = yield* (project?.read(name) ?? Effect.succeed({ status: "missing" } as const))
        if (current.status !== "missing") return current
        const global = yield* InstanceState.get(installed)
        const shared = yield* global.read(name)
        if (project) {
          const latest = yield* project.read(name)
          if (latest.status !== "missing") return latest
        }
        if (shared.status !== "missing") return shared
      }
      const base = yield* InstanceState.get(state)
      if (!Object.hasOwn(base.skills, name)) return { status: "missing" }
      return { status: "ready", skill: base.skills[name] }
    })
    const read = Effect.fnUntraced(function* (name: string) {
      if (!ProductProfile.chipmate) return yield* effective(name)
      const state = yield* InstanceState.get(generation)
      const project = state.value
      const global = globalGeneration
      const result = yield* effective(name)
      if (state.value === project && globalGeneration === global) return result
      const latestProject = state.value
      const latestGlobal = globalGeneration
      const latest = yield* effective(name)
      if (state.value !== latestProject || globalGeneration !== latestGlobal) return { status: "unavailable" } as const
      return latest
    })
    const resolve = (name: string, deadline?: number) =>
      deadline === undefined ? read(name) : waitForSkill(read(name), deadline)

    const named = Effect.fnUntraced(function* (name: string) {
      const result = yield* resolve(name, performance.now() + 2_000)
      if (result.status === "ready") return result.skill
      if (result.status === "missing") return
      return yield* Effect.die(new Error(skillMessage(name, result.status)))
    })
    // chipmate_change end

    const get = Effect.fn("Skill.get")(function* (name: string) {
      return yield* named(name) // chipmate_change
    })

    const require = Effect.fn("Skill.require")(function* (name: string) {
      const info = yield* named(name) // chipmate_change
      if (info) return info
      return yield* new NotFoundError({ name, available: (yield* all()).map((skill) => skill.name).toSorted() })
    })

    // chipmate_change start - enumerate against the same refresh generation
    const enumerate = Effect.fnUntraced(function* () {
      const base = yield* InstanceState.get(state)
      if (!ProductProfile.chipmate) return Object.values(base.skills)
      const global = yield* InstanceState.get(installed)
      const project = Flag.CHIPMATE_DISABLE_PROJECT_CONFIG ? undefined : yield* InstanceState.get(local)
      const names = new Set([
        ...Object.keys(base.skills),
        ...(yield* global.names.pipe(Effect.orDie)),
        ...(project ? yield* project.names.pipe(Effect.orDie) : []),
      ])
      const results = yield* Effect.forEach(names, read, { concurrency: 16 })
      return results.flatMap((result) => result.status === "ready" ? [result.skill] : [])
    })
    // chipmate_change end
    const all = Effect.fn("Skill.all")(function* () {
      // chipmate_change start
      const state = yield* InstanceState.get(generation)
      for (let attempt = 0; attempt < 2; attempt++) {
        const project = state.value
        const global = globalGeneration
        const found = yield* enumerate()
        if (state.value === project && globalGeneration === global) return found
      }
      return yield* Effect.die(new Error("Skill 列表已变更，请重试"))
      // chipmate_change end
    })

    const dirs = Effect.fn("Skill.dirs")(function* () {
      if (ProductProfile.chipmate) return (yield* all()).filter((skill) => skill.location !== BUILTIN_LOCATION).map((skill) => path.dirname(skill.location)) // chipmate_change
      return (yield* InstanceState.get(discovered)).dirs
    })

    const available = Effect.fn("Skill.available")(function* (agent?: Agent.Info) {
      const list = (yield* all()).toSorted((a, b) => a.name.localeCompare(b.name)) // chipmate_change
      if (!agent) return list
      return list.filter((skill) => Permission.evaluate("skill", skill.name, agent.permission).action !== "deny")
    })

    // chipmate_change start - refresh only Skill discovery/state without disposing the workspace instance
    const refresh = Effect.fn("Skill.refresh")(function* (scope: "project" | "global") {
      if (scope === "global") {
        globalGeneration++
        yield* ScopedCache.invalidateAll(installed.cache)
        yield* ScopedCache.invalidateAll(local.cache)
        yield* ScopedCache.invalidateAll(discovered.cache)
        yield* ScopedCache.invalidateAll(state.cache)
        return
      }
      const current = yield* InstanceState.get(generation)
      current.value++
      yield* InstanceState.invalidate(local)
      yield* InstanceState.invalidate(installed)
      yield* InstanceState.invalidate(discovered)
      yield* InstanceState.invalidate(state)
    })

    // remove only a currently discovered user skill and refresh both caches atomically
    const remove = Effect.fn("Skill.remove")(function* (location: string, scope: "project" | "global", expected?: SkillWriteVersion) {
      const resolved = path.resolve(location)
      const current = yield* all()
      const item = current.find(
        (skill) => skill.location !== BUILTIN_LOCATION && path.resolve(skill.location) === resolved,
      )
      if (!item) return yield* Effect.fail(new Error("skill is not currently discovered or is not removable"))

      const dir = path.dirname(resolved)
      const ctx = yield* InstanceState.context
      const roots = [
        ctx.directory,
        ctx.project.worktree,
        global.home,
        global.config,
        global.data,
        global.cache,
        global.state,
        ...(yield* config.directories()),
        path.parse(dir).root,
      ].map((root) => path.resolve(root))
      if (roots.includes(dir)) return yield* Effect.fail(new Error("cannot remove a protected parent directory"))
      const key = (value: string) =>
        value
          .trim()
          .toLowerCase()
          .replace(/[^a-z0-9._-]+/g, "-")
          .replace(/^-+|-+$/g, "")
      if (!key(item.name) || key(path.basename(dir)) !== key(item.name)) {
        return yield* Effect.fail(new Error("skill directory must match the skill name"))
      }
      const matches = (yield* InstanceState.get(discovered)).matches
      const fixed = ProductProfile.chipmate
        ? [ProductProfile.project(ctx.worktree === "/" ? ctx.directory : ctx.worktree), ProductProfile.config()!].find(
            (root) => path.join(root, "skills", item.name, "SKILL.md") === resolved,
          )
        : undefined
      const match = fixed ? { scanRoot: fixed } : matches.find((match) => path.resolve(match.path) === resolved)
      if (!match) return yield* Effect.fail(new Error("skill is not present in the current discovery snapshot"))
      const nested = matches.some((match) => {
        if (path.resolve(match.path) === resolved) return false
        const relative = path.relative(dir, path.resolve(match.path))
        return (
          relative !== "" && relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative)
        )
      })
      if (nested) return yield* Effect.fail(new Error("skill directory contains another discovered skill"))
      for (const cache of [path.join(global.cache, "builtin-skills"), path.join(global.cache, "skills")]) {
        const relative = path.relative(cache, dir)
        if (
          relative === "" ||
          (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))
        ) {
          return yield* Effect.fail(new Error("cannot remove cached skill content"))
        }
      }
      if (path.basename(resolved) !== "SKILL.md") {
        return yield* Effect.fail(new Error("skill location must point to SKILL.md"))
      }
      const root = path.resolve(match.scanRoot)
      const relative = path.relative(root, dir)
      if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
        return yield* Effect.fail(new Error("skill directory escaped its discovery root"))
      }
      const chain = relative
        .split(path.sep)
        .filter(Boolean)
        .reduce<string[]>((items, part) => [...items, path.join(items.at(-1) ?? root, part)], [root])
      const stats = yield* Effect.tryPromise({
        try: () => Promise.all([...chain.map((item) => lstat(item)), lstat(resolved)]),
        catch: (err) => (err instanceof Error ? err : new Error(String(err))),
      })
      if (stats.some((stat) => stat.isSymbolicLink())) {
        return yield* Effect.fail(new Error("cannot remove a skill through a symbolic link"))
      }

      if (fixed) {
        yield* Effect.tryPromise({
          try: async () => {
            const base = path.dirname(dir)
            const selected = expected ?? await skillWriteSnapshot(base, item.name)
            await replaceSkillDirectory({
              base, id: item.name, recovery: ProductProfile.config()!,
              check: () => checkSkillWriteSnapshot(base, item.name, selected),
            })
          },
          catch: (err) => (err instanceof Error ? err : new Error(String(err))),
        }).pipe(Effect.uninterruptible)
        yield* refresh(scope)
        return
      }
      yield* removeDiscoveredSkill().pipe(Effect.uninterruptible)

      function removeDiscoveredSkill() {
        return Effect.gen(function* () {
          const tomb = path.join(dir, `.SKILL.md.removing-${randomUUID()}`)
          yield* Effect.tryPromise({
            try: () => rename(resolved, tomb),
            catch: (err) => (err instanceof Error ? err : new Error(String(err))),
          })

          yield* Effect.gen(function* () {
            yield* refresh(scope)
            const present = Object.values((yield* InstanceState.get(state)).skills).some(
              (skill) => path.resolve(skill.location) === resolved,
            )
            if (present) {
              return yield* Effect.fail(new Error("skill remained discoverable after removal"))
            }
          }).pipe(
            Effect.catch((err) =>
              Effect.gen(function* () {
                yield* Effect.tryPromise({
                  try: () => rename(tomb, resolved),
                  catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
                })
                yield* refresh(scope)
                return yield* Effect.fail(err)
              }),
            ),
          )

          yield* Effect.tryPromise({
            try: async () => {
              await rm(dir, { recursive: true, force: false })
              await lstat(dir).then(
                () => Promise.reject(new Error("skill directory still exists after removal")),
                (err: NodeJS.ErrnoException) => {
                  if (err.code !== "ENOENT") return Promise.reject(err)
                },
              )
            },
            catch: (err) => (err instanceof Error ? err : new Error(String(err))),
          }).pipe(
            Effect.catch((err) =>
              Effect.gen(function* () {
                yield* Effect.tryPromise({
                  try: () => rename(tomb, resolved),
                  catch: (cause) =>
                    new Error(
                      `failed to remove skill directory: ${err.message}; rollback failed: ${cause instanceof Error ? cause.message : String(cause)}`,
                    ),
                })
                yield* refresh(scope)
                return yield* Effect.fail(new Error(`failed to remove skill directory: ${err.message}`))
              }),
            ),
          )
        })
      }
    })
    // chipmate_change end

    return Service.of({ get, resolve, require, all, dirs, available, refresh, remove }) // chipmate_change
  }),
)

export function fmt(list: Info[], opts: { verbose: boolean }) {
  const described = list.filter((skill) => skill.description !== undefined)
  if (described.length === 0) return "No skills are currently available."
  if (opts.verbose) {
    return [
      "<available_skills>",
      ...described
        .toSorted((a, b) => a.name.localeCompare(b.name))
        .flatMap((skill) => [
          "  <skill>",
          `    <name>${skill.name}</name>`,
          `    <description>${skill.description}</description>`,
          `    <location>${escapeHtml(skill.location)}</location>`,
          "  </skill>",
        ]),
      "</available_skills>",
    ].join("\n")
  }

  return [
    "## Available Skills",
    ...described
      .toSorted((a, b) => a.name.localeCompare(b.name))
      .map((skill) => `- **${skill.name}**: ${skill.description}`),
  ].join("\n")
}

export const node = LayerNode.make({
  service: Service,
  layer: layer,
  deps: [Discovery.node, Config.node, EventV2Bridge.node, FSUtil.node, Global.node, RuntimeFlags.node, Git.node, Bus.node], // chipmate_change
})
export const defaultLayer = Layer.suspend(() => AppNodeBuilder.build(node))

export * as Skill from "."
