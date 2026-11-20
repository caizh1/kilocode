import { afterEach, describe, expect, it, mock, spyOn } from "bun:test"
import { createHash } from "node:crypto"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import * as vscode from "vscode"
import { MarketplaceAuth } from "../../src/services/marketplace/auth"

const originalFetch = globalThis.fetch

afterEach(() => {
  globalThis.fetch = originalFetch
})

describe("MarketplaceAuth", () => {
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
