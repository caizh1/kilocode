import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import JSZip from "jszip"

export interface SourceFile { path: string; data: Buffer; mode?: number }
export interface ContentCase { ids: string[]; title: string; files: SourceFile[]; valid: boolean; code?: string; wrapper?: string }

export const fixtureId = "matrix-demo"
export const realCorpus = [
  ["documents", "3fc3627f71d34dc58996d8cde0aff789a22a452e1dd88cff759c833c907ce50b"],
  ["source-backed-detail-design", "2c419f8f146e5fd2c394b9b5d4c5f54b90f3e844fbfc4a7b18bfe82d8508c95f"],
  ["chart", "837e991c8c851797124d719339bdfc960b7cea25d1dd2afb741e6cf2ffb87d34"],
  ["gh-issues", "eaf352c721b862c9833d96e248f13f6401bb20f7307d525b7c09b603287f7168"],
] as const
export const description = "读取示例资源并基于事实输出可核对的结果。"
export const body = "\n# 使用说明\n\n请读取 [配套说明](example/guide.custom)，保留证据并输出核验结果。\n"
export const markdown = `---\nname: ${fixtureId}\ndescription: ${description}\n---\n${body}`
export const metadata = `${JSON.stringify({ id: fixtureId, category: "general", tags: [] }, null, 2)}\n`
export const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=", "base64")

export function source(path: string, data: string | Buffer = "配套资源原文\n"): SourceFile {
  return { path, data: Buffer.isBuffer(data) ? data : Buffer.from(data) }
}

export function skill(id = fixtureId, files: SourceFile[] = [], semver?: string) {
  const text = markdown.replace(`name: ${fixtureId}`, `name: ${id}`)
  return [source("SKILL.md", text), source("skill.json", `${JSON.stringify({ id, category: "general", tags: [], ...(semver ? { semver } : {}) }, null, 2)}\n`), ...files]
}

export function folder(files: SourceFile[], root = fixtureId) {
  return files.map((item) => {
    const file = new File([Uint8Array.from(item.data)], item.path.split("/").at(-1)!)
    Object.defineProperty(file, "webkitRelativePath", { value: `${root}/${item.path}` })
    return file
  })
}

export async function zip(files: SourceFile[], wrapper = "", compression: "STORE" | "DEFLATE" = "DEFLATE", platform: "UNIX" | "DOS" = "UNIX") {
  const archive = new JSZip()
  for (const file of files) archive.file(`${wrapper}${file.path}`, file.data, { unixPermissions: file.mode ?? (file.path.startsWith("scripts/") ? 0o100755 : 0o100644), date: new Date("2026-01-01T00:00:00Z") })
  return archive.generateAsync({ type: "nodebuffer", compression, platform })
}

export function tar(files: SourceFile[], wrapper = "", format: "PAX" | "GNU" | "USTAR" = "PAX") {
  const code = `import sys,json,base64,io,tarfile
items=json.load(sys.stdin)
out=io.BytesIO()
with tarfile.open(fileobj=out,mode="w:gz",format=getattr(tarfile,items["format"]+"_FORMAT")) as archive:
 for item in items["files"]:
  data=base64.b64decode(item["data"])
  info=tarfile.TarInfo(items["wrapper"]+item["path"])
  info.size=len(data)
  info.mode=item.get("mode",493 if item["path"].startswith("scripts/") else 420)
  archive.addfile(info,io.BytesIO(data))
sys.stdout.buffer.write(out.getvalue())`
  return execFileSync(process.env.SKILL_MATRIX_PYTHON ?? "python3", ["-c", code], {
    input: JSON.stringify({ format, wrapper, files: files.map((file) => ({ ...file, data: file.data.toString("base64") })) }),
    maxBuffer: 160 * 1024 * 1024,
  })
}

export function unpack(archive: Buffer): SourceFile[] {
  const code = `import sys,tarfile,io,json,base64
with tarfile.open(fileobj=io.BytesIO(sys.stdin.buffer.read()),mode="r:gz") as archive:
 print(json.dumps([{"path":item.name,"data":base64.b64encode(archive.extractfile(item).read()).decode()} for item in archive if item.isfile()]))`
  const files = JSON.parse(execFileSync(process.env.SKILL_MATRIX_PYTHON ?? "python3", ["-c", code], { input: archive, maxBuffer: 160 * 1024 * 1024 }).toString()) as { path: string; data: string }[]
  return files.map((file) => ({ path: file.path, data: Buffer.from(file.data, "base64") }))
}

export function hash(data: Buffer) { return createHash("sha256").update(data).digest("hex") }

export function assertContents(archive: Buffer, expected: SourceFile[], id = fixtureId) {
  const files = unpack(archive)
  const names = files.map((file) => file.path).toSorted()
  assert.deepEqual(names, expected.map((file) => `${id}/${file.path}`).toSorted(), "下载包路径清单必须完全一致")
  for (const file of expected) assert.equal(hash(files.find((item) => item.path === `${id}/${file.path}`)!.data), hash(file.data), `文件字节发生变化：${file.path}`)
}

export function canonicalExpected(files: SourceFile[]) {
  const expected = files.filter((file) => !file.path.split("/").some((part) => [".DS_Store", ".git", "__MACOSX", "node_modules", "Thumbs.db"].includes(part) || part.startsWith("._")))
    .map((file) => ({ ...file, path: file.path.toLowerCase() === "skill.md" ? "SKILL.md" : file.path }))
  return expected.some((file) => file.path === "skill.json") ? expected : [...expected, source("skill.json", metadata)]
}

