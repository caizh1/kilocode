/** 只有持有者结束临界区后才会进入这里。每次释放均由调用方重新核验锁的令牌。 */
export function ownedLockRelease(detach: () => Promise<void>) {
  let pending: Promise<void> | undefined
  function busy(error: unknown): error is Error & { code: "EBUSY" | "EACCES" | "EPERM" } {
    return error instanceof Error && "code" in error &&
      (error.code === "EBUSY" || error.code === "EACCES" || error.code === "EPERM")
  }

  function retryLater(delay: number) {
    const timer = setTimeout(() => {
      void detach().then(() => { pending = Promise.resolve() }).catch((error: unknown) => {
        if (busy(error)) retryLater(Math.min(delay * 2, 30_000))
        else console.warn("已停止重试释放原写锁", { pid: process.pid })
      })
    }, delay)
    timer.unref()
  }

  async function release() {
    for (let attempt = 0; ; attempt++) {
      try {
        await detach()
        return
      } catch (error) {
        if (!busy(error)) {
          pending = undefined
          throw error
        }
        if (attempt === 3) {
          console.warn("写锁暂时无法释放，将由原持有进程重试", { pid: process.pid, code: error.code })
          retryLater(1_000)
          throw error
        }
        await new Promise<void>((resolve) => setTimeout(resolve, 100 * 2 ** attempt))
      }
    }
  }

  // 并发关闭和异步释放共享一次尝试，不能同时移动同一个锁目录。
  return () => pending ??= release()
}
