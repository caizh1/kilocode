import { afterAll, beforeEach, describe, expect, mock, spyOn, test } from "bun:test"
import { createRoot } from "solid-js"

const observers: Array<() => void> = []

mock.module("@solid-primitives/resize-observer", () => ({
  createResizeObserver: (_source: () => HTMLElement | undefined, callback: () => void) => {
    observers.push(callback)
  },
}))

const originalElement = globalThis.Element
const originalWheelEvent = globalThis.WheelEvent

type Listener = {
  callback: (event: Event) => void
  capture: boolean
}

class FakeElement {
  ownerDocument = this
  scrollHeight = 100
  clientHeight = 100
  scrollTop = 0
  style = { overflowAnchor: "" }
  tag = ""
  private listeners = new Map<string, Listener[]>()

  closest(selector: string) {
    return this.tag &&
      selector
        .split(",")
        .map((item) => item.trim())
        .includes(this.tag)
      ? this
      : null
  }

  scrollTo(options: ScrollToOptions) {
    this.scrollTop = options.top ?? this.scrollTop
  }

  addEventListener(
    type: string,
    listener: EventListenerOrEventListenerObject,
    options?: boolean | AddEventListenerOptions,
  ) {
    const callback = typeof listener === "function" ? listener : (event: Event) => listener.handleEvent(event)
    const capture = typeof options === "boolean" ? options : (options?.capture ?? false)
    const listeners = this.listeners.get(type) ?? []
    listeners.push({ callback, capture })
    this.listeners.set(type, listeners)
  }

  removeEventListener(
    type: string,
    listener: EventListenerOrEventListenerObject,
    options?: boolean | EventListenerOptions,
  ) {
    const capture = typeof options === "boolean" ? options : (options?.capture ?? false)
    const listeners = this.listeners.get(type) ?? []
    this.listeners.set(
      type,
      listeners.filter((item) => item.callback !== listener || item.capture !== capture),
    )
  }

  fire(type: string, event: Event) {
    const listeners = this.listeners.get(type) ?? []
    for (const item of listeners.toSorted((a, b) => Number(b.capture) - Number(a.capture))) {
      item.callback(event)
    }
  }
}

class FakeWheelEvent {
  constructor(
    readonly deltaY: number,
    readonly target: FakeElement,
  ) {}
}

globalThis.Element = FakeElement as unknown as typeof Element
globalThis.WheelEvent = FakeWheelEvent as unknown as typeof WheelEvent

const { createAutoScroll } = await import("./create-auto-scroll")

function setup(options?: { interacted?: () => void; working?: boolean }) {
  const el = new FakeElement()
  const root = createRoot((dispose) => ({
    dispose,
    scroll: createAutoScroll({
      working: () => options?.working ?? false,
      onUserInteracted: options?.interacted,
    }),
  }))
  root.scroll.scrollRef(el as unknown as HTMLElement)
  root.scroll.contentRef(new FakeElement() as unknown as HTMLElement)

  const resize = (index?: number) => {
    if (index !== undefined) {
      observers[index]?.()
      return
    }
    observers.forEach((callback) => callback())
  }

  return { ...root, el, resize }
}

beforeEach(() => {
  observers.length = 0
})

