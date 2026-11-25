import { describe, expect, it } from "bun:test"
import { handleTabKey, tabForKey } from "../../webview-ui/src/utils/tab-navigation"
import { inputEventStart } from "../../webview-ui/src/context/conversation-trace"

describe("tab keyboard navigation", () => {
  const ids = ["first", "middle", "last"]

  it("wraps arrow navigation", () => {
    expect(tabForKey(ids, "first", "ArrowLeft")).toBe("last")
    expect(tabForKey(ids, "last", "ArrowRight")).toBe("first")
  })

  it("moves to the bounds with Home and End", () => {
    expect(tabForKey(ids, "middle", "Home")).toBe("first")
    expect(tabForKey(ids, "middle", "End")).toBe("last")
  })

  it("ignores unrelated keys and missing tabs", () => {
    expect(tabForKey(ids, "middle", "Enter")).toBeUndefined()
    expect(tabForKey(ids, "missing", "ArrowRight")).toBeUndefined()
  })

  it("does not treat modified arrows as standard tab navigation", () => {
    const target = {}
    const selected: string[] = []
    handleTabKey({
      ids,
      id: "middle",
      event: {
        key: "ArrowRight",
        metaKey: true,
        ctrlKey: false,
        shiftKey: true,
        altKey: false,
        target,
        currentTarget: target,
        preventDefault: () => undefined,
      } as unknown as KeyboardEvent,
      select: (id) => selected.push(id),
      root: null,
    })
    expect(selected).toEqual([])
  })
})

it("从可信输入的时间戳开始切换计时，合成或未来事件回退到处理时间", () => {
  expect(inputEventStart({ isTrusted: true, timeStamp: 1000 }, 6300)).toBe(1000)
  expect(inputEventStart({ isTrusted: true, timeStamp: performance.timeOrigin + 1000 }, 6300)).toBe(1000)
  expect(inputEventStart({ isTrusted: true, timeStamp: 6400 }, 6300)).toBeUndefined()
  expect(inputEventStart({ isTrusted: false, timeStamp: 1000 }, 6300)).toBeUndefined()
  expect(inputEventStart(undefined, 6300)).toBeUndefined()
})
