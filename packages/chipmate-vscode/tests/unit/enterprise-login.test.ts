import { expect, test, spyOn } from "bun:test"
import { createHash } from "node:crypto"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import * as vscode from "vscode"
import { initializeEnterpriseLogin, registerEnterpriseCommand } from "../../src/services/enterprise-login"

for (const base of ["http://192.0.2.10:6001", "https://login.example.com:6001", "ftp://login.example.com:6001"]) {
  test(`登录入口使用已配置的服务协议且保留失败反馈：${base}`, async () => {
    const directory = await mkdtemp(join(tmpdir(), "chipmate-login-protocol-"))
    const values = new Map<string, string>()
    const context = {
      globalStorageUri: { fsPath: directory },
      subscriptions: [],
      secrets: {
        get: async (key: string) => values.get(key),
        store: async (key: string, value: string) => { values.set(key, value) },
        delete: async (key: string) => { values.delete(key) },
        onDidChange: () => ({ dispose() {} }),
      },
    } as unknown as vscode.ExtensionContext
    const config = spyOn(vscode.workspace, "getConfiguration").mockReturnValue({
      inspect: () => ({ globalValue: base }),
    } as unknown as vscode.WorkspaceConfiguration)
    const fetcher = spyOn(globalThis, "fetch").mockResolvedValue(Response.json({}, { status: 503 }))
    const opened = spyOn(vscode.env, "openExternal")
    let login: Awaited<ReturnType<typeof initializeEnterpriseLogin>> | undefined
    try {
      login = await initializeEnterpriseLogin(context)
      await login.require().catch(() => undefined)
      await login.login()
      expect(login.snapshot().authenticating).toBe(false)
      expect(login.snapshot().error).toBeTruthy()
      if (base.startsWith("ftp:")) {
        expect(fetcher).not.toHaveBeenCalled()
      } else {
        expect(fetcher.mock.calls.some(([url]) => url === `${base}/api/v1/auth/device/code`)).toBe(true)
      }
      expect(opened).not.toHaveBeenCalled()
    } finally {
      login?.dispose()
      config.mockRestore()
      fetcher.mockRestore()
      opened.mockRestore()
      await rm(directory, { recursive: true, force: true })
    }
  })
}

