import { expect, test } from "bun:test"
import { WindowHistoryBudget } from "../../src/chipmate-provider/history-budget"

test("多个聊天面板共享窗口额度，重复释放不增加额度", () => {
  const budget = new WindowHistoryBudget()
  const values = new Map<number, number>()
  const handles = Array.from({ length: 20 }, (_, index) => budget.register((bytes) => values.set(index, bytes)))
  expect([...values.values()].reduce((sum, bytes) => sum + bytes, 0)).toBeLessThanOrEqual(64 * 1024 * 1024)
  for (let i = 0; i < 19; i++) { values.delete(i); handles[i]!.dispose(); handles[i]!.dispose() }
  expect(values.get(19)).toBe(64 * 1024 * 1024)
  handles[19]!.dispose()
})
