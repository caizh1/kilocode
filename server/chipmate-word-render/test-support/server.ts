import assert from "node:assert/strict"
import { mkdir, mkdtemp, rm } from "node:fs/promises"
import { resolve, join } from "node:path"
import { randomUUID } from "node:crypto"
import type { TestContext } from "node:test"
import type { FastifyInstance } from "fastify"
import { MarketDb } from "@chipmate/market-db"
import { build } from "../apps/api/src/index.ts"
import { authentication } from "../apps/api/test/auth-fixture.ts"
import { LdapError } from "../apps/api/src/ldap.ts"

export interface Session { cookie: string; csrf: string; id: string }

export async function server(context?: Pick<TestContext, "after">, port = 0, configure?: (app: FastifyInstance) => void) {
  const root = resolve(".runtime/skill-market/http")
  await mkdir(root, { recursive: true })
  const dir = await mkdtemp(join(root, "case-"))
  const db = new MarketDb({ dir: join(dir, "db") })
  const clock = { now: Date.now(), unavailable: false }
  const auth = await authentication(db, () => clock.now)
  const authenticate = auth.ldap.authenticate.bind(auth.ldap)
  auth.ldap.authenticate = async (config, bind, username, password) => {
    const name = username.trim().toLowerCase()
    if (clock.unavailable) throw new LdapError("LDAP_UNAVAILABLE", "测试目录当前不可用。")
    if (name === "unknown") throw new LdapError("LDAP_CREDENTIALS_INVALID", "用户名或密码错误。")
    return authenticate(config, bind, name, password === "特殊 密码!中文" ? "password" : password)
  }
  const lookup = auth.ldap.lookup.bind(auth.ldap)
  auth.ldap.lookup = async (...args) => {
    if (clock.unavailable) throw new LdapError("LDAP_UNAVAILABLE", "测试目录当前不可用。")
    return lookup(...args)
  }
  let app = build(db, { auth, now: () => clock.now })
  configure?.(app)
  let origin = await app.listen({ host: "127.0.0.1", port })
  const request = (path: string, options: RequestInit = {}) => fetch(`${origin}${path}`, { ...options, signal: options.signal ?? AbortSignal.timeout(20_000) })
  const login = async (username = "alice", password = "password") => {
    const response = await request("/api/v1/auth/session", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ username, password }) })
    assert.equal(response.status, 200, `测试登录失败：${response.status}`)
    const user = await response.json() as { id: string }
    return { cookie: response.headers.get("set-cookie")!.split(";", 1)[0]!, csrf: response.headers.get("x-csrf-token")!, id: user.id }
  }
  const write = (path: string, session: Session, body?: string | Buffer, headers: Record<string, string> = {}, method = "POST") => request(path, {
    method, headers: { cookie: session.cookie, "x-csrf-token": session.csrf, origin, ...headers }, ...(body === undefined ? {} : { body: typeof body === "string" ? body : Uint8Array.from(body) }),
  })
  const publish = (archive: Buffer, session: Session, key = randomUUID(), type = archive.subarray(0, 2).toString() === "PK" ? "application/zip" : "application/gzip") => write("/api/v1/publications", session, archive, { "content-type": type, "idempotency-key": key })
  const restart = async () => { await app.close(); app = build(db, { auth, now: () => clock.now }); origin = await app.listen({ host: "127.0.0.1", port: 0 }) }
  const close = async () => { await app.close(); await db.close(); await rm(dir, { recursive: true, force: true }) }
  context?.after(close)
  return { dir, db, auth, clock, request, login, write, publish, restart, close, origin: () => origin }
}
