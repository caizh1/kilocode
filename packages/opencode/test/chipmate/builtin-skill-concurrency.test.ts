import { expect, test } from "bun:test"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { materializeBuiltinSkill } from "../../src/chipmate/skills/materialize"

test("双项目同时准备技能及跨版本重开均能读到各自完整的文件", async () => {
  const cache = await mkdtemp(path.join(os.tmpdir(), "chipmate-skill-race-"))
  try {
    const bundle = (content: string) => ({
      name: "sample", description: "并发测试", content,
      files: { "references/one.md": content, "references/two.md": content },
    })
    const versions = Array.from({ length: 24 }, (_, index) => index % 2 ? "第一版" : "第二版")
    const results = await Promise.allSettled(versions.map(version => materializeBuiltinSkill(bundle(version), cache)))
    expect(results.filter(result => result.status === "rejected")).toEqual([])
    for (const [i, result] of results.entries()) {
      if (result.status !== "fulfilled") throw result.reason
      expect(await readFile(result.value, "utf8")).toBe(versions[i])
      for (const file of Object.keys(bundle(versions[i]).files)) {
        expect(await readFile(path.join(path.dirname(result.value), file), "utf8")).toBe(versions[i])
      }
    }
  } finally {
    await rm(cache, { recursive: true, force: true })
  }
})
