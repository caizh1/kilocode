import assert from "node:assert/strict"
import test from "node:test"
import { execFileSync } from "node:child_process"
import JSZip from "jszip"
import { packSkillFolder, scanSkillFolder } from "../../../apps/web/src/skill-folder.ts"
import { validateSkillArchive } from "../src/index.ts"

const markdown = "---\nname: matrix-demo\ndescription: 可复核的技能测试样本\n---\n\n读取配套资源并按事实给出结果。\n"

function file(path: string, text = "附件原文") {
  const result = new File([text], path.split("/").at(-1)!)
  Object.defineProperty(result, "webkitRelativePath", { value: `matrix-demo/${path}` })
  return result
}

async function archive(files: File[]) {
  return Buffer.from(await (await packSkillFolder(scanSkillFolder(files))).arrayBuffer())
}

test("G10–12：长路径与中文路径在独立 TAR 工具中完整保留", async () => {
  const paths = [`${"a".repeat(80)}/${"b".repeat(30)}.txt`, `resources/${"资料".repeat(30)}.txt`]
  const result = validateSkillArchive(await archive([file("skill.md", markdown), ...paths.map((path) => file(path))]))
  assert.equal(result.valid, true)
  const names = execFileSync("tar", ["-tzf", "-"], { input: result.archive, encoding: "utf8" }).trim().split("\n")
  for (const path of paths) {
    assert.ok(names.includes(`matrix-demo/${path}`), `下载包丢失路径：${path}`)
    assert.equal(execFileSync("tar", ["-xOzf", "-", `matrix-demo/${path}`], { input: result.archive }).toString(), "附件原文")
  }
})

test("B03/F04–05：网页 ZIP 输入可发布并转成规范 TAR.GZ", async () => {
  for (const compression of ["STORE", "DEFLATE"] as const) {
    const zip = new JSZip()
    zip.file("matrix-demo/skill.md", markdown)
    zip.file("matrix-demo/example/guide.custom", "附件原文")
    const result = validateSkillArchive(await zip.generateAsync({ type: "nodebuffer", compression }))
    assert.equal(result.valid, true)
    assert.equal(execFileSync("tar", ["-xOzf", "-", "matrix-demo/example/guide.custom"], { input: result.archive }).toString(), "附件原文")
  }
})

test("H13：自动生成元数据后越过最终五百文件限额必须拒绝", async () => {
  const result = validateSkillArchive(await archive([
    file("SKILL.md", markdown),
    ...Array.from({ length: 499 }, (_, index) => file(`example/${index}.txt`)),
  ]))
  assert.equal(result.valid, false)
  assert.ok(result.issues.some((item) => item.code === "security-file-count"))
})

test("E13–14：教学代码块和安全静态 SVG 不应被误拒绝", async () => {
  const result = validateSkillArchive(await archive([
    file("SKILL.md", `${markdown}\n\n\u0060\u0060\u0060html\n<script>alert('仅作展示')</script>\n\u0060\u0060\u0060\n`),
    file("assets/diagram.svg", '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16"><rect width="16" height="16" fill="blue"/></svg>'),
  ]))
  assert.equal(result.valid, true, JSON.stringify(result.issues))
})
