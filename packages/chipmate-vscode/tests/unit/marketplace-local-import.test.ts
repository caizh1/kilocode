import { recoverSkillWrite } from "@opencode-ai/core/chipmate/skill-write"
import { MarketplaceInstaller } from "../../src/services/marketplace/installer"
import { MarketplacePaths } from "../../src/services/marketplace/paths"
import { localImportVersion } from "../../src/services/marketplace/local-import-registry"
import { describe, expect, it } from "bun:test"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { discoverSkillCandidates } from "@chipmate/skill-spec/node"
import { LocalSkillImporter } from "../../src/services/marketplace/local-import"
import type { LocalSkillRecord } from "../../src/services/marketplace/types"

class Records {
  readonly items: LocalSkillRecord[] = []

  workspaceId(dir: string | undefined) {
    return dir ? "workspace-test-hash" : undefined
  }

  async getStrict(id: string, scope: "global" | "project", workspaceId?: string) {
    return this.items.findLast(
      (item) => item.skillId === id && item.scope === scope && item.workspaceId === workspaceId,
    )
  }

  async cas(
    id: string,
    scope: "global" | "project",
    workspaceId: string | undefined,
    before: LocalSkillRecord | undefined,
    after: LocalSkillRecord,
  ) {
    if (JSON.stringify(await this.getStrict(id, scope, workspaceId)) !== JSON.stringify(before)) return false
    await this.put(after)
    return true
  }

  async put(item: LocalSkillRecord) {
    this.items.push(structuredClone(item))
  }
}

