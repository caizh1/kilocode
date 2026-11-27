interface UserActivityOptions {
  grace: number
  onScrollUp: () => void
}

const isPotentialScrollInput = (event: Event) => {
  if (!(event.target instanceof Element)) return true
  const editable = event.target.closest<HTMLElement>("[contenteditable]")
  return !event.target.closest("input, textarea, select") && !editable?.isContentEditable
}

export const createUserActivity = (options: UserActivityOptions) => {
  let time = 0
  let top = 0
  let pointer = false
  let touch = false
  let upward = false
  let scroll: HTMLElement | undefined

  const sync = () => {
    if (scroll) top = Math.min(scroll.scrollTop, scroll.scrollHeight - scroll.clientHeight)
  }
  const recent = () => pointer || touch || (time > 0 && performance.now() - time < options.grace)

  // 输入只建立参照位置；点击或向下滚轮本身不代表离开自动跟随。
  const mark = (event: Event) => {
    if (!isPotentialScrollInput(event)) return false
    if (!scroll || scroll.scrollHeight - scroll.clientHeight <= 1) return false
    sync()
    upward = true
    time = performance.now()
    return true
  }

  const handleWheel = (event: WheelEvent) => {
    if (!mark(event) || !scroll) return
    upward = event.deltaY < 0
    if (!upward || scroll.scrollTop <= 0) return
    options.onScrollUp()
  }
  const handleKey = (event: KeyboardEvent) => {
    if (!["ArrowUp", "ArrowDown", "PageUp", "PageDown", "Home", "End", " "].includes(event.key)) return
    if (event.key === " " && event.target instanceof Element && event.target.closest("button, [role='button']")) return
    if (!mark(event) || !scroll) return
    upward = ["ArrowUp", "PageUp", "Home"].includes(event.key) || (event.key === " " && event.shiftKey)
    if (upward && scroll.scrollTop > 0) {
      options.onScrollUp()
    }
  }
  const startPointer = (event: PointerEvent) => {
    if (event.target instanceof Element && event.target.closest("button, [role='button'], a")) return
    if (mark(event)) pointer = true
  }
  const endPointer = () => {
    if (!pointer) return
    if (scrolledUp()) options.onScrollUp()
    pointer = false
    // 浏览器接管触摸滚动会先发 pointercancel，但触摸手势仍在继续。
    upward = touch
    time = performance.now()
  }
  const startTouch = (event: TouchEvent) => {
    if (mark(event)) touch = true
  }
  const endTouch = () => {
    if (!touch) return
    if (scrolledUp()) options.onScrollUp()
    touch = false
    upward = pointer
    time = performance.now()
  }
  const reset = () => {
    pointer = false
    touch = false
    time = 0
    upward = false
    sync()
  }
  const scrolledUp = () => {
    if (!scroll) return false
    // 内容收缩会钳位 scrollTop 到新底部，不属于用户向上滚动。
    const previous = Math.min(top, scroll.scrollHeight - scroll.clientHeight)
    const current = scroll.scrollTop
    top = current
    return upward && recent() && current < previous - 1
  }

  return {
    listen: (el: HTMLElement) => {
      scroll = el
      reset()
      const document = el.ownerDocument
      el.addEventListener("wheel", handleWheel, { passive: true, capture: true })
      el.addEventListener("pointerdown", startPointer, { passive: true })
      el.addEventListener("keydown", handleKey, { passive: true, capture: true })
      el.addEventListener("touchstart", startTouch, { passive: true })
      document.addEventListener("pointerup", endPointer, { passive: true })
      document.addEventListener("pointercancel", endPointer, { passive: true })
      document.addEventListener("touchend", endTouch, { passive: true })
      document.addEventListener("touchcancel", endTouch, { passive: true })
      document.defaultView?.addEventListener("blur", reset)

      return () => {
        if (scroll === el) scroll = undefined
        reset()
        el.removeEventListener("wheel", handleWheel, { capture: true })
        el.removeEventListener("pointerdown", startPointer)
        el.removeEventListener("keydown", handleKey, { capture: true })
        el.removeEventListener("touchstart", startTouch)
        document.removeEventListener("pointerup", endPointer)
        document.removeEventListener("pointercancel", endPointer)
        document.removeEventListener("touchend", endTouch)
        document.removeEventListener("touchcancel", endTouch)
        document.defaultView?.removeEventListener("blur", reset)
      }
    },
    scrolledUp,
    isRecent: recent,
    sync,
    reset,
  }
}
