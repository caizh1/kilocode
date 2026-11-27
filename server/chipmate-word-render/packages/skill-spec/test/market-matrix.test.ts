import assert from "node:assert/strict"
import { gzipSync, gunzipSync } from "node:zlib"
import test from "node:test"
import { assertContents, images, body, canonicalExpected, contentCases, description, fixtureId, folder, hash, markdown, metadata, skill, source, tar, unpack, zip } from "../../../test-support/fixtures.ts"
import { packSkillFolder, scanSkillFolder } from "../../../apps/web/src/skill-folder.ts"
import { validateSkillArchive } from "../src/index.ts"

const rejection: Record<string, RegExp> = {
  G09: /security-duplicate-path|case-colliding|冲突/, G13: /security-duplicate-path|case-colliding|冲突/,
  G14: /security-path|Unsafe ZIP|Windows/, G15: /security-duplicate-path|冲突/,
  C14: /skill-file-missing|根目录必须/, C15: /skill-file-missing|根目录必须/,
  D13: /metadata-yaml-invalid/, D14: /metadata-json-invalid/, D15: /identity-mismatch/,
}

for (const sample of contentCases()) for (const kind of ["文件夹", "ZIP", "TAR.GZ"] as const) {
  test(`${sample.ids.join(",")}〔解析〕${sample.title}（${kind}）`, async () => {
    const original = sample.files.map((file) => hash(file.data))
    let archive: Buffer
    try {
      archive = kind === "文件夹" ? Buffer.from(await (await packSkillFolder(scanSkillFolder(folder(sample.files)))).arrayBuffer())
        : kind === "ZIP" ? await zip(sample.files) : tar(sample.files)
    } catch (error) {
      if (sample.valid) throw error
      assert.match(String(error), rejection[sample.ids[0]!]!, "拒绝原因必须对应输入缺陷")
      return
    }
    let result: ReturnType<typeof validateSkillArchive>
    try { result = validateSkillArchive(archive) } catch (error) {
      if (sample.valid) throw error
      assert.match(String(error), rejection[sample.ids[0]!]!, "拒绝原因必须对应输入缺陷")
      return
    }
    assert.equal(result.valid, sample.valid, JSON.stringify(result.issues))
    if (!sample.valid) {
      assert.match(result.issues.map((item) => item.code).join(","), rejection[sample.ids[0]!]!)
      return
    }
    assertContents(result.archive, canonicalExpected(sample.files))
    assert.deepEqual(sample.files.map((file) => hash(file.data)), original, "不得修改上传源")
    const again = validateSkillArchive(result.archive)
    assert.equal(again.valid, true)
    assert.equal(again.snapshotSha256, result.snapshotSha256, "下载规范包重传必须稳定")
  })
}

for (const wrapper of ["", "wrapper/", ".claude/skills/matrix-demo/", ".agents/skills/matrix-demo/"]) {
  test(`C09,C10,C11〔解析〕唯一技能根与平台目录包装（${wrapper || "无包装"}）`, async () => {
    for (const archive of [await zip(skill(), wrapper), tar(skill(), wrapper)]) assertContents(validateSkillArchive(archive).archive, skill())
  })
}

test("C12,H14〔解析〕包装外噪音与大量忽略项不改变根和业务配额", async () => {
  const files = [...skill().map((file) => ({ ...file, path: `wrapper/${file.path}` })), ...Array.from({ length: 700 }, (_, index) => source(`__MACOSX/._${index}`)), source(".DS_Store")]
  for (const archive of [await zip(files), tar(files)]) {
    const result = validateSkillArchive(archive)
    assert.equal(result.valid, true)
    assertContents(result.archive, skill())
  }
})

test("D08,D09〔解析〕缺失描述或唯一名称可确定修复，正文保持原样", () => {
  for (const text of [`---\nname: ${fixtureId}\n---\n${body}`, `---\ndescription: ${description}\nid: ${fixtureId}\n---\n${body}`]) {
    const result = validateSkillArchive(tar([source("SKILL.md", text)]))
    assert.equal(result.valid, true)
    const value = unpack(result.archive).find((file) => file.path.endsWith("/SKILL.md"))!.data.toString()
    assert.ok(value.endsWith(body))
    assert.match(value, /name: matrix-demo/)
    assert.ok(result.issues.some((item) => item.code === "frontmatter-normalize"))
  }
})

