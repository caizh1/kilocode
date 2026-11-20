import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { readFile, readdir, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { execFileSync } from "node:child_process"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import test from "node:test"
import { assertContents, realCorpus, skill, source, tar, zip, type SourceFile } from "../../../test-support/fixtures.ts"
import { validateSkillArchive } from "../src/index.ts"

for (const [name, pinned] of realCorpus) test(`C07,E01,E06〔解析〕固定真实技能语料：${name}`, async () => {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), "../../../../../.chipmate/skills", name)
  const paths = (await readdir(root, { recursive: true, withFileTypes: true })).filter((item) => item.isFile())
    .map((item) => `${item.parentPath}/${item.name}`.slice(root.length + 1)).toSorted()
  const files: SourceFile[] = []
  const fingerprint = createHash("sha256")
  for (const path of paths) {
    const data = await readFile(join(root, path))
    fingerprint.update(path); fingerprint.update("\0"); fingerprint.update(data); fingerprint.update("\0")
    files.push({ path, data })
  }
  assert.equal(fingerprint.digest("hex"), pinned, "真实样本变更需要独立重新审核后更新固定指纹")
  const expected = [...files, source("skill.json", `${JSON.stringify({ id: name, category: "general", tags: [] }, null, 2)}\n`)]
  for (const input of [await zip(files), tar(files)]) {
    const result = validateSkillArchive(input)
    assert.equal(result.valid, true, JSON.stringify(result.issues))
    assertContents(result.archive, expected, name)
  }
})

for (const [id, title, platform] of [["F01", "Windows原生压缩工具", "win32"], ["F02", "macOS压缩工具兼容", "darwin"], ["F03", "Linux原生ZIP工具", "linux"], ["F07", "BSD tar原包", "darwin"], ["F08", "GNU tar原包", "linux"]] as const) {
  test(`${id}〔解析〕${title}`, { skip: process.platform !== platform ? `需要${platform}目标环境，不能用本机模拟冒充` : false }, async () => {
    const root = resolve(".runtime/skill-market/native")
    await mkdir(root, { recursive: true })
    const dir = await mkdtemp(join(root, "case-"))
    const folder = join(dir, "matrix-demo")
    const files = skill("matrix-demo", [source("example/guide.custom")])
    try {
      for (const file of files) { const path = join(folder, file.path); await mkdir(dirname(path), { recursive: true }); await writeFile(path, file.data) }
      const archive = join(dir, id === "F07" || id === "F08" ? "native.tar.gz" : "native.zip")
      if (id === "F07" || id === "F08") execFileSync("tar", ["-czf", archive, "-C", dir, "matrix-demo"], { env: { ...process.env, COPYFILE_DISABLE: "1" } })
      else if (id === "F02") execFileSync("ditto", ["-c", "-k", "--keepParent", folder, archive])
      else if (id === "F01") execFileSync("powershell.exe", ["-NoProfile", "-Command", "Compress-Archive", "-Path", folder, "-DestinationPath", archive])
      else execFileSync("zip", ["-qr", archive, "matrix-demo"], { cwd: dir })
      const result = validateSkillArchive(await readFile(archive))
      assert.equal(result.valid, true)
      assertContents(result.archive, files)
    } finally { await rm(dir, { recursive: true, force: true }) }
  })
}
