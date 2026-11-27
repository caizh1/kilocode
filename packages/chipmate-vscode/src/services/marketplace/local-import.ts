import { randomUUID } from "crypto"
import { isSkillId, normalizeSkillId } from "@opencode-ai/core/chipmate/skill-identity"
import * as fs from "fs/promises"
import * as os from "os"
import * as path from "path"
import {
  SKILL_SPEC_VERSION,
  readPortableMetadata,
  readSkillArchive,
  repairPortableMetadata,
  validateSkillFiles,
} from "@chipmate/skill-spec"
import { discoverSkillCandidates, type SkillCandidate } from "@chipmate/skill-spec/node"
import type {
  SkillImportCandidate,
  LocalSkillConflict,
  SkillImportPreview,
  LocalSkillImportProgress,
  SkillImportResult,
  SkillImportSelection,
} from "./types"
import { localImportVersion, type LocalImportRegistry } from "./local-import-registry"
import {
  checkSkillWriteSnapshot,
  recoverSkillWrite,
  replaceSkillDirectory,
  skillVersionConflict,
  skillWriteSnapshot,
  type SkillWriteVersion,
} from "@opencode-ai/core/chipmate/skill-write"

const TTL = 10 * 60 * 1_000

interface Run {
  expires: number
  candidates: SkillCandidate[]
  cancelled: boolean
  installing: boolean
  project: string | undefined
  versions: Map<string, Partial<Record<"global" | "project", SkillWriteVersion>>>
}

type Store = Pick<LocalImportRegistry, "workspaceId" | "getStrict" | "cas">

export class LocalSkillImporter {
  private readonly runs = new Map<string, Run>()

  constructor(
    private readonly registry: Store,
    private readonly managed?: (id: string, scope: "global" | "project", project?: string) => Promise<boolean>,
    private readonly progress?: (value: LocalSkillImportProgress) => void,
    home = os.homedir(),
    private readonly global = path.join(home, ".chipmate-v2"),
  ) {}

  async preview(source: string, project: string | undefined): Promise<SkillImportPreview> {
    this.clean()
    const candidates = await discoverSkillCandidates(source)
    const token = randomUUID()
    const expires = Date.now() + TTL
    const run: Run = { expires, candidates, cancelled: false, installing: false, project, versions: new Map() }
    const items = await Promise.all(candidates.map((item) => this.item(item, project, run)))
    this.runs.set(token, run)
    return {
      token,
      expiresAt: new Date(expires).toISOString(),
      projectAvailable: Boolean(project),
      candidates: items,
    }
  }

  async install(selection: SkillImportSelection, project: string | undefined): Promise<SkillImportResult> {
    this.clean()
    const run = this.runs.get(selection.token)
    if (!run || run.installing || run.expires <= Date.now())
      throw new Error("Local Skill import preview expired; select the source again")
    if (selection.scope === "project" && !project) throw new Error("No workspace is available for project import")
    if (selection.scope === "project" && run.project !== project) throw new Error("工作区已经变化，请重新预览")
    const selected = new Set(selection.candidateIds)
    const replace = new Set(selection.replaceIds)
    const items = [] as SkillImportResult["items"]
    const total = run.candidates.filter((item) => selected.has(item.key)).length
    run.installing = true
    try {
      for (const original of run.candidates) {
        if (!selected.has(original.key)) continue
        try {
          const candidate = repaired(original, selection.repairs?.[original.key])
          this.progress?.({ token: selection.token, current: candidate.id, completed: items.length, total })
          if (run.cancelled) {
            items.push({ id: candidate.id, status: "skipped", error: "Import cancelled" })
            continue
          }
          if (!candidate.snapshot.valid) {
            items.push({ id: candidate.id, status: "failed", error: "Skill validation failed" })
            continue
          }
          const expected =
            candidate.id === original.id ? run.versions.get(original.key)?.[selection.scope] : { digest: null }
          if (!expected) throw new Error(skillVersionConflict)
          items.push(await this.write(candidate, selection.scope, project, replace.has(candidate.key), expected))
        } catch (err) {
          items.push({ id: original.id, status: "failed", error: message(err) })
        }
      }
      this.progress?.({ token: selection.token, current: "", completed: items.length, total })
      return { token: selection.token, items }
    } finally {
      this.runs.delete(selection.token)
    }
  }

