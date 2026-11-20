import { expect, test } from "bun:test"
import { disposeParsers } from "../../../src/tree-sitter/dispose-parsers"

test("单个释放异常不阻断剩余资源，共享对象只释放一次", () => {
  const calls: string[] = []
  const query = {
    delete() {
      calls.push("查询")
      throw new Error("释放失败")
    },
  }
  const parser = {
    delete() {
      calls.push("解析器")
    },
  }
  const next = {
    query: {
      delete() {
        calls.push("下一查询")
      },
    },
    parser: {
      delete() {
        calls.push("下一解析器")
      },
    },
  }
  expect(() => disposeParsers([{ query, parser }, { query, parser }, next])).toThrow(AggregateError)
  expect(calls).toEqual(["查询", "解析器", "下一查询", "下一解析器"])
})
