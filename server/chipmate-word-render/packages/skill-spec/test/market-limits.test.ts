import assert from "node:assert/strict"
import { deflateRawSync } from "node:zlib"
import test from "node:test"
import { skill, source, zip, fixtureId, assertContents } from "../../../test-support/fixtures.ts"
import { validateSkillArchive } from "../src/index.ts"
import { pathError } from "../src/paths.ts"

for (const [id, delta] of [["H07", -1], ["H08", 0], ["H09", 1]] as const) {
  test(`${id}〔解析〕最终文件内容合计一百MiB边界${delta}`, async () => {
    const base = skill()
    const target = 100 * 1024 * 1024 + delta - base.reduce((sum, file) => sum + file.data.length, 0)
    const files = [...base]
    let remaining = target
    for (let index = 0; remaining > 0; index++) {
      const size = Math.min(10 * 1024 * 1024, remaining)
      files.push(source(`resources/large-${index}.txt`, Buffer.alloc(size, 65)))
      remaining -= size
    }
    const result = validateSkillArchive(await zip(files))
    assert.equal(result.valid, delta <= 0, JSON.stringify(result.issues))
    if (delta <= 0) {
      assertContents(result.archive, files)
      assert.equal(validateSkillArchive(result.archive).snapshotSha256, result.snapshotSha256)
    } else assert.ok(result.issues.some((item) => item.code === "security-total-size"))
  })
}

for (const [id, delta] of [["H10", -1], ["H11", 0], ["H12", 1]] as const) {
  test(`${id}〔解析〕真实ZIP总上传长度五十MiB边界${delta}`, async () => {
    // 合法的无压缩 ZIP 通过文件负载精确达到目标长度，不靠追加无效垃圾。
    const placeholder = Array.from({ length: 5 }, (_, index) => source(`resources/data-${index}.txt`, ""))
    const base = await zip([...skill(), ...placeholder], "", "STORE")
    let remaining = 50 * 1024 * 1024 + delta - base.length
    const files = [...skill(), ...placeholder.map((file) => {
      const size = Math.min(10 * 1024 * 1024, remaining)
      remaining -= size
      return source(file.path, Buffer.alloc(size, 65))
    })]
    assert.equal(remaining, 0)
    const archive = await zip(files, "", "STORE")
    assert.equal(archive.length, 50 * 1024 * 1024 + delta)
    if (delta > 0) { assert.throws(() => validateSkillArchive(archive), /50 MiB/); return }
    const result = validateSkillArchive(archive)
    assert.equal(result.valid, true)
    assert.equal(result.spec.id, fixtureId)
  })
}

test("G10,G11,G12〔解析〕路径字节数和组件边界具有确定判定", () => {
  for (const size of [254, 255, 256]) assert.equal(pathError("a".repeat(size)) === undefined, size <= 255)
  for (const size of [1023, 1024, 1025]) {
    const prefix = `${"a".repeat(200)}/`.repeat(5)
    const path = prefix + "b".repeat(size - prefix.length)
    assert.equal(Buffer.byteLength(path), size)
    assert.equal(pathError(path) === undefined, size <= 1024)
  }
})

test("M10〔解析〕高压缩率有效文本允许，超出资源上限的归档拒绝", async () => {
  const repetitive = Buffer.alloc(2 * 1024 * 1024, 65)
  assert.ok(repetitive.length / deflateRawSync(repetitive).length > 1000)
  const result = validateSkillArchive(await zip(skill(fixtureId, [source("resources/repeated.txt", repetitive)])))
  assert.equal(result.valid, true, "压缩率本身不代表内容危险，按有界展开大小保护")
})
