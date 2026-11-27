import { createEffect, createRoot } from "solid-js"

// 仅用于草稿已经持久化、尚未派发的消息。其他守卫生效时立即退出。
export function waitForPreparedConnection(interruption: () => string | undefined, timeout = 5000): Promise<boolean> {
  return new Promise(resolve => {
    createRoot(dispose => {
      const finish = (ready: boolean) => {
        clearTimeout(timer)
        dispose()
        resolve(ready)
      }
      const timer = setTimeout(() => finish(false), timeout)
      createEffect(() => {
        const reason = interruption()
        if (reason !== "后端连接尚未恢复") finish(reason === undefined)
      })
    })
  })
}
