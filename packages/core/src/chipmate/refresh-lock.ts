import { createHash } from "node:crypto"
import { createServer } from "node:net"

/** 同一 profile 的窗口互斥轮换刷新令牌。进程退出由操作系统释放锁，无磁盘凭据。 */
export async function refreshLock<T>(scope: string, task: () => Promise<T>, interval = 100, timeout = 30_000, signal?: AbortSignal): Promise<T> {
  const port = 20000 + (createHash("sha256").update(scope).digest().readUInt32BE(0) % 40000)
  const deadline = Date.now() + timeout
  while (true) {
    signal?.throwIfAborted()
    const server = createServer((socket) => socket.destroy())
    const acquired = await new Promise<boolean>((resolve, reject) => {
      server.once("error", (error: NodeJS.ErrnoException) => {
        if (error.code === "EADDRINUSE") resolve(false)
        else reject(error)
      })
      server.listen({ host: "127.0.0.1", port, exclusive: true }, () => resolve(true))
    })
    if (acquired) {
      try {
        signal?.throwIfAborted()
        return await task()
      } finally {
        await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())))
      }
    }
    server.close()
    if (Date.now() >= deadline) throw new Error("等待其他窗口刷新 LDAP 登录超时，请稍后重试")
    await new Promise((resolve) => setTimeout(resolve, interval))
  }
}
