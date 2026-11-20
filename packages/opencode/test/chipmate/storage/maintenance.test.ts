import { expect, test } from "bun:test"
import { Server } from "../../../src/server/server"
import { tmpdir, disposeAllInstances } from "../../fixture/fixture"

test("真实维护端点校验令牌并续期，释放后允许重新申请", async () => {
  await using directory = await tmpdir()
  const request = (operation: string, token?: string) =>
    Server.Default().app.request(`/chipmate/history-migration/${operation}`, {
      method: "POST",
      headers: { "x-chipmate-directory": directory.path, "content-type": "application/json" },
      ...(token ? { body: JSON.stringify({ token }) } : {}),
    })
  let token = ""
  try {
    const prepared = await request("prepare")
    expect(prepared.status).toBe(200)
    const state = (await prepared.json()) as { ready: boolean; token: string }
    expect(state.ready).toBe(true)
    token = state.token
    expect(await (await request("renew", "错误令牌")).json()).toBe(false)
    expect(await (await request("renew", token)).json()).toBe(true)
    expect(((await (await request("prepare")).json()) as { ready: boolean }).ready).toBe(false)
    expect(await (await request("release", token)).json()).toBe(true)
    token = ""
    expect(await (await request("renew", state.token)).json()).toBe(false)
  } finally {
    if (token) await request("release", token)
    await disposeAllInstances()
  }
}, 30000)