test("D10,D11,D12〔解析〕多行字段、注释和厂商元数据原样保留", () => {
  const text = markdown.replace(`description: ${description}`, `# 保留注释\ndescription: |\n  第一行\n  第二行\nvendor:\n  custom: 保留自定义字段`)
  const result = validateSkillArchive(tar([source("SKILL.md", text)]))
  assert.equal(result.valid, true)
  const value = unpack(result.archive).find((file) => file.path.endsWith("/SKILL.md"))!.data.toString()
  assert.match(value, /# 保留注释/)
  assert.match(value, /custom: 保留自定义字段/)
  assert.ok(value.endsWith(body))
})

test("D13,D14〔解析〕YAML别名展开及不合法语义版本均准确拒绝", () => {
  const text = markdown.replace(`description: ${description}`, `description: ${description}\na: &a [资源, 资源, 资源]\nb: &b [*a, *a, *a]\nc: [*b, *b, *b, *b, *b]`)
  const result = validateSkillArchive(tar([source("SKILL.md", text)]))
  assert.equal(result.valid, false)
  assert.ok(result.issues.some((item) => item.code === "metadata-yaml-invalid"))
  for (const version of ["01.0.0", "1.0.0-alpha..1", "1.0.0-01", "1.0.0+build..1"]) {
    const invalid = validateSkillArchive(tar(skill(fixtureId, [], version)))
    assert.equal(invalid.valid, false, version)
    assert.ok(invalid.issues.some((item) => item.code === "invalid-semver"))
  }
  for (const version of ["1.0.0-alpha.1", "1.0.0-0", "1.0.0+build.01"]) assert.equal(validateSkillArchive(tar(skill(fixtureId, [], version))).valid, true, version)
})

test("E15,M13〔解析〕静态SVG渐变和内联样式保留，外部资源与CSS逃逸拒绝", () => {
  const safe = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><defs><linearGradient id="color"><stop offset="0" stop-color="red"/></linearGradient></defs><rect width="10" height="10" style="fill:url(#color)"/></svg>'
  const files = skill(fixtureId, [source("assets/diagram.svg", safe)])
  const valid = validateSkillArchive(tar(files))
  assert.equal(valid.valid, true)
  assertContents(valid.archive, files)
  for (const value of [safe.replace("url(#color)", "url(https://example.test/track)"), safe.replace("fill:url(#color)", "fill:u\\72l(https://example.test/track)"), safe.replace("<defs>", "<foreignObject>危险</foreignObject><defs>"), safe.replace("</svg>", "")]) {
    const result = validateSkillArchive(tar(skill(fixtureId, [source("assets/diagram.svg", value)])))
    assert.equal(result.valid, false)
    assert.ok(result.issues.some((item) => item.code === "security-markdown-xss"))
  }
})

for (const [id, format] of [["E08", "JPEG"], ["E09", "WEBP"]] as const) {
  test(`${id}〔解析〕真实编码的${format}图片`, async () => {
    const data = images[format]
    const files = skill(fixtureId, [source(`assets/image.${format === "JPEG" ? "jpg" : "webp"}`, data)])
    for (const archive of [await zip(files), tar(files)]) {
      const result = validateSkillArchive(archive)
      assert.equal(result.valid, true)
      assertContents(result.archive, files)
    }
  })
}

test("E10,E11〔解析〕安全 PDF 和三类 Office 附件完整保留", async () => {
  const pdf = source("assets/guide.pdf", "%PDF-1.4\n1 0 obj\n<<>>\nendobj\nxref\n0 1\n0000000000 65535 f \ntrailer\n<<>>\n%%EOF\n")
  const office = await zip([source("[Content_Types].xml", "<Types/>"), source("_rels/.rels", "<Relationships/>"), source("word/document.xml", "<document/>")])
  const files = skill(fixtureId, [pdf, ...["docx", "xlsx", "pptx"].map((extension) => source(`templates/guide.${extension}`, office))])
  const result = validateSkillArchive(await zip(files))
  assert.equal(result.valid, true)
  assertContents(result.archive, files)
})

for (const format of ["PAX", "GNU", "USTAR"] as const) {
  test(`${format === "PAX" ? "F10" : format === "GNU" ? "F11" : "F09"}〔解析〕独立工具生成${format}格式并保留路径`, () => {
    const files = skill(fixtureId, [source(format === "USTAR" ? `${"a".repeat(80)}/guide.txt` : `assets/${"资料".repeat(40)}.txt`)])
    const result = validateSkillArchive(tar(files, "wrapper/", format))
    assert.equal(result.valid, true)
    assertContents(result.archive, files)
  })
}

for (const compression of ["STORE", "DEFLATE"] as const) for (const platform of ["DOS", "UNIX"] as const) {
  test(`F04,F05,F06,F12〔解析〕ZIP ${platform}/${compression}目录与Unicode条目`, async () => {
    const files = skill(fixtureId, [source("资料/用法.txt")])
    const result = validateSkillArchive(await zip(files, "wrapper/", compression, platform))
    assert.equal(result.valid, true)
    assertContents(result.archive, files)
  })
}

test("F13,F14,F15〔解析〕损坏、截断、加密或分卷 ZIP 精确拒绝", async () => {
  const original = await zip(skill(), "", "STORE")
  const cases = [original.subarray(0, -10), Buffer.from(original), Buffer.from(original), Buffer.from(original)]
  const changed = original.indexOf(Buffer.from("name: matrix-demo"))
  cases[1]![changed] = cases[1]![changed]! ^ 1
  cases[2]!.writeUInt16LE(1, 6)
  cases[2]!.writeUInt16LE(1, cases[2]!.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02])) + 8)
  cases[3]!.writeUInt16LE(1, cases[3]!.length - 18)
  for (const archive of cases) assert.throws(() => validateSkillArchive(archive), /ZIP.*(?:truncated|checksum|Encrypted|Multi-disk)/)
})