describe("local Skill import transactions", () => {
  it("installs project and global snapshots without modifying or leaking the source", async () => {
    await fixture(async ({ root, source, project, home }) => {
      const records = new Records()
      const importer = new LocalSkillImporter(records, undefined, undefined, home)
      const before = await fs.readFile(path.join(source, "SKILL.md"))
      const preview = await importer.preview(source, project)
      expect(preview.projectAvailable).toBe(true)
      expect(preview.candidates).toHaveLength(1)
      expect(preview.candidates[0]?.conflicts.map((item) => item.scope)).toEqual(["project", "global"])

      const projectResult = await importer.install(
        {
          token: preview.token,
          candidateIds: [preview.candidates[0]!.key],
          scope: "project",
          replaceIds: [],
        },
        project,
      )
      expect(projectResult.items).toEqual([{ id: "portable-skill", status: "installed" }])
      const target = path.join(project, ".chipmate-v2", "skills", "portable-skill")
      expect((await discoverSkillCandidates(target))[0]?.snapshot.valid).toBe(true)
      expect(await fs.readFile(path.join(source, "SKILL.md"))).toEqual(before)
      await expect(fs.access(path.join(source, "skill.json"))).rejects.toThrow()

      const globalPreview = await importer.preview(source, project)
      const globalResult = await importer.install(
        {
          token: globalPreview.token,
          candidateIds: [globalPreview.candidates[0]!.key],
          scope: "global",
          replaceIds: [],
        },
        project,
      )
      expect(globalResult.items[0]?.status).toBe("installed")
      expect(
        (await discoverSkillCandidates(path.join(home, ".chipmate-v2", "skills", "portable-skill")))[0]?.snapshot.valid,
      ).toBe(true)
      expect(records.items).toHaveLength(2)
      expect(records.items[0]?.sourceSha256).toHaveLength(64)
      expect(records.items[0]?.installedSha256).toHaveLength(64)
      expect(records.items[0]?.sourceSha256).not.toBe(records.items[0]?.installedSha256)
      const serialized = JSON.stringify(records.items)
      expect(serialized).not.toContain(root)
      expect(serialized).not.toContain(project)
      expect(serialized).not.toContain(os.userInfo().username)
      expect(records.items[0]?.sourceLabel).toBe(path.basename(source))
    })
  })

  it("deduplicates equal content and requires explicit replacement for changed content", async () => {
    await fixture(async ({ source, project, home }) => {
      const importer = new LocalSkillImporter(new Records(), undefined, undefined, home)
      const first = await importer.preview(source, project)
      await importer.install(
        { token: first.token, candidateIds: [first.candidates[0]!.key], scope: "project", replaceIds: [] },
        project,
      )

      const same = await importer.preview(source, project)
      expect(same.candidates[0]?.conflicts.find((item) => item.scope === "project")?.state).toBe("same")
      const unchanged = await importer.install(
        { token: same.token, candidateIds: [same.candidates[0]!.key], scope: "project", replaceIds: [] },
        project,
      )
      expect(unchanged.items[0]?.status).toBe("unchanged")

      await fs.writeFile(path.join(source, "references", "guide.md"), "changed guide\n")
      const changed = await importer.preview(source, project)
      expect(changed.candidates[0]?.conflicts.find((item) => item.scope === "project")?.state).toBe("different")
      const skipped = await importer.install(
        { token: changed.token, candidateIds: [changed.candidates[0]!.key], scope: "project", replaceIds: [] },
        project,
      )
      expect(skipped.items[0]?.status).toBe("skipped")

      const replacement = await importer.preview(source, project)
      const installed = await importer.install(
        {
          token: replacement.token,
          candidateIds: [replacement.candidates[0]!.key],
          scope: "project",
          replaceIds: [replacement.candidates[0]!.key],
        },
        project,
      )
      expect(installed.items[0]?.status).toBe("installed")
      expect(
        await fs.readFile(
          path.join(project, ".chipmate-v2", "skills", "portable-skill", "references", "guide.md"),
          "utf8",
        ),
      ).toBe("changed guide\n")
      expect(
        (await fs.readdir(path.join(project, ".chipmate-v2", "skills"))).some((name) => name.startsWith(".backup-")),
      ).toBe(false)
    })
  })

  it("reports managed conflicts, rolls back a failed item, and continues the batch", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "chipmate-local-import-batch-"))
    try {
      const source = path.join(root, "source")
      const project = path.join(root, "project")
      const home = path.join(root, "home")
      await skill(path.join(source, "bad"), "bad-skill", "Bad instructions")
      await skill(path.join(source, "good"), "good-skill", "Good instructions")
      await fs.mkdir(path.join(project, ".chipmate-v2", "skills", "bad-skill"), { recursive: true })
      await fs.writeFile(
        path.join(project, ".chipmate-v2", "skills", "bad-skill", "SKILL.md"),
        markdown("bad-skill", "Old managed instructions"),
      )
      const records = new Records()
      records.put = async (item) => {
        if (item.skillId === "bad-skill") throw new Error("registry unavailable")
        records.items.push(structuredClone(item))
      }
      const importer = new LocalSkillImporter(records, async (id) => id === "bad-skill", undefined, home)
      const preview = await importer.preview(source, project)
      const bad = preview.candidates.find((item) => item.id === "bad-skill")!
      expect(bad.conflicts.find((item) => item.scope === "project")?.state).toBe("managed")
      const result = await importer.install(
        {
          token: preview.token,
          candidateIds: preview.candidates.map((item) => item.key),
          scope: "project",
          replaceIds: [bad.key],
        },
        project,
      )
      expect(result.items.find((item) => item.id === "bad-skill")?.status).toBe("failed")
      expect(result.items.find((item) => item.id === "good-skill")?.status).toBe("installed")
      expect(
        await fs.readFile(path.join(project, ".chipmate-v2", "skills", "bad-skill", "SKILL.md"), "utf8"),
      ).toContain("Old managed instructions")
      expect(
        (await discoverSkillCandidates(path.join(project, ".chipmate-v2", "skills", "good-skill")))[0]?.snapshot.valid,
      ).toBe(true)
    } finally {
      await fs.rm(root, { recursive: true, force: true })
    }
  })

  it("登记落盘后终止进程，原版本可加载且可以继续卸载", async () => {
    await fixture(async ({ root, source, project }) => {
      const packageDir = path.resolve(import.meta.dir, "../..")
      const child = Bun.spawn(
        [
          process.execPath,
          "--preload",
          path.join(packageDir, "tests/setup/vscode-mock.ts"),
          path.join(packageDir, "tests/fixtures/skill-interrupted-import.ts"),
          root,
          source,
          project,
        ],
        { stderr: "inherit", stdout: "pipe" },
      )
      const reader = child.stdout.getReader()
      try {
        const result = await reader.read()
        expect(new TextDecoder().decode(result.value)).toContain("登记已持久化")
      } finally {
        child.kill("SIGKILL")
        await child.exited
        reader.releaseLock()
      }

      const storage = path.join(root, "profile")
      const profile = path.join(storage, "config")
      const id = "portable-skill"
      const paths = new MarketplacePaths(profile)
      const base = paths.skillsDir("project", project)
      const target = path.join(base, id)
      const registry = JSON.parse(
        await fs.readFile(path.join(storage, "marketplace", "local-imports.json"), "utf8"),
      ) as Record<string, LocalSkillRecord>
      const [entry] = Object.values(registry)
      expect(entry?.installedSha256).toBe((await discoverSkillCandidates(target))[0]?.snapshot.snapshotSha256)
      const read = async () => localImportVersion(entry)
      const manifest = path.join(target, "SKILL.md")
      const original = await fs.readFile(manifest, "utf8")
      await expect(
        recoverSkillWrite(base, id, profile, async () => {
          throw new Error("注入登记表读取失败")
        }),
      ).resolves.toBe("recovery")
      expect(await fs.readFile(manifest, "utf8")).toBe(original)
      const edited = original + "\n手动补充的步骤\n"
      await fs.writeFile(manifest, edited)
      await expect(recoverSkillWrite(base, id, profile, read)).resolves.toBe("recovery")
      expect(await fs.readFile(manifest, "utf8")).toBe(edited)
      await fs.writeFile(manifest, original)
      await expect(recoverSkillWrite(base, id, profile, read)).resolves.toBe("done")
      expect(await fs.readFile(manifest, "utf8")).toContain("Portable instructions")
      expect((await new MarketplaceInstaller(paths).removeSkill({ id }, "project", project, manifest)).success).toBe(
        true,
      )
      await expect(fs.stat(manifest)).rejects.toHaveProperty("code", "ENOENT")
    })
  })

  it("三次登记失败回滚后不遗留暂存正文", async () => {
    await fixture(async ({ source, project, home }) => {
      const records = new Records()
      records.put = async () => {
        throw new Error("注入登记表写入失败")
      }
      const importer = new LocalSkillImporter(records, undefined, undefined, home)
      const base = path.join(project, ".chipmate-v2", "skills")
      const manifest = path.join(base, "portable-skill", "SKILL.md")
      await fs.mkdir(path.dirname(manifest), { recursive: true })
      await fs.writeFile(manifest, markdown("portable-skill", "旧版不能被替换"))
      for (let index = 0; index < 3; index++) {
        const preview = await importer.preview(source, project)
        const key = preview.candidates[0]!.key
        const result = await importer.install(
          { token: preview.token, scope: "project", candidateIds: [key], replaceIds: [key] },
          project,
        )
        expect(result.items[0]?.status).toBe("failed")
        expect(await fs.readFile(manifest, "utf8")).toContain("旧版不能被替换")
      }
      expect((await fs.readdir(base)).filter((name) => name.startsWith(".discard-"))).toEqual([])
    })
  })

  it("cancellation lets the active item finish and skips subsequent items", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "chipmate-local-import-cancel-"))
    try {
      const source = path.join(root, "source")
      const project = path.join(root, "project")
      await skill(path.join(source, "one"), "one-skill", "One instructions")
      await skill(path.join(source, "two"), "two-skill", "Two instructions")
      let importer: LocalSkillImporter
      importer = new LocalSkillImporter(
        new Records(),
        undefined,
        (progress) => {
          if (progress.completed === 1) importer.cancel(progress.token)
        },
        path.join(root, "home"),
      )
      const preview = await importer.preview(source, project)
      const result = await importer.install(
        {
          token: preview.token,
          candidateIds: preview.candidates.map((item) => item.key),
          scope: "project",
          replaceIds: [],
        },
        project,
      )
      expect(result.items[0]?.status).toBe("installed")
      expect(result.items[1]?.status).toBe("skipped")
    } finally {
      await fs.rm(root, { recursive: true, force: true })
    }
  })
})

