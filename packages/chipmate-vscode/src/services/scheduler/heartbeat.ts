const listeners = new Set<() => void>()
let timer: ReturnType<typeof setInterval> | undefined

export function subscribeSchedulerHeartbeat(listener: () => void) {
  listeners.add(listener)
  if (!timer) {
    timer = setInterval(() => {
      for (const listener of listeners) {
        try {
          listener()
        } catch (error) {
          console.warn("后台调度触发失败", error)
        }
      }
    }, 5_000)
    timer.unref()
  }
  return {
    dispose() {
      listeners.delete(listener)
      if (listeners.size || !timer) return
      clearInterval(timer)
      timer = undefined
    },
  }
}
