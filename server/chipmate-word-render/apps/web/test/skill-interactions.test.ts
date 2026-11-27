import assert from "node:assert/strict"
import test from "node:test"
import { dropSkillFolder, scanSkillFolder } from "../src/skill-folder.ts"

test("C13,I07,I08,I09〔解析〕空拖拽、多文件和多目录不能只处理第一个", async () => {
  for (const items of [[], [{ isFile: true }], [{ isDirectory: true }, { isDirectory: true }]]) {
    const data = { items: items.map((entry) => ({ webkitGetAsEntry: () => entry })) } as unknown as DataTransfer
    await assert.rejects(() => dropSkillFolder(data), /一次拖入一个/)
  }
  assert.throws(() => scanSkillFolder([]), /为空/)
})

test("I04〔解析〕真实目录协议分批返回超过一百文件仍完整读取", async () => {
  let cursor = 0
  const files = Array.from({ length: 121 }, (_, index) => ({ name: index === 0 ? "SKILL.md" : `example-${index}.txt`, isFile: true, isDirectory: false, file(done: (file: File) => void) { done(new File(["安全资源"], this.name)) } }))
  const root = { name: "matrix-folder", isFile: false, isDirectory: true, createReader() { return { readEntries(done: (entries: typeof files) => void) { const part = files.slice(cursor, cursor + 100); cursor += part.length; done(part) } } } }
  const data = { items: [{ webkitGetAsEntry: () => root }] } as unknown as DataTransfer
  const loaded = await dropSkillFolder(data)
  assert.equal(loaded.length, 121)
  assert.equal(cursor, 121)
  assert.equal(scanSkillFolder(loaded).files.length, 121)
})

test("I14〔解析〕目录读取权限错误必须传播至用户界面", async () => {
  const root = { name: "blocked", isFile: false, isDirectory: true, createReader() { return { readEntries(_done: unknown, fail: (error: DOMException) => void) { fail(new DOMException("测试文件夹无读取权限", "NotReadableError")) } } } }
  await assert.rejects(() => dropSkillFolder({ items: [{ webkitGetAsEntry: () => root }] } as unknown as DataTransfer), /无读取权限/)
})
