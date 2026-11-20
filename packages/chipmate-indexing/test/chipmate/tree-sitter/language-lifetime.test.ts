import { expect, test } from "bun:test"
import { loadRequiredLanguageParsers } from "../../../src/tree-sitter/languageParser"
import { disposeParsers } from "../../../src/tree-sitter/dispose-parsers"

test("真实 WASM 服务重建复用不可卸载的语法，解析器和查询仍独立释放", async () => {
  const first = await loadRequiredLanguageParsers(["first.ts"])
  const second = await loadRequiredLanguageParsers(["second.ts"])
  try {
    try {
      expect(first.ts.parser).not.toBe(second.ts.parser)
      expect(first.ts.query).not.toBe(second.ts.query)
      expect(first.ts.parser.language).toBe(second.ts.parser.language)
    } finally {
      disposeParsers(Object.values(first))
    }
    const tree = second.ts.parser.parse("export function value() { return 42 }")
    try {
      expect(tree?.rootNode.hasError).toBe(false)
    } finally {
      tree?.delete()
    }
  } finally {
    disposeParsers(Object.values(second))
  }
})