  cancel(token: string) {
    const run = this.runs.get(token)
    if (!run) return
    if (run.installing) run.cancelled = true
    else this.runs.delete(token)
  }

  dispose() {
    this.runs.clear()
  }

  private async item(candidate: SkillCandidate, project: string | undefined, run: Run): Promise<SkillImportCandidate> {
    const scopes: Array<"project" | "global"> = project ? ["project", "global"] : ["global"]
    const versions: Partial<Record<"project" | "global", SkillWriteVersion>> = {}
    run.versions.set(candidate.key, versions)
    const conflicts = await Promise.all(
      scopes.map(async (scope) => {
        if (!isSkillId(candidate.id)) return { scope, state: "none" } as const
        const base = this.base(scope, project)
        const workspaceId = this.registry.workspaceId(scope === "project" ? project : undefined)
        const read = async () => localImportVersion(await this.registry.getStrict(candidate.id, scope, workspaceId))
        await recoverSkillWrite(base, candidate.id, this.global, read)
        const expected = await skillWriteSnapshot(base, candidate.id).catch(() => undefined)
        const conflict = await this.conflict(candidate, scope, project)
        if (expected) {
          const stable = await checkSkillWriteSnapshot(base, candidate.id, expected).then(
            () => true,
            () => false,
          )
          if (stable) versions[scope] = expected
        }
        return conflict
      }),
    )
    return {
      key: candidate.key,
      id: candidate.id,
      name: candidate.name,
      description: candidate.description,
      sourceKind: candidate.sourceKind,
      sourceLabel: candidate.sourceLabel,
      hints: candidate.hints,
      fileCount: candidate.fileCount,
      totalBytes: candidate.totalBytes,
      valid: candidate.snapshot.valid,
      snapshotSha256: candidate.snapshot.snapshotSha256,
      repairs: candidate.repairs,
      issues: candidate.snapshot.issues,
      conflicts,
    }
  }

  private async conflict(
    candidate: SkillCandidate,
    scope: "global" | "project",
    project: string | undefined,
  ): Promise<LocalSkillConflict> {
    const target = this.target(candidate.id, scope, project)
    if (!(await exists(target))) return { scope, state: "none" }
    const installed = await discoverSkillCandidates(target).catch(() => [])
    const sha = installed[0]?.snapshot.snapshotSha256
    if (sha === candidate.snapshot.snapshotSha256) return { scope, state: "same", installedSha256: sha }
    const managed = await this.managed?.(candidate.id, scope, scope === "project" ? project : undefined)
    return {
      scope,
      state: managed ? "managed" : "different",
      ...(sha ? { installedSha256: sha } : {}),
    }
  }