async function fixture(run: (value: { root: string; source: string; project: string; home: string }) => Promise<void>) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "chipmate-local-import-"))
  const source = path.join(root, "source-skill")
  const project = path.join(root, "project")
  const home = path.join(root, "home")
  try {
    await skill(source, "portable-skill", "Portable instructions")
    await run({ root, source, project, home })
  } finally {
    await fs.rm(root, { recursive: true, force: true })
  }
}

async function skill(dir: string, name: string, description: string) {
  await fs.mkdir(path.join(dir, "references"), { recursive: true })
  await fs.writeFile(path.join(dir, "SKILL.md"), markdown(name, description))
  await fs.writeFile(path.join(dir, "references", "guide.md"), "source guide\n")
}

function markdown(name: string, description: string) {
  return `---\nname: ${name}\ndescription: ${description}\n---\n\n# ${name}\n\nUse this Skill to produce actionable engineering output.\n`
}

it("QA-037 修复元数据改名同时更新归档身份且不改来源", async () => {
  await fixture(async ({ source, project, home }) => {
    const records = new Records()
    const importer = new LocalSkillImporter(records, undefined, undefined, home)
    const preview = await importer.preview(source, project)
    const key = preview.candidates[0]!.key
    const result = await importer.install(
      {
        token: preview.token,
        candidateIds: [key],
        replaceIds: [],
        scope: "project",
        repairs: { [key]: { name: "renamed-skill" } },
      },
      project,
    )
    expect(result.items).toEqual([{ id: "renamed-skill", status: "installed" }])
    const target = path.join(project, ".chipmate-v2", "skills", "renamed-skill")
    expect(JSON.parse(await fs.readFile(path.join(target, "skill.json"), "utf8")).id).toBe("renamed-skill")
    expect((await discoverSkillCandidates(target))[0]?.snapshot.valid).toBe(true)
    expect(await fs.readFile(path.join(source, "SKILL.md"), "utf8")).toContain("portable-skill")
  })
})