for (const [id, size, valid] of [["H01", 499, true], ["H02", 500, true], ["H03", 501, false]] as const) {
  test(`${id}〔解析〕最终有效文件数${size}`, async () => {
    const files = skill(fixtureId, Array.from({ length: size - 2 }, (_, index) => source(`example/${index}.txt`)))
    const result = validateSkillArchive(await zip(files))
    assert.equal(result.valid, valid)
    if (valid) assertContents(result.archive, files)
    else assert.ok(result.issues.some((item) => item.code === "security-file-count"))
  })
}

for (const [id, delta] of [["H04", -1], ["H05", 0], ["H06", 1]] as const) {
  test(`${id}〔解析〕单文件十MiB边界${delta}`, async () => {
    const files = skill(fixtureId, [source("example/large.txt", Buffer.alloc(10 * 1024 * 1024 + delta, 65))])
    if (delta > 0) { await assert.rejects(async () => validateSkillArchive(await zip(files)), /file size limit/); return }
    const result = validateSkillArchive(await zip(files))
    assert.equal(result.valid, true)
    assertContents(result.archive, files)
  })
}

test("H15〔解析〕归档填充和目录头不应消耗业务文件总量", () => {
  const files = skill(fixtureId, [source("example/guide.txt")])
  const result = validateSkillArchive(tar(files))
  assert.equal(result.valid, true)
  assertContents(result.archive, files)
})

test("M07,M08,M09,M10,M11,M12,M13〔解析〕安全反例不被兼容修复放行", async () => {
  const fixtures = [
    source("../escape.txt"), source("/absolute.txt"), source("C:/absolute.txt"),
    source("payload.data", Buffer.from([0x7f, 0x45, 0x4c, 0x46])), source("nested.zip", await zip(skill())),
    source("assets/active.svg", '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>'),
    source("assets/event.svg", '<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"></svg>'),
    source("assets/external.svg", '<svg xmlns="http://www.w3.org/2000/svg"><use href="https://example.test/a.svg"/></svg>'),
    source("guide.md", '<script>alert("活动内容")</script>'),
  ]
  for (const file of fixtures) {
    const input = tar([...skill(), file])
    const result = validateSkillArchive(input)
    assert.equal(result.valid, false, `安全反例被放行：${file.path}`)
  }
  const raw = gunzipSync(tar(skill()))
  raw.write("2", 156)
  raw.fill(32, 148, 156)
  raw.write(`${raw.subarray(0, 512).reduce((sum, byte) => sum + byte, 0).toString(8).padStart(6, "0")}\0 `, 148, "ascii")
  assert.equal(validateSkillArchive(gzipSync(raw)).valid, false)
  assert.throws(() => validateSkillArchive(gzipSync(Buffer.alloc(128 * 1024 * 1024 + 1))), /TAR.GZ/)
})

test("M14〔解析〕合成凭据警告与占位文本区分，不执行脚本", () => {
  const result = validateSkillArchive(tar(skill(fixtureId, [source("example/config.txt", "token=AbCd9K8n7Z6x5W4v3U2t1R0q\n"), source("scripts/never-run.sh", "exit 99\n")])))
  assert.equal(result.valid, true)
  assert.equal(result.risk.level, "medium")
  assert.ok(result.issues.some((issue) => issue.code === "security-secret"))
  const placeholder = validateSkillArchive(tar(skill(fixtureId, [source("example/config.txt", "token=your_example_token\n")])))
  assert.equal(placeholder.risk.level, "none")
})

test("J10,J11,J12,J13〔解析〕独立内容断言能识别删除、截断与错误版本", () => {
  const files = skill(fixtureId, [source("example/guide.custom")])
  const archive = validateSkillArchive(tar(files)).archive
  assertContents(archive, files)
  assert.throws(() => assertContents(archive, files.filter((file) => !file.path.startsWith("example/"))), /清单/)
  assert.throws(() => assertContents(archive, files.map((file) => file.path.startsWith("example/") ? source(file.path, file.data.subarray(0, 2)) : file)), /字节/)
  assert.throws(() => assertContents(archive, files, "wrong-version"), /清单/)
  assert.equal(unpack(archive).find((file) => file.path.endsWith("/skill.json"))!.data.toString(), metadata)
})

test("J11,J12〔解析〕篡改实际归档的附件路径、内容和版本时独立断言必须失败", () => {
  const path = `resources/${"a".repeat(120)}.custom`
  const files = skill(fixtureId, [source("example/guide.custom"), source(path)])
  for (const changed of [
    files.filter((file) => file.path !== path),
    files.map((file) => file.path === path ? { ...file, path: path.slice(0, 100) } : file),
    files.map((file) => file.path === path ? source(file.path, file.data.subarray(0, 1)) : file),
    files.map((file) => file.path === "SKILL.md" ? source(file.path, `${file.data.toString()}\n错误版本`) : file),
  ]) assert.throws(() => assertContents(tar(changed, `${fixtureId}/`), files), /清单|字节/)
})
