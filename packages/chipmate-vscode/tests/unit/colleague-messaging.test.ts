import { afterEach, expect, it, mock, spyOn } from "bun:test"
import { createHash, randomUUID } from "node:crypto"
import type * as vscode from "vscode"
import { ColleagueMessaging } from "../../src/chipmate-provider/colleague-messaging"
import * as server from "../../src/services/chipmate-server"
import type { ChipMateConnectionService } from "../../src/services/cli-backend/connection-service"
import * as enterprise from "../../src/services/enterprise-login"
import type { ColleagueResponse } from "../../src/shared/colleague-messaging"

const origin = "https://messaging.example.com"
const key = `chipmate.v2.marketplace.ldap.${createHash("sha256").update(origin).digest("hex")}`
const originalFetch = globalThis.fetch

afterEach(() => {
  globalThis.fetch = originalFetch
  mock.restore()
})

function setup(connection = {} as ChipMateConnectionService) {
  let scope = "account-a"
  const login = {
    snapshot: () => ({ authenticated: true, accountScope: scope }),
    onDidChange: () => ({ dispose() {} }),
  }
  spyOn(enterprise, "enterpriseLogin").mockReturnValue(login as ReturnType<typeof enterprise.enterpriseLogin>)
  spyOn(server, "resolveChipmateServer").mockReturnValue({ baseUrl: origin, source: "saved" })
  const values = new Map([
    ["chipmate.v2.marketplace.ldap.active-origin", origin],
    [key, JSON.stringify({ accessToken: "旧令牌", refreshToken: "旧刷新凭据", accessExpiresAt: Date.now() + 600_000,
      refreshExpiresAt: Date.now() + 1_800_000, user: { id: "a", name: "甲" } })],
  ])
  const secrets = {
    get: async (name: string) => values.get(name),
    store: async (name: string, value: string) => { values.set(name, value) },
    delete: async (name: string) => { values.delete(name) },
  }
  const messaging = new ColleagueMessaging({ secrets } as vscode.ExtensionContext, connection)
  const id = randomUUID()
  const messages: ColleagueResponse[] = []
  const deliver = () => messaging.handle({ type: "colleagueRequest", id, action: "contacts", query: "李明" },
    scope, () => "/fixture", () => true, (message) => messages.push(message))
  return { messaging, id, messages, deliver, changeScope: () => { scope = "account-b" } }
}

it.each(["inbox", "updates"] as const)("拒绝缺少版本的私聊响应，防止 %s 触发连续轮询", async action => {
  const { messaging, id, messages } = setup()
  globalThis.fetch = mock(async () => Response.json({ ok: true, accepted: 0 })) as typeof fetch
  try {
    await messaging.handle({ type: "colleagueRequest", id, ...(action === "inbox" ? { action } : { action, version: "a:0" }) },
      "account-a", () => "/fixture", () => true, message => messages.push(message))
    expect(messages).toEqual([expect.objectContaining({ ok: false, status: 502 })])
  } finally {
    messaging.dispose()
  }
})

it.each(["取消", "切换账号"])("私聊请求%s时，迟到的响应不会触发 LDAP 续期", async (reason) => {
  const { messaging, id, messages, deliver, changeScope } = setup()
  const response = Promise.withResolvers<Response>()
  const received = Promise.withResolvers<void>()
  const calls: string[] = []
  globalThis.fetch = mock(async (url: string) => {
    const path = new URL(url).pathname
    calls.push(path)
    if (path.endsWith("/contacts")) {
      received.resolve()
      return response.promise
    }
    return new Response(null, { status: 503 })
  }) as typeof fetch
  try {
    const request = deliver()
    await received.promise
    if (reason === "取消") messaging.cancel(id)
    else changeScope()
    response.resolve(Response.json([]))
    await request
    expect(calls).toEqual(["/api/v1/messaging/contacts"])
    expect(messages).toEqual([expect.objectContaining({ ok: false, id })])
  } finally {
    messaging.dispose()
  }
})

it("私聊服务器实际返回 401 时仍使用续期后的凭据重试", async () => {
  const { messaging, messages, deliver } = setup()
  const calls: string[] = []
  globalThis.fetch = mock(async (url: string, options?: RequestInit) => {
    const path = new URL(url).pathname
    calls.push(path)
    if (path.endsWith("/refresh")) return Response.json({
      accessToken: "renewed", refreshToken: "fresh", expiresIn: 900, refreshExpiresIn: 3600,
      user: { id: "a", displayName: "甲" },
    })
    if (calls.length === 1) return new Response(null, { status: 401 })
    expect(new Headers(options?.headers).get("authorization")).toBe("Bearer renewed")
    return Response.json([])
  }) as typeof fetch
  try {
    await deliver()
    expect(calls).toEqual(["/api/v1/messaging/contacts", "/api/v1/auth/token/refresh", "/api/v1/messaging/contacts"])
    expect(messages).toEqual([expect.objectContaining({ ok: true, value: [] })])
  } finally {
    messaging.dispose()
  }
})

it.each([true, false])("分享准备只在有实际进展时延长超时（进度递增为 %s）", async (moving) => {
  const original = globalThis.setTimeout
  spyOn(globalThis, "setTimeout").mockImplementation(((callback, delay, ...args) =>
    original(callback, delay === 120_000 ? 650 : delay, ...args)) as typeof setTimeout)
  const operations: string[] = []
  let polls = 0
  const archive = { id: randomUUID(), manifest: { title: "测试预览", bytes: 500, chunks: 1, digest: "a".repeat(64) }, volumes: 1 }
  const connection = {
    getClientAsync: async () => ({
      session: { get: async ({ sessionID }: { sessionID: string }) => ({ data: { id: sessionID, directory: "/fixture" } }) },
      chipmate: {
        colleagueArchive: async ({ body }: { body: { action: string } }) => {
          operations.push(body.action)
          if (body.action !== "prepare-status") return { response: new Response() }
          polls++
          const data = polls < 3 ? { done: moving ? polls * 100 : 100 } : archive
          return { response: new Response(), data }
        },
      },
    }),
  } as unknown as ChipMateConnectionService
  const { messaging, id, messages } = setup(connection)
  try {
    await messaging.handle({ type: "colleagueRequest", id, action: "prepare", sessionID: "ses_test" },
      "account-a", () => "/fixture", () => true, (message) => messages.push(message))
    expect(messages.filter((message) => "progress" in message).map((message) => message.progress.done))
      .toEqual(moving ? [100, 200] : [100])
    expect(messages.at(-1)).toMatchObject({ id, ok: moving })
    expect(operations).toContain(moving ? "prepare-ack" : "prepare-cancel")
  } finally {
    messaging.dispose()
  }
})