describe("自动跟随的用户意图区分", () => {
  test("点击工具按钮触发布局偏移时不暂停", () => {
    const ctx = setup({ working: true })
    const button = new FakeElement()
    button.tag = "button"
    ctx.el.scrollHeight = 1000
    ctx.el.clientHeight = 300
    ctx.el.scrollTop = 700
    ctx.el.fire("pointerdown", { target: button } as unknown as Event)
    ctx.el.scrollTop = 500
    ctx.el.scrollHeight = 1100
    ctx.resize(0)
    expect(ctx.scroll.userScrolled()).toBe(false)
    expect(ctx.el.scrollTop).toBe(1100)
    ctx.dispose()
  })

  test("浏览器接管触摸时的指针取消不终止触摸上滚判定", () => {
    const ctx = setup({ working: true })
    ctx.el.scrollHeight = 1000
    ctx.el.clientHeight = 300
    ctx.el.scrollTop = 700
    ctx.el.fire("pointerdown", new Event("pointerdown"))
    ctx.el.fire("touchstart", new Event("touchstart"))
    ctx.el.fire("pointercancel", new Event("pointercancel"))
    ctx.el.scrollTop = 600
    ctx.scroll.handleScroll()
    expect(ctx.scroll.userScrolled()).toBe(true)
    ctx.el.fire("touchend", new Event("touchend"))
    ctx.dispose()
  })

  test("向下滚轮后虚拟列表调低滚动偏移不会误判为上滚", () => {
    const ctx = setup({ working: true })
    ctx.el.scrollHeight = 1000
    ctx.el.clientHeight = 300
    ctx.el.scrollTop = 700
    ctx.el.fire("wheel", new FakeWheelEvent(60, ctx.el) as unknown as Event)
    ctx.el.scrollTop = 500
    ctx.el.scrollHeight = 1100
    ctx.scroll.handleScroll()
    ctx.resize(0)
    expect(ctx.scroll.userScrolled()).toBe(false)
    expect(ctx.el.scrollTop).toBe(1100)
    ctx.dispose()
  })

  test("普通点击结束后，布局偏移不继续冒充用户手势", () => {
    const ctx = setup({ working: true })
    ctx.el.scrollHeight = 1000
    ctx.el.clientHeight = 300
    ctx.el.scrollTop = 700
    ctx.el.fire("pointerdown", new Event("pointerdown"))
    ctx.el.fire("pointerup", new Event("pointerup"))
    ctx.el.scrollTop = 500
    ctx.el.scrollHeight = 1100
    ctx.resize(0)
    expect(ctx.scroll.userScrolled()).toBe(false)
    expect(ctx.el.scrollTop).toBe(1100)
    ctx.dispose()
  })

  test("工具按钮上的上滚仍暂停，但空格激活按钮不会暂停", () => {
    const ctx = setup({ working: true })
    const button = new FakeElement()
    button.tag = "button"
    ctx.el.scrollHeight = 600
    ctx.el.clientHeight = 300
    ctx.el.scrollTop = 300
    ctx.el.fire("keydown", { key: " ", shiftKey: true, target: button } as unknown as Event)
    expect(ctx.scroll.userScrolled()).toBe(false)
    ctx.el.fire("wheel", new FakeWheelEvent(-60, button) as unknown as Event)
    expect(ctx.scroll.userScrolled()).toBe(true)
    ctx.dispose()
  })

  test("向上翻页在布局变化之前暂停跟随", () => {
    const ctx = setup({ working: true })
    ctx.el.scrollHeight = 600
    ctx.el.clientHeight = 300
    ctx.el.scrollTop = 300
    ctx.el.fire("keydown", { key: "PageUp", target: ctx.el } as unknown as Event)
    ctx.el.scrollHeight = 750
    ctx.resize(0)
    expect(ctx.scroll.userScrolled()).toBe(true)
    expect(ctx.el.scrollTop).toBe(300)
    ctx.dispose()
  })

  test("更换视口后移除旧输入监听并清除旧手势", () => {
    const ctx = setup({ working: true })
    ctx.el.scrollHeight = 600
    ctx.el.scrollTop = 300
    ctx.el.fire("pointerdown", new Event("pointerdown"))
    const next = new FakeElement()
    next.scrollHeight = 600
    next.scrollTop = 300
    ctx.scroll.scrollRef(next as unknown as HTMLElement)
    ctx.el.fire("wheel", new FakeWheelEvent(-60, ctx.el) as unknown as Event)
    expect(ctx.scroll.userScrolled()).toBe(false)
    next.fire("wheel", new FakeWheelEvent(-60, next) as unknown as Event)
    expect(ctx.scroll.userScrolled()).toBe(true)
    ctx.dispose()
  })

  test("程序滚动事件到达前内容继续增长时不暂停", () => {
    const ctx = setup({ working: true })
    ctx.el.scrollHeight = 600
    ctx.el.clientHeight = 300
    ctx.el.scrollTop = 300

    // 浏览器排队的自动滚动事件读取到了下一批输出的高度。
    ctx.el.scrollHeight = 624
    ctx.scroll.handleScroll()
    expect(ctx.scroll.userScrolled()).toBe(false)
    ctx.resize(0)
    expect(ctx.el.scrollTop).toBe(624)
    ctx.dispose()
  })

  test("点击正文后的内容增高不代表用户向上滚动", () => {
    const ctx = setup({ working: true })
    ctx.el.scrollHeight = 600
    ctx.el.clientHeight = 300
    ctx.el.scrollTop = 300
    ctx.el.fire("pointerdown", new Event("pointerdown"))

    ctx.el.scrollHeight = 750
    ctx.scroll.handleScroll()
    expect(ctx.scroll.userScrolled()).toBe(false)
    ctx.resize(0)
    expect(ctx.el.scrollTop).toBe(750)
    ctx.dispose()
  })

  test("内容观察器先执行时仍能区分点击与实际滚动", () => {
    const ctx = setup({ working: true })
    ctx.el.scrollHeight = 600
    ctx.el.clientHeight = 300
    ctx.el.scrollTop = 300
    ctx.el.fire("pointerdown", new Event("pointerdown"))
    ctx.el.scrollHeight = 750
    ctx.resize(0)

    expect(ctx.scroll.userScrolled()).toBe(false)
    expect(ctx.el.scrollTop).toBe(750)
    ctx.dispose()
  })

  test("向下滚轮后的高速输出继续跟随", () => {
    const ctx = setup({ working: true })
    ctx.el.scrollHeight = 600
    ctx.el.clientHeight = 300
    ctx.el.scrollTop = 300
    ctx.el.fire("wheel", new FakeWheelEvent(60, ctx.el) as unknown as Event)
    ctx.el.scrollHeight = 750
    ctx.scroll.handleScroll()
    ctx.resize(0)

    expect(ctx.scroll.userScrolled()).toBe(false)
    expect(ctx.el.scrollTop).toBe(750)
    ctx.dispose()
  })

  test("持续按住滚动条超过宽限期后仍尊重向上拖动", () => {
    const clock = spyOn(performance, "now").mockReturnValue(1000)
    const ctx = setup({ working: true })
    try {
      ctx.el.scrollHeight = 1000
      ctx.el.clientHeight = 200
      ctx.el.scrollTop = 800
      ctx.el.fire("pointerdown", new Event("pointerdown"))
      clock.mockReturnValue(2000)
      ctx.el.scrollTop = 600
      ctx.el.scrollHeight = 1100
      // 内容观察器可能先于浏览器的滚动事件执行。
      ctx.resize(0)
      expect(ctx.scroll.userScrolled()).toBe(true)
      expect(ctx.el.scrollTop).toBe(600)
    } finally {
      ctx.dispose()
      clock.mockRestore()
    }
  })

  test("松开指针并恢复后，迟到的滚动事件不重新暂停", () => {
    const ctx = setup({ working: true })
    ctx.el.scrollHeight = 600
    ctx.el.clientHeight = 300
    ctx.el.scrollTop = 300
    ctx.el.fire("pointerdown", new Event("pointerdown"))
    ctx.el.scrollTop = 200
    ctx.scroll.handleScroll()
    expect(ctx.scroll.userScrolled()).toBe(true)
    ctx.el.fire("pointerup", new Event("pointerup"))
    ctx.scroll.resume()
    // 模拟浏览器对赋值结果的钳位以及下一批内容。
    ctx.el.scrollTop = 300
    ctx.el.scrollHeight = 750
    ctx.scroll.handleScroll()
    ctx.resize(0)
    expect(ctx.scroll.userScrolled()).toBe(false)
    expect(ctx.el.scrollTop).toBe(750)
    ctx.dispose()
  })
})