const safeAttachments = [
  ["C02", "example/guide.custom"], ["C03", "examples/guide.txt"], ["C04", "user-defined/config.data"],
  ["C05", "one/two/three/guide.txt"], ["C07", "references/guide.md"], ["C08", "example/SKILL.md"],
  ["E01", "README.md"], ["E02", "guide.custom"], ["E03", "LICENSE"], ["E06", "example/sequence.puml"],
  ["G01", "资料/用法.txt"], ["G02", "my resources/read me.txt"], ["G03", "assets/🚗.txt"],
  ["G04", "example/a#b%20&c+d.txt"], ["G06", `${"nested/".repeat(20)}guide.txt`],
  ["G07", "example/café.txt"], ["G08", "example/cafe\u0301.txt"],
  ["G10", `${"a".repeat(80)}/${"b".repeat(30)}.txt`], ["G11", `${"a".repeat(88)}.txt`],
  ["G12", `resources/${"资料".repeat(30)}.txt`],
] as const

export function contentCases(): ContentCase[] {
  return [
    { ids: ["C01", "D01", "D04", "D07"], title: "最小技能和缺失可生成的元数据", files: [source("SKILL.md", markdown)], valid: true },
    ...safeAttachments.map(([id, path]) => ({ ids: [id], title: `安全附件：${path}`, files: skill(fixtureId, [source(path)]), valid: true })),
    { ids: ["C06", "E15"], title: "根文件与多类目录混合", files: skill(fixtureId, [source("guide.txt"), source("example/guide.custom"), source("assets/image.png", png)]), valid: true },
    { ids: ["D02"], title: "小写主文件名", files: skill().map((file) => ({ ...file, path: file.path === "SKILL.md" ? "skill.md" : file.path })), valid: true },
    { ids: ["D03"], title: "混合大小写主文件名", files: skill().map((file) => ({ ...file, path: file.path === "SKILL.md" ? "Skill.md" : file.path })), valid: true },
    { ids: ["D05"], title: "主文件使用 CRLF", files: skill().map((file) => file.path === "SKILL.md" ? source(file.path, markdown.replaceAll("\n", "\r\n")) : file), valid: true },
    { ids: ["D06"], title: "主文件带 UTF-8 BOM", files: skill().map((file) => file.path === "SKILL.md" ? source(file.path, `\ufeff${markdown}`) : file), valid: true },
    { ids: ["E04"], title: "结构化配置附件", files: skill(fixtureId, [source("data/config.json", '{"说明":"配置"}'), source("data/config.yaml", "说明: 配置\n"), source("data/config.toml", 'note="配置"'), source("data/input.csv", "名称,数值\n样本,1\n")]), valid: true },
    { ids: ["E05"], title: "脚本只作附件", files: skill(fixtureId, [source("scripts/tool.py", 'print("样本")\n'), source("scripts/tool.sh", 'printf "样本"\n'), source("scripts/tool.ps1", 'Write-Output "样本"\n')]), valid: true },
    { ids: ["E07"], title: "PNG 图片", files: skill(fixtureId, [source("assets/image.png", png)]), valid: true },
    { ids: ["E12"], title: "空附件", files: skill(fixtureId, [source("example/empty.txt", "")]), valid: true },
    { ids: ["E13"], title: "教学代码块", files: skill().map((file) => file.path === "SKILL.md" ? source(file.path, `${markdown}\n\u0060\u0060\u0060html\n<script>alert('教学')</script>\n\u0060\u0060\u0060\n`) : file), valid: true },
    { ids: ["E14"], title: "安全 SVG", files: skill(fixtureId, [source("assets/image.svg", '<svg xmlns="http://www.w3.org/2000/svg"><rect width="10" height="10"/></svg>')]), valid: true },
    { ids: ["G05"], title: "不同目录同名文件", files: skill(fixtureId, [source("one/guide.txt", "第一份"), source("two/guide.txt", "第二份")]), valid: true },
    { ids: ["G09"], title: "Unicode 规范化后冲突", files: skill(fixtureId, [source("café.txt"), source("cafe\u0301.txt")]), valid: false },
    { ids: ["G13"], title: "仅大小写不同", files: skill(fixtureId, [source("guide.txt"), source("GUIDE.txt")]), valid: false },
    { ids: ["G14"], title: "Windows 保留名称", files: skill(fixtureId, [source("example/CON.txt")]), valid: false },
    { ids: ["G15"], title: "文件与目录冲突", files: skill(fixtureId, [source("example"), source("example/guide.txt")]), valid: false },
    { ids: ["C14"], title: "缺失主文件", files: [source("README.md")], valid: false },
    { ids: ["C15"], title: "多个并列技能根", files: [source("one/SKILL.md", markdown), source("two/SKILL.md", markdown)], valid: false },
    { ids: ["D13"], title: "损坏的 YAML", files: [source("SKILL.md", `---\nname: [broken\n---\n${body}`)], valid: false },
    { ids: ["D14"], title: "损坏的 JSON", files: [source("SKILL.md", markdown), source("skill.json", "{无效")], valid: false },
    { ids: ["D15"], title: "身份冲突", files: [source("SKILL.md", markdown), source("skill.json", '{"id":"other-skill"}')], valid: false },
  ]
}

export const images = {
  JPEG: Buffer.from("/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/2wBDAQkJCQwLDBgNDRgyIRwhMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjL/wAARCAACAAIDASIAAhEBAxEB/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoL/8QAtREAAgECBAQDBAcFBAQAAQJ3AAECAxEEBSExBhJBUQdhcRMiMoEIFEKRobHBCSMzUvAVYnLRChYkNOEl8RcYGRomJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6/9oADAMBAAIRAxEAPwDxyiiiv3E8w//Z", "base64"),
  WEBP: Buffer.from("UklGRjoAAABXRUJQVlA4IC4AAACQAQCdASoCAAIAAUAmJaACdLoAA5gA/vtV4/+lwf/S4P/pcH/pcH8bss4bpAAA", "base64"),
}
