import { expect, test, spyOn } from "bun:test"
import { createHash } from "node:crypto"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import * as vscode from "vscode"
import { fingerprint, writeCheckpoint } from "@opencode-ai/core/chipmate/refresh-checkpoint"
import { initializeEnterpriseLogin, registerEnterpriseCommand } from "../../src/services/enterprise-login"

test("旧凭据过期、轮换回执丢失且存储暂不可读时，保留同账号的重新登录入口", async () => {
  const directory = await mkdtemp(join(tmpdir(), "chipmate-login-recover-action-"))
  const origin = "https://recovery-action.example.test"
  const key = `chipmate.v2.marketplace.ldap.${fingerprint(origin)}`
  const family = fingerprint("模拟刷新")
  const expiresAt = Date.now() + 120_000
  const values = new Map([[key, JSON.stringify({
    accessToken: "模拟访问", refreshToken: "模拟刷新", renewalId: family,
    accessExpiresAt: expiresAt, refreshExpiresAt: expiresAt + 60_000,
    user: { id: "alice", name: "测试账号" },
  })], ["chipmate.v2.marketplace.ldap.active-origin", origin]])
  let readable = true
  const context = {
    globalStorageUri: { fsPath: directory }, subscriptions: [],
    secrets: {
      get: async (name: string) => {
        if (name === key && !readable) throw new Error("测试凭据暂不可读")
        return values.get(name)
      },
      onDidChange: () => ({ dispose() {} }),
    },
  } as unknown as vscode.ExtensionContext
  const config = spyOn(vscode.workspace, "getConfiguration").mockReturnValue({
    inspect: () => ({ globalValue: origin }),
  } as unknown as vscode.WorkspaceConfiguration)
  const clock = Date.now
  const fetcher = spyOn(globalThis, "fetch").mockImplementation(async (url) => {
    expect(url).toBe(`${origin}/api/v1/capabilities`)
    return Response.json({ features: {} })
  })
  let login: Awaited<ReturnType<typeof initializeEnterpriseLogin>> | undefined
  try {
    login = await initializeEnterpriseLogin(context)
    await login.require()
    const account = login.snapshot().accountScope
    await writeCheckpoint(directory, `${origin}:${family}`, {
      access: fingerprint("模拟访问"), refresh: fingerprint("模拟刷新"), expiresAt, pending: true,
    })
    readable = false
    Date.now = () => clock() + 121_000
    void login.require().catch(() => undefined)
    for (let attempt = 0; attempt < 30 && !login.snapshot().reauthenticate; attempt++) await Bun.sleep(10)
    expect(login.snapshot()).toMatchObject({ accountScope: account, phase: "recovering", reauthenticate: true })
  } finally {
    Date.now = clock
    login?.dispose()
    fetcher.mockRestore()
    config.mockRestore()
    await rm(directory, { recursive: true, force: true })
  }
})

test.each([false, true])("主动登录从旧凭据恢复只申请一次授权，读取短暂失败：%s", async (transient) => {
  const directory = await mkdtemp(join(tmpdir(), "chipmate-login-stale-checkpoint-"))
  const origin = "https://stale-login.example.com"
  const key = `chipmate.v2.marketplace.ldap.${fingerprint(origin)}`
  const family = fingerprint("old-refresh")
  const values = new Map([
    ["chipmate.v2.marketplace.ldap.active-origin", origin],
    [key, JSON.stringify({
      accessToken: "old-access", refreshToken: "old-refresh", renewalId: family,
      accessExpiresAt: Date.now() - 1, refreshExpiresAt: Date.now() + 60_000,
      user: { id: "alice", name: "测试账号" },
    })],
  ])
  await writeCheckpoint(directory, `${origin}:${family}`, {
    access: fingerprint("already-renewed"), refresh: fingerprint("already-rotated"),
    expiresAt: Date.now() + 900_000,
  })
  let fail = transient
  const context = {
    globalStorageUri: { fsPath: directory }, subscriptions: [],
    secrets: {
      get: async (name: string) => {
        if (name === key && fail) {
          fail = false
          throw new Error("测试凭据暂时不可读")
        }
        return values.get(name)
      },
      store: async (key: string, value: string) => { values.set(key, value) },
      delete: async (key: string) => { values.delete(key) },
      onDidChange: () => ({ dispose() {} }),
    },
  } as unknown as vscode.ExtensionContext
  const config = spyOn(vscode.workspace, "getConfiguration").mockReturnValue({
    inspect: () => ({ globalValue: origin }),
  } as unknown as vscode.WorkspaceConfiguration)
  const timeout = AbortSignal.timeout
  let originalBudget = 0
  const clock = spyOn(AbortSignal, "timeout").mockImplementation((ms) =>
    timeout(ms === 12_000 || (ms === 30_000 && ++originalBudget === 2) ? 100 : ms),
  )
  const fetcher = spyOn(globalThis, "fetch").mockImplementation(async (url) => {
    if (url === `${origin}/api/v1/capabilities`) return Response.json({ features: {} })
    expect(url).toBe(`${origin}/api/v1/auth/device/code`)
    return Response.json({
      deviceCode: "test-device", userCode: "TEST-CODE", expiresIn: 900, interval: 5,
      verificationUriComplete: `${origin}/device`,
    })
  })
  let login: Awaited<ReturnType<typeof initializeEnterpriseLogin>> | undefined
  const external = spyOn(vscode.env, "openExternal").mockImplementation(async () => {
    queueMicrotask(() => login?.cancelLogin())
    return false
  })
  try {
    login = await initializeEnterpriseLogin(context)
    await Promise.all([login.login(), login.login()])
    expect(fetcher.mock.calls.filter(([url]) => url === `${origin}/api/v1/auth/device/code`)).toHaveLength(1)
    expect(external).toHaveBeenCalledTimes(1)
    expect(JSON.parse(values.get(key)!).accessToken).toBe("old-access")
  } finally {
    login?.dispose()
    external.mockRestore()
    fetcher.mockRestore()
    clock.mockRestore()
    config.mockRestore()
    await rm(directory, { recursive: true, force: true })
  }
})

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
        for (const listener of listeners) listener({ key: key.replace(/^chipmate\.v2\./, "") })
      },
      delete: async (key: string) => {
        values.delete(key)
        for (const listener of listeners) listener({ key: key.replace(/^chipmate\.v2\./, "") })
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