afterAll(() => {
  if (originalElement) globalThis.Element = originalElement
  else Reflect.deleteProperty(globalThis, "Element")
  if (originalWheelEvent) globalThis.WheelEvent = originalWheelEvent
  else Reflect.deleteProperty(globalThis, "WheelEvent")
})

describe("createAutoScroll non-scrollable layouts", () => {
  test("preserves an established pause through temporary non-overflow", () => {
    const ctx = setup()
    ctx.el.scrollHeight = 300
    ctx.el.scrollTop = 80
    ctx.scroll.pause()

    ctx.el.scrollHeight = 100
    ctx.el.scrollTop = 0
    ctx.scroll.handleScroll()
    expect(ctx.scroll.userScrolled()).toBe(true)

    ctx.resize(0)
    expect(ctx.scroll.userScrolled()).toBe(true)

    ctx.resize(1)
    expect(ctx.scroll.userScrolled()).toBe(true)

    ctx.el.scrollHeight = 300
    ctx.el.scrollTop = 80
    ctx.resize()

    expect(ctx.scroll.userScrolled()).toBe(true)
    expect(ctx.el.scrollTop).toBe(80)
    ctx.dispose()
  })

  test("allows session restoration to pause before content overflows", () => {
    const ctx = setup()
    ctx.scroll.pause()

    expect(ctx.scroll.userScrolled()).toBe(true)

    ctx.el.scrollHeight = 300
    ctx.el.scrollTop = 60
    ctx.resize()

    expect(ctx.scroll.userScrolled()).toBe(true)
    expect(ctx.el.scrollTop).toBe(60)

    ctx.scroll.resume()

    expect(ctx.scroll.userScrolled()).toBe(false)
    expect(ctx.el.scrollTop).toBe(300)
    ctx.dispose()
  })

  test("does not pause when content overflows after an upward wheel on short content", () => {
    let interactions = 0
    const ctx = setup({ interacted: () => interactions++, working: true })
    const event = new FakeWheelEvent(-20, ctx.el)

    ctx.el.fire("wheel", event as unknown as Event)
    ctx.el.scrollHeight = 300
    ctx.resize()

    expect(ctx.scroll.userScrolled()).toBe(false)
    expect(ctx.el.scrollTop).toBe(300)
    expect(interactions).toBe(0)
    ctx.dispose()
  })

  test("does not pause for an upward wheel at the top", () => {
    const ctx = setup()
    ctx.el.scrollHeight = 300
    const event = new FakeWheelEvent(-5, ctx.el)

    ctx.el.fire("wheel", event as unknown as Event)

    expect(ctx.scroll.userScrolled()).toBe(false)
    ctx.dispose()
  })

  test("does not reattach after an upward wheel within the bottom threshold", () => {
    const ctx = setup()
    ctx.el.scrollHeight = 300
    ctx.el.scrollTop = 195
    const event = new FakeWheelEvent(-5, ctx.el)

    ctx.el.fire("wheel", event as unknown as Event)
    ctx.scroll.handleScroll()

    expect(ctx.scroll.userScrolled()).toBe(true)
    expect(ctx.el.scrollTop).toBe(195)

    ctx.el.scrollTop = 200
    ctx.scroll.handleScroll()

    expect(ctx.scroll.userScrolled()).toBe(false)
    ctx.dispose()
  })

  test("follows when initially short content starts overflowing", () => {
    const ctx = setup()
    ctx.resize()

    expect(ctx.scroll.userScrolled()).toBe(false)

    ctx.el.scrollHeight = 300
    ctx.resize()

    expect(ctx.scroll.userScrolled()).toBe(false)
    expect(ctx.el.scrollTop).toBe(300)
    ctx.dispose()
  })

  test("does not snap to bottom on content resize after user scrolls up while idle", () => {
    const ctx = setup({ working: false })
    ctx.el.scrollHeight = 1000
    ctx.el.clientHeight = 200
    ctx.el.scrollTop = 800 // at bottom

    // User wheels up
    const event = new FakeWheelEvent(-50, ctx.el)
    ctx.el.fire("wheel", event as unknown as Event)
    ctx.el.scrollTop = 750
    ctx.scroll.handleScroll()

    expect(ctx.scroll.userScrolled()).toBe(true)

    // Virtual list re-measures / resizes content
    ctx.el.scrollHeight = 1100
    ctx.resize()

    // Must NOT snap to bottom (1100), must remain at user scroll position (750)
    expect(ctx.scroll.userScrolled()).toBe(true)
    expect(ctx.el.scrollTop).toBe(750)
    ctx.dispose()
  })

  test("does not snap to bottom when dragging scrollbar up while idle", () => {
    const ctx = setup({ working: false })
    ctx.el.scrollHeight = 1000
    ctx.el.clientHeight = 200
    ctx.el.scrollTop = 800 // at bottom

    // User presses pointerdown on scrollbar and drags up
    ctx.el.fire("pointerdown", new Event("pointerdown"))
    ctx.el.scrollTop = 600
    ctx.scroll.handleScroll()

    expect(ctx.scroll.userScrolled()).toBe(true)

    // Content resize during drag
    ctx.el.scrollHeight = 1050
    ctx.resize()

    expect(ctx.scroll.userScrolled()).toBe(true)
    expect(ctx.el.scrollTop).toBe(600)
    ctx.dispose()
  })
})
