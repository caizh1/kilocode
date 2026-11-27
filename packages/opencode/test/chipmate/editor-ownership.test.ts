import { expect, test } from "bun:test"
import { Effect } from "effect"
import { HttpEffect, HttpServerResponse } from "effect/unstable/http"
import { acquireEditorExecution, registerEditorClientService, SessionOwnership } from "../../src/chipmate/editor-ownership"
import { disposeMiddleware } from "../../src/server/routes/instance/httpapi/lifecycle"

test("排队请求和子会话保留同一窗口归属，结束后释放全部元数据", () => {
  const ownership = new SessionOwnership()
  const first = ownership.acquire("session", "window-a")
  const queued = ownership.acquire("session", "window-a")
  ownership.inherit("child", "session")
  ownership.inherit("grandchild", "child")
  expect(ownership.owner("grandchild")).toBe("window-a")
  expect(() => ownership.acquire("session", "window-b")).toThrow("另一个窗口")
  expect(() => ownership.acquire("child", "window-b")).toThrow("另一个窗口")
  first.release()
  first.release()
  expect(ownership.owner("session")).toBe("window-a")
  queued.release()
  expect(ownership.owner("session")).toBeUndefined()
  expect(ownership.owner("grandchild")).toBeUndefined()
  ownership.acquire("session", "window-b").release()
})

test("客户端退出只取消自己的执行，不取消其他窗口", async () => {
  const ownership = new SessionOwnership()
  const first = ownership.acquire("one", "window-a")
  const second = ownership.acquire("two", "window-b")
  let cancelled = false
  void second.cancelled.then(() => { cancelled = true })
  ownership.cancelClient("window-a")
  await first.cancelled
  expect(cancelled).toBe(false)
  first.release()
  expect(ownership.owner("two")).toBe("window-b")
  second.release()
})

test("续期期间只有存活的发起窗口能经过门禁取消任务", async () => {
  const keys = ["CHIPMATE_PLATFORM", "CHIPMATE_AI_RELAY_URL"] as const
  const previous = keys.map((key) => process.env[key])
  const connected = new Set(["window-a", "window-b"])
  process.env.CHIPMATE_PLATFORM = "vscode"
  delete process.env.CHIPMATE_AI_RELAY_URL
  registerEditorClientService({
    hasClient: (client) => client === "window-a",
    connected: (client) => client !== undefined && connected.has(client),
    onClientLeft: () => undefined,
  })
  const release = acquireEditorExecution("session", "window-a", () => {})
  const handle = HttpEffect.toWebHandler(Effect.succeed(HttpServerResponse.empty({ status: 204 })), disposeMiddleware)
  const abort = (client: string, session = "session") => handle(new Request(`http://localhost/session/${session}/abort`, {
    method: "POST",
    headers: { "x-chipmate-client-id": client },
  }))
  try {
    expect((await abort("window-a")).status).toBe(204)
    expect((await abort("window-b")).status).toBe(401)
    expect((await abort("window-a", "other")).status).toBe(401)
    connected.delete("window-a")
    expect((await abort("window-a")).status).toBe(401)
  } finally {
    release()
    registerEditorClientService(undefined)
    keys.forEach((key, index) => {
      if (previous[index] === undefined) delete process.env[key]
      else process.env[key] = previous[index]
    })
  }
})
