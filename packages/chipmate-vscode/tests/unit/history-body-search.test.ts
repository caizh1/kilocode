import { expect, test } from "bun:test"
import { searchBody } from "../../webview-ui/src/components/chat/history-body-search"

async function hits(text: string, query: string, pattern: RegExp, size: number) {
  const points = [...text]
  const result: number[] = []
  const signal = new AbortController().signal
  for await (const match of searchBody(async (offset) => ({ text: points.slice(offset, offset + size).join(""), offset, next: offset + size < points.length ? offset + size : null }), pattern, query, signal)) result.push(match.offset)
  return result
}

test("超大正文分块搜索包含跨页中文和 emoji，不重复命中", async () => {
  const text = "前缀😀".repeat(100) + "历史针😀历史针" + "正文".repeat(20000) + "历史针😀历史针"
  const expected = [...text.matchAll(/历史针😀历史针/gu)].map((hit) => Math.max(0, [...text.slice(0, hit.index)].length - 128))
  for (const size of [13, 127, 32768]) expect(await hits(text, "历史针😀历史针", /历史针😀历史针/gu, size)).toEqual(expected)
})

test("分块边界不会把词中片段误判为全词命中", async () => {
  const text = "x ".repeat(200) + "needleX needle Needle needleY needle"
  const pattern = /(?<![\p{L}\p{M}\p{N}_])(?:needle)(?![\p{L}\p{M}\p{N}_])/giu
  const expected = [...text.matchAll(pattern)].map((hit) => Math.max(0, [...text.slice(0, hit.index)].length - 128))
  for (const size of [3, 7, 31]) expect(await hits(text, "needle", pattern, size)).toEqual(expected)
})

test("取消后拒绝正在读取的大正文结果，不继续请求下一块", async () => {
  const controller = new AbortController()
  let calls = 0
  const iterator = searchBody(async (offset) => { calls++; controller.abort(new Error("取消搜索")); return { text: "历史针", offset, next: 3 } }, /历史针/gu, "历史针", controller.signal)
  await expect(iterator.next()).rejects.toThrow("取消搜索")
  expect(calls).toBe(1)
})
