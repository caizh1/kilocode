import { afterEach, expect, test } from "bun:test"
import type * as vscode from "vscode"
import { ServerManager } from "../../src/services/cli-backend/server-manager"

const subscriptions: vscode.Disposable[] = []
afterEach(() => { for (const item of subscriptions.splice(0)) item.dispose() })

test("关闭共享连接必须等待注销完成，重复清理等待同一个操作", async () => {
  const manager = new ServerManager({ subscriptions } as vscode.ExtensionContext)
  let finish!: () => void
  let calls = 0
  const pending = new Promise<void>((resolve) => { finish = resolve })
  Object.assign(manager, { shared: { close: () => { calls++; return pending } } })
  const first = manager.dispose()
  const second = manager.dispose()
  let done = false
  void Promise.resolve(first).then(() => { done = true })
  await Promise.resolve()
  expect(done).toBe(false)
  expect(calls).toBe(1)
  finish()
  await Promise.all([first, second])
  expect(done).toBe(true)
})