  private async write(
    candidate: SkillCandidate,
    scope: "global" | "project",
    project: string | undefined,
    replace: boolean,
    expected: SkillWriteVersion,
  ): Promise<SkillImportResult["items"][number]> {
    const base = this.base(scope, project)
    const target = this.target(candidate.id, scope, project)
    await fs.mkdir(base, { recursive: true })
    const workspaceId = this.registry.workspaceId(scope === "project" ? project : undefined)
    const registered = () => this.registry.getStrict(candidate.id, scope, workspaceId)
    const read = async () => localImportVersion(await registered())
    await checkSkillWriteSnapshot(base, candidate.id, expected)
    const current = await this.conflict(candidate, scope, project)
    if (current.state === "same") {
      await checkSkillWriteSnapshot(base, candidate.id, expected)
      return { id: candidate.id, status: "unchanged" }
    }
    if (current.state !== "none" && !replace)
      return { id: candidate.id, status: "skipped", error: "Replace was not confirmed" }

    const stage = await fs.mkdtemp(path.join(base, `.import-${candidate.id}-`))
    try {
      for (const file of candidate.files) {
        const output = path.join(stage, ...file.path.split("/"))
        await fs.mkdir(path.dirname(output), { recursive: true })
        await fs.writeFile(output, file.data, { mode: file.mode ?? 0o644 })
      }
      const verified = await discoverSkillCandidates(stage)
      if (verified.length !== 1 || !verified[0]?.snapshot.valid)
        throw new Error("Installed snapshot failed final validation")
      if (verified[0].snapshot.snapshotSha256 !== candidate.snapshot.snapshotSha256)
        throw new Error("Installed snapshot hash changed during staging")
      const before = await registered()
      const after = {
        version: 1 as const,
        skillId: candidate.id,
        scope,
        ...(workspaceId ? { workspaceId } : {}),
        sourceKind: candidate.sourceKind,
        sourceLabel: candidate.sourceLabel,
        sourceSha256: candidate.sourceSha256,
        installedSha256: candidate.snapshot.snapshotSha256,
        specVersion: SKILL_SPEC_VERSION,
        hints: candidate.hints,
        importedAt: new Date().toISOString(),
      }
      await replaceSkillDirectory({
        base,
        id: candidate.id,
        recovery: this.global,
        registry: { read, before: localImportVersion(before), after: localImportVersion(after)! },
        stage,
        check: () => checkSkillWriteSnapshot(base, candidate.id, expected),
        verify: async () => {
          if (!(await this.registry.cas(candidate.id, scope, workspaceId, before, after))) {
            throw new Error("Skill 登记在导入确认后已变更")
          }
        },
      })
      return { id: candidate.id, status: "installed" }
    } finally {
      await fs.rm(stage, { recursive: true, force: true }).catch((err) => {
        console.warn("[ChipMate New] Local Skill staging cleanup failed:", err)
      })
    }
  }

  private target(id: string, scope: "global" | "project", project: string | undefined) {
    return path.join(this.base(scope, project), id)
  }

  private base(scope: "global" | "project", project: string | undefined) {
    if (scope === "global") return path.join(this.global, "skills")
    if (!project) throw new Error("No workspace is available for project import")
    return path.join(project, ".chipmate-v2", "skills")
  }

  private clean() {
    const now = Date.now()
    for (const [token, run] of this.runs) if (run.expires <= now) this.runs.delete(token)
  }
}

function repaired(candidate: SkillCandidate, values: { name?: string; description?: string } | undefined) {
  if (!values?.name && !values?.description) return candidate
  const file = candidate.files.find((item) => item.path === "SKILL.md")
  if (!file) return candidate
  const current = readPortableMetadata(file.data.toString("utf8"))
  const name = normalizeSkillId(values.name?.trim() || current.name || candidate.name) || "skill"
  const description = values.description?.trim() || current.description || candidate.description
  const files = candidate.files.map((item) =>
    item.path === "SKILL.md"
      ? { ...item, data: Buffer.from(repairPortableMetadata(item.data.toString("utf8"), { name, description })) }
      : item.path === "skill.json"
        ? {
            ...item,
            data: Buffer.from(JSON.stringify({ ...JSON.parse(item.data.toString("utf8")), id: name }, null, 2) + "\n"),
          }
        : item,
  )
  const snapshot = validateSkillFiles(name, files)
  return {
    ...candidate,
    id: snapshot.spec.id,
    name,
    description,
    files: readSkillArchive(snapshot.archive),
    snapshot,
  }
}

async function exists(file: string) {
  try {
    await fs.access(file)
    return true
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return false
    throw err
  }
}

function message(err: unknown) {
  return err instanceof Error ? err.message : String(err)
}