test("共享登录门禁阻止命令、切换身份轮换本地能力、退出不自动打开浏览器", async () => {
  const directory = await mkdtemp(join(tmpdir(), "chipmate-login-lifecycle-"))
  const origin = "https://login.example.com"
  const values = new Map<string, string>()
  const callbacks = new Map<string, (...args: unknown[]) => unknown>()
  const listeners = new Set<(event: { key: string }) => void>()
  const context = {
    globalStorageUri: { fsPath: directory },
    subscriptions: [],
    secrets: {
      get: async (key: string) => values.get(key),
      store: async (key: string, value: string) => {
        values.set(key, value)
        for (const listener of listeners) listener({ key })
      },
      delete: async (key: string) => {
        values.delete(key)
        for (const listener of listeners) listener({ key })
      },
      onDidChange: (callback: (event: { key: string }) => void) => {
        listeners.add(callback)
        return { dispose: () => listeners.delete(callback) }
      },
    },
  } as unknown as vscode.ExtensionContext
  const config = spyOn(vscode.workspace, "getConfiguration").mockReturnValue({
    inspect: () => ({ globalValue: origin }),
  } as unknown as vscode.WorkspaceConfiguration)
  const commands = spyOn(vscode.commands, "registerCommand").mockImplementation((name, callback) => {
    callbacks.set(name, callback)
    return { dispose() {} }
  })
  const opened = spyOn(vscode.env, "openExternal")
  const fetcher = spyOn(globalThis, "fetch")
  const realFetch = fetcher.getMockImplementation() ?? fetch
  let actor = "alice"
  fetcher.mockImplementation(async (input, init) => {
    if (String(input).startsWith("http://127.0.0.1")) return realFetch(input, init)
    return String(input).endsWith("/auth/me")
      ? Response.json({ id: actor, displayName: actor })
      : new Response(null, { status: 204 })
  })
  let login: Awaited<ReturnType<typeof initializeEnterpriseLogin>> | undefined
  try {
    login = await initializeEnterpriseLogin(context)
    await expect(login.require()).rejects.toThrow()
    let executed = 0
    registerEnterpriseCommand("chipmate.v2.testBusiness", () => {
      executed++
    })
    await expect(Promise.resolve().then(() => callbacks.get("chipmate.v2.testBusiness")!())).rejects.toThrow()
    expect(executed).toBe(0)
    expect(opened).not.toHaveBeenCalled()
    const key = `chipmate.v2.marketplace.ldap.${createHash("sha256").update(origin).digest("hex")}`
    values.set("chipmate.v2.marketplace.ldap.active-origin", origin)
    await context.secrets.store(
      key,
      JSON.stringify({
        accessToken: "access",
        refreshToken: "refresh",
        accessExpiresAt: Date.now() + 900000,
        refreshExpiresAt: Date.now() + 900000,
        user: { name: "alice" },
      }),
    )
    // 模拟其他窗口通过 SecretStorage 写入后，本窗口无需点击登录即恢复。
    for (let attempt = 0; attempt < 50 && !login.snapshot().authenticated; attempt++) await Bun.sleep(0)
    expect(login.snapshot().authenticated).toBe(true)
    await callbacks.get("chipmate.v2.testBusiness")!()
    expect(executed).toBe(1)
    const old = login.relay.environment()
    actor = "bob"
    const checks=fetcher.mock.calls.filter(([url])=>String(url).endsWith("/auth/me")).length
    await login.require()
    expect(fetcher.mock.calls.filter(([url])=>String(url).endsWith("/auth/me")).length).toBe(checks)
    await context.secrets.store(key,JSON.stringify({accessToken:"bob-access",refreshToken:"bob-refresh",accessExpiresAt:Date.now()+900000,refreshExpiresAt:Date.now()+900000,user:{id:"bob",name:"bob"}}))
    for(let attempt=0;attempt<20&&login.snapshot().authenticated;attempt++)await Bun.sleep(0)
    expect(login.snapshot().authenticated).toBe(false)
    expect(login.relay.environment().CHIPMATE_AI_RELAY_KEY).not.toBe(old.CHIPMATE_AI_RELAY_KEY)
    await login.require()
    expect(login.snapshot().name).toBe("bob")
    // 自然过期且刷新失败只阻止新增请求，旧能力凭据不轮换。
    const runningKey=login.relay.environment().CHIPMATE_AI_RELAY_KEY
    const clock=spyOn(Date,"now").mockReturnValue(Date.now()+901000)
    try {
      await expect(login.require()).rejects.toThrow()
      expect(login.snapshot().expired).toBe(true)
      expect(login.relay.environment().CHIPMATE_AI_RELAY_KEY).toBe(runningKey)
    } finally { clock.mockRestore() }
    login.clear()
    await login.require()
    // 同名 LDAP 用户不能仅凭显示名复用旧账号的后台任务。
    await context.secrets.store(
      key,
      JSON.stringify({
        accessToken: "next-access",
        refreshToken: "next-refresh",
        accessExpiresAt: Date.now() + 900000,
        refreshExpiresAt: Date.now() + 900000,
        user: { id: "charlie", name: "bob" },
      }),
    )
    for (let attempt = 0; attempt < 20 && login.snapshot().authenticated; attempt++) await Bun.sleep(0)
    expect(login.snapshot().authenticated).toBe(false)
    await login.logout()
    expect(login.snapshot().authenticated).toBe(false)
    await expect(login.require()).rejects.toThrow()
    expect(opened).not.toHaveBeenCalled()
  } finally {
    login?.dispose()
    fetcher.mockRestore()
    opened.mockRestore()
    commands.mockRestore()
    config.mockRestore()
    await rm(directory, { recursive: true, force: true })
  }
})
