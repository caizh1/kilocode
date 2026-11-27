import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import test from "node:test"
import { readSkillArchive, validateSkillFiles } from "@chipmate/skill-spec"
import { validatePublicationArchive } from "../src/archives.ts"
import { archiveSamples } from "../../../test-support/archive-samples.ts"
import { invalidArchiveSamples } from "../../../test-support/archive-invalid-samples.ts"

const samples = archiveSamples()

test("未知内容不能因支持原始 TAR 而冒充有效归档", () => {
  assert.throws(() => validatePublicationArchive(Buffer.from("不是压缩包")), /VALIDATION_FAILED/)
  assert.throws(() => validatePublicationArchive(Buffer.alloc(1024, 97)), /VALIDATION_FAILED/)
})

for (const sample of samples) {
  test(`常见归档 ${sample.name} 保留中文附件并生成一致快照`, () => {
    const result = validatePublicationArchive(sample.data)
    assert.equal(result.valid, true, JSON.stringify(result.issues))
    assert.equal(result.sourceSha256, createHash("sha256").update(sample.data).digest("hex"))
    const files = readSkillArchive(result.archive)
    assert.equal(files.find((file) => file.path === "resources/guide.txt")?.data.toString(), "压缩格式转换后必须完整保留这份中文资料。\n")
    assert.equal(result.snapshotSha256, validatePublicationArchive(samples[0]!.data).snapshotSha256)
  })
}

for (const sample of invalidArchiveSamples) {
  test(`拒绝危险或不完整归档：${sample.name}`, () => {
    try {
      assert.equal(validatePublicationArchive(sample.data).valid, false)
    } catch (error) {
      assert.match(String(error), /VALIDATION_FAILED/)
    }
  })
}

test("新压缩格式不能通过改名隐藏在技能附件中", () => {
  // 使用有效 ZIP 样本中的主文件，逐一把其他压缩格式伪装成普通附件。
  for (const sample of samples.filter((sample) => !sample.name.endsWith(".zip"))) {
    const files = readSkillArchive(validatePublicationArchive(samples[0]!.data).archive)
    const result = validateSkillFiles("archive-demo", [...files, { path: "hidden.data", data: sample.data }])
    assert.equal(result.valid, false, sample.name)
    assert.ok(result.issues.some((issue) => issue.code === "security-nested-archive"), sample.name)
  }
})
