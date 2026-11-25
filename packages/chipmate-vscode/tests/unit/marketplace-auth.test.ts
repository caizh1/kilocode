import { afterEach, describe, expect, it, mock, spyOn } from "bun:test"
import { createHash } from "node:crypto"
import { fingerprint, writeCheckpoint } from "@opencode-ai/core/chipmate/refresh-checkpoint"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import * as vscode from "vscode"
import { MarketplaceAuth } from "../../src/services/marketplace/auth"
import { refreshLock } from "../../src/services/marketplace/refresh-lock"

const originalFetch = globalThis.fetch

afterEach(() => {
  globalThis.fetch = originalFetch
})

describe("MarketplaceAuth", () => {
  it("共享旧登录的四个窗口按宿主续期，旧检查点不再阻塞登录", async () => {
    const directory = await mkdtemp(join(tmpdir(), "chipmate-ldap-four-windows-"))
    const origin = "https://host-credentials.example.test"
    const family = fingerprint("旧刷新")
    const values = new Map([[key(origin), JSON.stringify({
      accessToken: "旧访问", refreshToken: "旧刷新", renewalId: family,
      accessExpiresAt: Date.now() + 900_000, refreshExpiresAt: Date.now() + 3_600_000,
      user: { id: "alice", name: "测试账号" },
    })], ["chipmate.v2.marketplace.ldap.active-origin", origin]])
    const secrets = {
      get: async (name: string) => values.get(name),
      store: async (name: string, value: string) => { values.set(name, value) },
      delete: async (name: string) => { values.delete(name) },
    } as unknown as vscode.SecretStorage
    const scopes = [join(directory, "remote"), join(directory, "local")]
    const windows = scopes.flatMap((scope) => [1, 2].map(() => {
      const auth = new MarketplaceAuth(secrets, () => origin, true)
      auth.setRefreshScope(scope)
      return auth
    }))
    const calls = new Map<string, string>()
    globalThis.fetch = mock(async (input: unknown, request?: RequestInit) => {
      const path = new URL(String(input)).pathname
      if (path.endsWith("/capabilities")) return Response.json({ features: { ldapHostCredentials: true } })
      expect(path).toBe("/api/v1/auth/token/exchange")
      const { host, operationId, refreshToken } = JSON.parse(String(request?.body))
      expect(refreshToken).toBe("旧刷新")
      const previous = calls.get(host)
      if (previous) expect(operationId).toBe(previous)
      calls.set(host, operationId)
      await Bun.sleep(300)
      return Response.json({ accessToken: host, refreshToken: operationId, expiresIn: 900, refreshExpiresIn: 3_600,
        familyId: "服务端会话", generation: 1, user: { id: "alice", displayName: "测试账号" } })
    }) as typeof fetch
    try {
      for (const scope of scopes) await writeCheckpoint(scope, `${origin}:${family}`, {
        access: fingerprint("已过时的访问记录"), refresh: fingerprint("已过时的续期记录"), expiresAt: Date.now() + 900_000,
      })
      const [r1, r2, w1, w2] = await Promise.all(windows.map((auth) => auth.access(true)))
      expect(r1).toBe(r2)
      expect(w1).toBe(w2)
      expect(r1).not.toBe(w1)
      expect(calls.size).toBe(2)
      expect(JSON.parse(values.get(key(origin))!).refreshToken).toBe("旧刷新")
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  })

  it("续期持锁时仍能持久化退出，重启后撤销旧凭据而且保留新登录", async () => {
    const origin = "https://logout.example.com"
    const directory = await mkdtemp(join(tmpdir(), "chipmate-logout-test-"))
    const key = `chipmate.v2.marketplace.ldap.${createHash("sha256").update(origin).digest("hex")}`
    const old = { accessToken: "old-access", refreshToken: "旧刷新", accessExpiresAt: Date.now() + 300_000,
      refreshExpiresAt: Date.now() + 3_600_000, user: { id: "a", name: "甲" } }
    const values = new Map([[key, JSON.stringify(old)], ["chipmate.v2.marketplace.ldap.active-origin", origin]])
    const secrets = {
      get: async (key: string) => values.get(key),
      store: async (key: string, value: string) => { values.set(key, value) },
      delete: async (key: string) => { values.delete(key) },
    } as unknown as vscode.SecretStorage
    const window = () => {
      const auth = new MarketplaceAuth(secrets, () => origin)
      auth.setRefreshScope(directory)
      return auth
    }
    const entered = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const locked = refreshLock(`${directory}:${origin}`, async () => { entered.resolve(); await release.promise })
    let online = false
    const revoke = mock(async (_url: unknown, request?: RequestInit) => {
      expect(new Headers(request?.headers).get("authorization")).toBe("Bearer old-access")
      return new Response(null, { status: online ? 204 : 503 })
    })
    globalThis.fetch = revoke as typeof fetch
    try {
      await entered.promise
      expect(await window().logout()).toBeFalse()
      expect(await window().access()).toBeUndefined()
      values.set(key, JSON.stringify({ ...old, accessToken: "new-access", refreshToken: "新刷新", user: { id: "b", name: "乙" } }))
      online = true
      expect(await window().flushLogout()).toBeTrue()
      expect(await window().access()).toBe("new-access")
      expect(revoke).toHaveBeenCalledTimes(2)
      expect([...values.keys()].some((key) => key.includes(".logout."))).toBeFalse()
    } finally {
      release.resolve()
      await locked
      await rm(directory, { recursive: true, force: true })
    }
  })

  it("复用和轮换凭据都不再重复写入同一个认证服务标识", async () => {
    const origin = "https://stored.example.com"
    const active = "chipmate.v2.marketplace.ldap.active-origin"
    const key = `chipmate.v2.marketplace.ldap.${createHash("sha256").update(origin).digest("hex")}`
    const values = new Map([[active, origin]])
    const stored = {
      accessToken: "old", refreshToken: "old-refresh",
      accessExpiresAt: Date.now() + 300_000, refreshExpiresAt: Date.now() + 3_600_000,
      user: { id: "test", name: "测试用户" },
    }
    values.set(key, JSON.stringify(stored))
    const store = mock(async (name: string, value: string) => {
      if (name === active) throw new Error("禁止重复写入同一个服务标识")
      values.set(name, value)
    })
    const auth = new MarketplaceAuth({
      get: async (name: string) => values.get(name), store,
    } as unknown as vscode.SecretStorage, () => origin)
    globalThis.fetch = mock(async () => Response.json({
      accessToken: "new", refreshToken: "new-refresh", expiresIn: 900, refreshExpiresIn: 3600,
      user: { id: "test", displayName: "测试用户" },
    })) as typeof fetch

    expect(await auth.access(true)).toBe("old")
    expect(store).not.toHaveBeenCalled()
    expect(globalThis.fetch).not.toHaveBeenCalled()
    values.set(key, JSON.stringify({ ...stored, accessExpiresAt: Date.now() - 1 }))
    expect(await auth.access()).toBe("new")
    expect(store).toHaveBeenCalledTimes(1)
    expect(globalThis.fetch).toHaveBeenCalledTimes(1)
    const renewed = JSON.parse(values.get(key)!)
    expect(renewed.accessExpiresAt - renewed.refreshAfter).toBe(120_000)
  })

  it("认证服务已轮换后只重试保存，并在迟到的写入完成后执行退出", async () => {
    const origin = "https://writeback.example.com"
    const active = "chipmate.v2.marketplace.ldap.active-origin"
    const key = `chipmate.v2.marketplace.ldap.${createHash("sha256").update(origin).digest("hex")}`
    const values = new Map([[active, origin], [key, JSON.stringify({
      accessToken: "old", refreshToken: "old-refresh", accessExpiresAt: 0, refreshExpiresAt: Date.now() + 3_600_000,
      user: { id: "test", name: "测试用户" },
    })]])
    const entered = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    let writes = 0
    const auth = new MarketplaceAuth({
      get: async (name: string) => values.get(name),
      store: async (name: string, value: string) => {
        if (++writes === 1) throw new Error("模拟系统存储写入失败")
        entered.resolve()
        await release.promise
        values.set(name, value)
      },
      delete: async (name: string) => { values.delete(name) },
    } as unknown as vscode.SecretStorage, () => origin)
    const requests: string[] = []
    globalThis.fetch = mock(async (input) => {
      const action = new URL(String(input)).pathname.split("/").at(-1)!
      requests.push(action)
      return action === "revoke" ? new Response(null, { status: 204 }) : Response.json({
        accessToken: "new", refreshToken: "new-refresh", expiresIn: 900, refreshExpiresIn: 3600,
        user: { id: "test", displayName: "测试用户" },
      })
    }) as typeof fetch

    await expect(auth.access()).rejects.toMatchObject({ code: "LDAP_RETRY" })
    const saving = auth.access().catch((error: unknown) => error)
    await entered.promise
    const logout = auth.logout()
    expect(requests).toEqual(["refresh"])
    release.resolve()
    await logout
    expect(await saving).toMatchObject({ message: expect.stringContaining("登录上下文已变化") })
    expect(requests).toEqual(["refresh", "revoke"])
    expect(values.has(key)).toBe(false)
    expect(await auth.access()).toBeUndefined()
  })

  it.each(["暂时拒绝", "底层读取迟到", "等待读取时取消"])("已过期且轮换结果未知时，%s 仍只申请一次设备授权", async (scenario) => {
    const directory = await mkdtemp(join(tmpdir(), "chipmate-expired-manual-login-"))
    const origin = "https://manual.example.test"
    const key = `chipmate.v2.marketplace.ldap.${fingerprint(origin)}`
    const family = fingerprint("旧刷新凭据")
    const values = new Map([[key, JSON.stringify({
      accessToken: "旧访问凭据", refreshToken: "旧刷新凭据", renewalId: family,
      accessExpiresAt: Date.now() - 1_000, refreshExpiresAt: Date.now() + 3_600_000,
      user: { id: "alice", name: "测试账号" },
    })], ["chipmate.v2.marketplace.ldap.active-origin", origin]])
    let readable = false
    let authorized = false
    const cancel = new AbortController()
    let grantReads = 0
    let slowReads = 0
    const timeout = AbortSignal.timeout.bind(AbortSignal)
    const clock = spyOn(AbortSignal, "timeout").mockImplementation(ms =>
      timeout(scenario === "底层读取迟到" && ms === 5_000 ? 20 : scenario === "底层读取迟到" && ms === 12_000 ? 70 : ms))
    const auth = new MarketplaceAuth({
      get: async (name: string) => {
        if (authorized && name === key && JSON.parse(values.get(key)!).accessToken === "旧访问凭据") grantReads++
        if (authorized && !readable && scenario !== "暂时拒绝" && name === key) {
          slowReads++
          if (scenario === "等待读取时取消") cancel.abort()
          await new Promise(resolve => setTimeout(resolve, 180))
          readable = true
        }
        if (name === key && !readable) throw new Error("测试凭据暂不可读")
        return values.get(name)
      },
      store: async (name: string, value: string) => { values.set(name, value) },
    } as unknown as vscode.SecretStorage, () => origin)
    auth.setRefreshScope(directory)
    const calls: string[] = []
    globalThis.fetch = mock(async (input) => {
      const route = new URL(String(input)).pathname
      calls.push(route)
      if (route.endsWith("/code")) {
        expect(readable).toBe(false)
        return Response.json({
          deviceCode: "测试设备", userCode: "TEST-CODE", expiresIn: 60, interval: 5,
          verificationUriComplete: `${origin}/device`,
        })
      }
      expect(route).toBe("/api/v1/auth/device/token")
      authorized = true
      if (scenario === "暂时拒绝") setTimeout(() => { readable = true }, 150)
      return Response.json({
        accessToken: "新访问凭据", refreshToken: "新刷新凭据", expiresIn: 900, refreshExpiresIn: 3_600,
        user: { id: "alice", displayName: "测试账号" },
      })
    }) as typeof fetch
    try {
      await writeCheckpoint(directory, `${origin}:${family}`, {
        access: fingerprint("旧访问凭据"), refresh: fingerprint("旧刷新凭据"),
        expiresAt: Date.now() - 1_000, pending: true,
      })
      const attempts = [auth.reauthenticate(family, cancel.signal), auth.reauthenticate(family, cancel.signal)]
      if (scenario === "等待读取时取消") {
        await Promise.allSettled(attempts)
        await new Promise(resolve => setTimeout(resolve, 220))
        expect(JSON.parse(values.get(key)!).accessToken).toBe("旧访问凭据")
        expect(calls).toEqual(["/api/v1/auth/device/code", "/api/v1/auth/device/token"])
        return
      }
      expect(await Promise.all(attempts)).toEqual(["新访问凭据", "新访问凭据"])
      expect(calls).toEqual(["/api/v1/auth/device/code", "/api/v1/auth/device/token"])
      if (scenario === "底层读取迟到") {
        expect(slowReads).toBe(1)
        // 锁外的一次长读返回后，在持锁提交前再复核一次。
        expect(grantReads).toBe(2)
      }
      expect((await auth.snapshot())?.user.id).toBe("alice")
    } finally {
      clock.mockRestore()
      await rm(directory, { recursive: true, force: true })
    }
  }, 12_000)

  it("点击登录不能被正在进行的静默检查吞掉", async () => {
    const origin = "https://market.example.com"
    const entered = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    let reads = 0
    const secrets = {
      get: async () => {
        if (++reads === 1) {
          entered.resolve()
          await release.promise
        }
        return undefined
      },
      store: async () => {},
      delete: async () => {},
    } as unknown as vscode.SecretStorage
    globalThis.fetch = mock(async () => Response.json({
      deviceCode: "test-device",
      userCode: "TEST-CODE",
      verificationUriComplete: `${origin}/device?user_code=TEST-CODE`,
      expiresIn: 600,
      interval: 5,
    })) as unknown as typeof fetch
    const opened = spyOn(vscode.env, "openExternal").mockResolvedValue(false)
    try {
      const auth = new MarketplaceAuth(secrets, () => origin)
      auth.onDeviceAuthorization(() => {
        if (auth.deviceAuthorization()?.browser === "failed") auth.cancelDeviceLogin()
      })
      const silent = auth.access(false)
      await entered.promise
      const interactive = auth.access(true)
      release.resolve()
      expect(await silent).toBeUndefined()
      expect(await interactive).toBeUndefined()
      expect(opened).toHaveBeenCalledTimes(1)
      expect(globalThis.fetch).toHaveBeenCalledTimes(1)
    } finally {
      release.resolve()
      opened.mockRestore()
    }
  })

  it("浏览器异常保留手动授权入口，取消后迟到的浏览器结果不能恢复旧授权", async () => {
    const origin = "https://market.example.com"
    const secrets = {
      get: async () => undefined, store: async () => {}, delete: async () => {},
    } as unknown as vscode.SecretStorage
    globalThis.fetch = mock(async () => Response.json({
      deviceCode: "仅宿主持有的设备密钥", userCode: "TEST-CODE",
      verificationUriComplete: `${origin}/device?user_code=TEST-CODE`, expiresIn: 600, interval: 5,
    })) as unknown as typeof fetch
    const opened = spyOn(vscode.env, "openExternal").mockRejectedValueOnce(new Error("客户端无法打开浏览器"))
    const ready = Promise.withResolvers<void>()
    const late = Promise.withResolvers<boolean>()
    const auth = new MarketplaceAuth(secrets, () => origin)
    auth.onDeviceAuthorization(() => {
      if (auth.deviceAuthorization()?.browser === "failed") ready.resolve()
    })
    try {
      const pending = auth.access(true)
      await ready.promise
      expect(auth.deviceAuthorization()).toEqual({
        url: `${origin}/device?user_code=TEST-CODE`, userCode: "TEST-CODE", browser: "failed",
      })
      opened.mockImplementationOnce(() => late.promise)
      const reopening = auth.openDevicePage()
      auth.cancelDeviceLogin()
      expect(await pending).toBeUndefined()
      late.resolve(true)
      await reopening
      expect(auth.deviceAuthorization()).toBeUndefined()
      expect(globalThis.fetch).toHaveBeenCalledTimes(1)
    } finally {
      late.resolve(false)
      auth.cancelDeviceLogin()
      opened.mockRestore()
    }
  })

  it("取消共享的交互登录后不会再次自动弹出授权", async () => {
    const origin = "https://market.example.com"
    const secrets = {
      get: async () => undefined,
      store: async () => {},
      delete: async () => {},
    } as unknown as vscode.SecretStorage
    globalThis.fetch = mock(async () => Response.json({
      deviceCode: "test-device",
      userCode: "TEST-CODE",
      verificationUriComplete: `${origin}/device?user_code=TEST-CODE`,
      expiresIn: 600,
      interval: 5,
    })) as unknown as typeof fetch
    const opened = spyOn(vscode.env, "openExternal").mockResolvedValue(true)
    const progress = spyOn(vscode.window, "withProgress").mockResolvedValue(undefined)
    try {
      const auth = new MarketplaceAuth(secrets, () => origin)
      expect(await Promise.all([auth.access(true), auth.access(true)])).toEqual([undefined, undefined])
      expect(opened).toHaveBeenCalledTimes(1)
      expect(progress).toHaveBeenCalledTimes(1)
      expect(globalThis.fetch).toHaveBeenCalledTimes(1)
    } finally {
      opened.mockRestore()
      progress.mockRestore()
    }
  })

  it("按 Server Origin 隔离凭据，并在切换时撤销旧会话", async () => {
    const oldOrigin = "https://old.example.com"
    const nextOrigin = "https://new.example.com"
    const oldKey = key(oldOrigin)
    const values = new Map<string, string>([
      ["chipmate.v2.marketplace.ldap.active-origin", oldOrigin],
      [oldKey, JSON.stringify({
        accessToken: "old-access-token",
        refreshToken: "old-refresh-token",
        accessExpiresAt: Date.now() + 60_000,
        refreshExpiresAt: Date.now() + 60_000,
        user: { name: "Alice" },
      })],
    ])
    const requests: Array<{ url: string; authorization?: string }> = []
    globalThis.fetch = mock(async (input: string | URL | Request, init?: RequestInit) => {
      requests.push({
        url: String(input),
        ...(typeof init?.headers === "object" && !Array.isArray(init.headers)
          ? { authorization: (init.headers as Record<string, string>).authorization }
          : {}),
      })
      return new Response(null, { status: 204 })
    }) as typeof fetch
    const secrets = {
      get: async (name: string) => values.get(name),
      store: async (name: string, value: string) => void values.set(name, value),
      delete: async (name: string) => void values.delete(name),
    } as unknown as vscode.SecretStorage
    const auth = new MarketplaceAuth(secrets, () => nextOrigin)

    expect(await auth.access(false)).toBeUndefined()
    expect(requests).toEqual([
      { url: `${oldOrigin}/api/v1/auth/token/revoke`, authorization: "Bearer old-access-token" },
    ])
    expect(values.has(oldKey)).toBeFalse()
    expect(values.get("chipmate.v2.marketplace.ldap.active-origin")).toBe(nextOrigin)
  })

  it("受保护请求遇到 401 时只轮换一次并重试一次", async () => {
    const origin = "https://market.example.com"
    const values = new Map<string, string>([
      ["chipmate.v2.marketplace.ldap.active-origin", origin],
      [key(origin), JSON.stringify({
        accessToken: "expired-access",
        refreshToken: "refresh-once",
        accessExpiresAt: Date.now() + 60_000,
        refreshExpiresAt: Date.now() + 60_000,
        user: { name: "Alice" },
      })],
    ])
    let refreshes = 0
    globalThis.fetch = mock(async () => {
      refreshes += 1
      return new Response(JSON.stringify({
        accessToken: "fresh-access",
        refreshToken: "fresh-refresh",
        expiresIn: 900,
        refreshExpiresIn: 2_592_000,
        user: { displayName: "Alice" },
      }), { status: 200, headers: { "content-type": "application/json" } })
    }) as typeof fetch
    const secrets = {
      get: async (name: string) => values.get(name),
      store: async (name: string, value: string) => void values.set(name, value),
      delete: async (name: string) => void values.delete(name),
    } as unknown as vscode.SecretStorage
    const auth = new MarketplaceAuth(secrets, () => origin)
    const attempts: string[] = []
    const result = await auth.authorized(async (token) => {
      attempts.push(token)
      if (token === "expired-access") throw Object.assign(new Error("过期"), { status: 401 })
      return "完成"
    })

    expect(result).toBe("完成")
    expect(attempts).toEqual(["expired-access", "fresh-access"])
    expect(refreshes).toBe(1)
  })
})

function key(origin: string) {
  return `chipmate.v2.marketplace.ldap.${createHash("sha256").update(origin).digest("hex")}`
}

describe("LDAP 多窗口刷新", () => {
  it("同一 SSH 主机上不同客户端的独立登录可以分别刷新", async () => {
    const scope = await mkdtemp(join(tmpdir(), "ldap-separate-logins-"))
    const origin = "https://market.example.com"
    const hosts = ["first", "second"].map((id) => {
      const values = new Map([[key(origin), JSON.stringify({ accessToken: id, refreshToken: id + "-refresh", accessExpiresAt: 0, refreshExpiresAt: Date.now() + 60000, user: { name: "测试用户" } })]])
      const secrets = {
        get: async (name: string) => values.get(name),
        store: async (name: string, value: string) => { values.set(name, value) },
        delete: async (name: string) => { values.delete(name) },
      } as unknown as vscode.SecretStorage
      const auth = new MarketplaceAuth(secrets, () => origin)
      auth.setRefreshScope(scope)
      return auth
    })
    const rotations: string[] = []
    globalThis.fetch = mock(async (_input: unknown, init?: RequestInit) => {
      const { refreshToken } = JSON.parse(String(init?.body)) as { refreshToken: string }
      rotations.push(refreshToken)
      return Response.json({ accessToken: refreshToken + "-next", refreshToken: refreshToken + "-rotated", expiresIn: 900, refreshExpiresIn: 3000, user: { displayName: "测试用户" } })
    }) as unknown as typeof fetch
    try {
      expect(await hosts[0]!.access(false)).toBe("first-refresh-next")
      expect(await hosts[1]!.access(false)).toBe("second-refresh-next")
      expect(rotations).toEqual(["first-refresh", "second-refresh"])
    } finally {
      await rm(scope, { recursive: true, force: true })
    }
  })

  it("进入刷新流程前缓存已同步时复用刚轮换的凭据", async () => {
    const origin = "https://market.example.com"
    const token = { accessToken: "old", refreshToken: "refresh", accessExpiresAt: 0, refreshExpiresAt: Date.now() + 60000, user: { name: "测试用户" } }
    const updated = { ...token, accessToken: "next", refreshToken: "next-refresh", accessExpiresAt: Date.now() + 60000 }
    let reads = 0
    const secrets = {
      get: async (name: string) => name === key(origin) ? JSON.stringify(reads++ ? updated : token) : origin,
      store: async () => {},
      delete: async () => {},
    } as unknown as vscode.SecretStorage
    const refresh = mock(async () => Response.json({}, { status: 401 }))
    globalThis.fetch = refresh as unknown as typeof fetch
    const auth = new MarketplaceAuth(secrets, () => origin)
    expect(await auth.access(false)).toBe("next")
    expect(refresh).not.toHaveBeenCalled()
  })

  it("独立宿主缓存延迟同步时等待新凭据，不能重放旧刷新令牌", async () => {
    const scope = await mkdtemp(join(tmpdir(), "ldap-cache-test-"))
    const origin = "https://market.example.com"
    const saved = JSON.stringify({ accessToken: "old", refreshToken: "refresh", accessExpiresAt: 0, refreshExpiresAt: Date.now() + 60000, user: { name: "测试用户" } })
    const caches = [new Map([[key(origin), saved]]), new Map([[key(origin), saved]])]
    const timers: ReturnType<typeof setTimeout>[] = []
    const hosts = caches.map((cache) => new MarketplaceAuth({
      get: async (name: string) => cache.get(name),
      store: async (name: string, value: string) => {
        cache.set(name, value)
        timers.push(setTimeout(() => caches.forEach((other) => other.set(name, value)), 400))
      },
      delete: async (name: string) => { caches.forEach((other) => other.delete(name)) },
    } as unknown as vscode.SecretStorage, () => origin))
    hosts.forEach((host) => host.setRefreshScope(scope))
    let rotations = 0
    globalThis.fetch = mock(async () => {
      rotations++
      if (rotations > 1) return Response.json({ code: "REFRESH_TOKEN_REPLAY" }, { status: 401 })
      return Response.json({ accessToken: "next", refreshToken: "next-refresh", expiresIn: 900, refreshExpiresIn: 3000, user: { displayName: "测试用户" } })
    }) as typeof fetch
    try {
      expect(await Promise.all(hosts.map((host) => host.access(false)))).toEqual(["next", "next"])
      expect(rotations).toBe(1)
    } finally {
      timers.forEach(clearTimeout)
      await rm(scope, { recursive: true, force: true })
    }
  })

  it("宿主退出后仍记住结果不明的续期，新的宿主不能重放", async () => {
    const scope = await mkdtemp(join(tmpdir(), "ldap-pending-test-"))
    const origin = "https://market.example.com"
    const values = new Map([[key(origin), JSON.stringify({ accessToken: "old", refreshToken: "refresh", accessExpiresAt: 0, refreshExpiresAt: Date.now() + 60000, user: { name: "测试用户" } })]])
    const secrets = { get: async (name: string) => values.get(name), store: async (name: string, value: string) => { values.set(name, value) }, delete: async (name: string) => { values.delete(name) } } as unknown as vscode.SecretStorage
    globalThis.fetch = mock(async () => { throw new Error("连接中断") }) as typeof fetch
    try {
      const first = new MarketplaceAuth(secrets, () => origin)
      first.setRefreshScope(scope)
      await expect(first.access(false)).rejects.toThrow("结果未确认")
      const restarted = new MarketplaceAuth(secrets, () => origin)
      restarted.setRefreshScope(scope)
      await expect(restarted.access(false)).rejects.toThrow("结果未确认")
      expect(globalThis.fetch).toHaveBeenCalledTimes(1)
    } finally {
      await rm(scope, { recursive: true, force: true })
    }
  })

  it("两个宿主共享 profile 时只轮换一次刷新令牌", async () => {
    const scope = await mkdtemp(join(tmpdir(), "ldap-shared-profile-"))
    const origin = "https://market.example.com"
    const values = new Map([[key(origin), JSON.stringify({ accessToken: "old", refreshToken: "refresh", accessExpiresAt: 0, refreshExpiresAt: Date.now() + 60000, user: { name: "测试用户" } })]])
    const secrets = { get: async (name: string) => values.get(name), store: async (name: string, value: string) => { values.set(name, value) }, delete: async (name: string) => { values.delete(name) } } as unknown as vscode.SecretStorage
    let rotations = 0
    globalThis.fetch = mock(async () => {
      rotations++
      await new Promise(resolve => setTimeout(resolve, 50))
      return Response.json({ accessToken: "next", refreshToken: "next-refresh", expiresIn: 900, refreshExpiresIn: 3000, user: { displayName: "测试用户" } })
    }) as typeof fetch
    const first = new MarketplaceAuth(secrets, () => origin), second = new MarketplaceAuth(secrets, () => origin)
    first.setRefreshScope(scope)
    second.setRefreshScope(scope)
    try {
      expect(await Promise.all([first.access(false), second.access(false)])).toEqual(["next", "next"])
      expect(rotations).toBe(1)
    } finally {
      await rm(scope, { recursive: true, force: true })
    }
  })
})

describe("跨窗口凭据恢复回归", () => {
  for (const visible of [true, false]) {
    it(`等待设备授权期间同族续期完成，${visible ? "复用新凭据" : "仅摘要可见时保留写入"}`, async () => {
      const scope = await mkdtemp(join(tmpdir(), "chipmate-device-new-credential-"))
      const origin = "https://sync-device.example.com"
      const key = `chipmate.v2.marketplace.ldap.${fingerprint(origin)}`
      const family = fingerprint("old-refresh")
      const old = {
        renewalId: family, accessToken: "old-access", refreshToken: "old-refresh", accessExpiresAt: 0,
        refreshExpiresAt: Date.now() + 3600000, user: { id: "alice", name: "测试账号" },
      }
      const values = new Map([[key, JSON.stringify(old)], ["chipmate.v2.marketplace.ldap.active-origin", origin]])
      const auth = new MarketplaceAuth({
        get: async (key: string) => values.get(key),
        store: async (key: string, value: string) => { values.set(key, value) },
        delete: async (key: string) => { values.delete(key) },
      } as unknown as vscode.SecretStorage, () => origin)
      auth.setRefreshScope(scope)
      await writeCheckpoint(scope, `${origin}:${family}`, {
        access: fingerprint("renewed-before"), refresh: fingerprint("rotated-before"), expiresAt: Date.now() + 60_000,
      })
      const timeout = AbortSignal.timeout
      const clock = spyOn(AbortSignal, "timeout").mockImplementation((ms) => timeout(ms === 12_000 ? 100 : ms))
      const timer = globalThis.setTimeout
      const poll = spyOn(globalThis, "setTimeout").mockImplementation((callback, ms, ...args) =>
        timer(callback, ms === 5000 ? 10 : ms, ...args),
      )
      const paths: string[] = []
      globalThis.fetch = mock(async (url) => {
        const path = new URL(String(url)).pathname
        paths.push(path)
        if (path === "/api/v1/auth/device/code") {
          return Response.json({
            deviceCode: "test-device", userCode: "TEST-CODE", expiresIn: 900, interval: 5,
            verificationUriComplete: `${origin}/device`,
          })
        }
        expect(path).toBe("/api/v1/auth/device/token")
        const recent = { ...old, accessToken: "renewed-during", refreshToken: "rotated-during", accessExpiresAt: Date.now() + 900_000 }
        if (visible) values.set(key, JSON.stringify(recent))
        await writeCheckpoint(scope, `${origin}:${family}`, {
          access: fingerprint(recent.accessToken), refresh: fingerprint(recent.refreshToken), expiresAt: recent.accessExpiresAt,
        })
        return Response.json({
          accessToken: "unused-device-access", refreshToken: "unused-device-refresh", expiresIn: 900,
          refreshExpiresIn: 3600, user: { id: "alice", displayName: "测试账号" },
        })
      }) as typeof fetch
      try {
        if (visible) await expect(auth.access(true)).resolves.toBe("renewed-during")
        else await expect(auth.access(true)).rejects.toMatchObject({ code: "LDAP_RETRY" })
        expect(paths).toEqual(["/api/v1/auth/device/code", "/api/v1/auth/device/token"])
        expect(JSON.parse(values.get(key)!).accessToken).toBe(visible ? "renewed-during" : "old-access")
      } finally {
        auth.invalidate()
        poll.mockRestore()
        clock.mockRestore()
        await rm(scope, { recursive: true, force: true })
      }
    })
  }

  it("刷新服务暂时失败时保留凭据，不申请新设备码", async () => {
    const origin = "https://market.example.com"
    const saved = JSON.stringify({ accessToken: "old", refreshToken: "refresh", accessExpiresAt: 0, refreshExpiresAt: Date.now() + 60000, user: { name: "测试用户" } })
    const values = new Map([[key(origin), saved]])
    const secrets = { get: async (name: string) => values.get(name), store: async (name: string, value: string) => { values.set(name, value) }, delete: async (name: string) => { values.delete(name) } } as unknown as vscode.SecretStorage
    const requests: string[] = []
    globalThis.fetch = mock(async (input) => { requests.push(String(input)); return Response.json({ refreshState: "unchanged" }, { status: 503 }) }) as typeof fetch
    await expect(new MarketplaceAuth(secrets, () => origin).access(true)).rejects.toThrow("暂时不可用")
    expect(values.get(key(origin))).toBe(saved)
    expect(requests).toEqual([`${origin}/api/v1/auth/token/refresh`])
  })

  it("第一个窗口已发放新凭据但第二个缓存还没同步时，不发第二个设备码", async () => {
    const origin = "https://device-sharing.example.com"
    const scope = await mkdtemp(join(tmpdir(), "chipmate-device-sharing-"))
    const firstCache = new Map<string, string>()
    const secondCache = new Map<string, string>()
    const window = (cache: Map<string, string>) => {
      const auth = new MarketplaceAuth({
        get: async (key: string) => cache.get(key),
        store: async (key: string, value: string) => { cache.set(key, value) },
        delete: async (key: string) => { cache.delete(key) },
      } as unknown as vscode.SecretStorage, () => origin)
      auth.setRefreshScope(scope)
      return auth
    }
    const first = window(firstCache)
    const second = window(secondCache)
    const timer = globalThis.setTimeout
    const poll = spyOn(globalThis, "setTimeout").mockImplementation((callback, ms, ...args) =>
      timer(callback, ms === 5000 ? 10 : ms, ...args),
    )
    let codes = 0
    globalThis.fetch = mock(async (url) => {
      if (String(url).endsWith("/device/code")) {
        codes++
        return Response.json({
          deviceCode: "test-device", userCode: "TEST-CODE", verificationUriComplete: `${origin}/device`,
          expiresIn: 900, interval: 5,
        })
      }
      return Response.json({
        accessToken: "device-access", refreshToken: "device-refresh", expiresIn: 900,
        refreshExpiresIn: 3600, user: { id: "alice", displayName: "测试账号" },
      })
    }) as typeof fetch
    try {
      expect(await first.access(true)).toBe("device-access")
      await expect(second.access(true)).rejects.toMatchObject({ code: "LDAP_RETRY" })
      expect(codes).toBe(1)
      for (const [name, value] of firstCache) secondCache.set(name, value)
      expect(await second.access(true)).toBe("device-access")
      expect(codes).toBe(1)
    } finally {
      first.invalidate()
      second.invalidate()
      poll.mockRestore()
      await rm(scope, { recursive: true, force: true })
    }
  })

  it("等待另一个窗口授权后复用凭据，不重复申请设备码", async () => {
    const origin = "https://market.example.com"
    const values = new Map<string, string>()
    const secrets = { get: async (name: string) => values.get(name), store: async (name: string, value: string) => { values.set(name, value) }, delete: async (name: string) => { values.delete(name) } } as unknown as vscode.SecretStorage
    const entered = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    globalThis.fetch = mock(async () => Response.json({ deviceCode: "测试设备", userCode: "TEST-CODE", verificationUriComplete: `${origin}/device?user_code=TEST-CODE`, expiresIn: 600, interval: 5 })) as typeof fetch
    const opened = spyOn(vscode.env, "openExternal").mockResolvedValue(false)
    const progress = spyOn(vscode.window, "withProgress").mockImplementation(async () => {
      entered.resolve()
      await release.promise
      values.set(key(origin), JSON.stringify({ accessToken: "shared", refreshToken: "refresh", accessExpiresAt: Date.now() + 900000, refreshExpiresAt: Date.now() + 3600000, user: { name: "测试用户" } }))
      return undefined
    })
    try {
      const first = new MarketplaceAuth(secrets, () => origin)
      const second = new MarketplaceAuth(secrets, () => origin)
      first.setRefreshScope(`device-regression-${process.pid}`); second.setRefreshScope(`device-regression-${process.pid}`)
      const pending = first.access(true)
      await entered.promise
      const next = second.access(true)
      const cancelled = new MarketplaceAuth(secrets, () => origin)
      cancelled.setRefreshScope(`device-regression-${process.pid}`)
      const waiting = cancelled.access(true)
      // 等待授权锁时也必须能取消，且不得生成第三个设备码。
      await Bun.sleep(10)
      cancelled.cancelDeviceLogin()
      expect(await waiting).toBeUndefined()
      release.resolve()
      await pending
      expect(await next).toBe("shared")
      expect(globalThis.fetch).toHaveBeenCalledTimes(1)
    } finally { release.resolve(); opened.mockRestore(); progress.mockRestore() }
  })
})


it("结果不明的续期不会重放刷新令牌，其他窗口保存的新凭据可恢复", async () => {
  const origin = "https://market.example.com"
  const saved = { accessToken: "old", refreshToken: "refresh", accessExpiresAt: 0, refreshExpiresAt: Date.now() + 60000, user: { name: "测试用户" } }
  const values = new Map([[key(origin), JSON.stringify(saved)]])
  const secrets = { get: async (name: string) => values.get(name), store: async (name: string, value: string) => { values.set(name, value) }, delete: async (name: string) => { values.delete(name) } } as unknown as vscode.SecretStorage
  let calls = 0
  globalThis.fetch = mock(async () => { calls++; throw new Error("连接中断") }) as typeof fetch
  const auth = new MarketplaceAuth(secrets, () => origin)
  await expect(auth.access(false)).rejects.toThrow("结果未确认")
  await expect(auth.access(false)).rejects.toThrow("结果未确认")
  expect(calls).toBe(1)
  values.set(key(origin), JSON.stringify({ ...saved, accessToken: "fresh", refreshToken: "next", accessExpiresAt: Date.now() + 60000 }))
  expect(await auth.access(false)).toBe("fresh")
})
