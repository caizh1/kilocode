import { expect, test } from "bun:test"
import { PROMPT_TEXT_LIMIT, promptEditFits } from "../../webview-ui/src/utils/prompt-limit"

test("超长粘贴在原生排版前拒绝，不截断既有草稿；选择替换与删除仍可用", () => {
  expect(promptEditFits(10, 9_200_000, 10, 10)).toBe(false)
  expect(promptEditFits(0, PROMPT_TEXT_LIMIT, 0, 0)).toBe(true)
  expect(promptEditFits(PROMPT_TEXT_LIMIT, 1, 0, 0)).toBe(false)
  expect(promptEditFits(PROMPT_TEXT_LIMIT, 100, 0, 100)).toBe(true)
  expect(promptEditFits(PROMPT_TEXT_LIMIT + 100, 0, 0, 1)).toBe(true)
  expect(promptEditFits(PROMPT_TEXT_LIMIT + 100, 1, 0, 1)).toBe(false)
  expect(promptEditFits(10, 1, 10, 10, 10)).toBe(false)
  expect(promptEditFits(10, 5, 0, 5, 10)).toBe(true)
  expect(promptEditFits(10, 0, 0, 1, 0)).toBe(true)
})
