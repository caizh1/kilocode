import assert from "node:assert/strict"
import { fork, type ChildProcess } from "node:child_process"
import { once } from "node:events"
import { existsSync, readdirSync } from "node:fs"
import { mkdir, mkdtemp, rm } from "node:fs/promises"
import { join, resolve } from "node:path"
import { DatabaseSync } from "node:sqlite"
import test from "node:test"
import { assertContents, skill, source, tar } from "../../../test-support/fixtures.ts"

async function start(root: string) {
  const process = fork(resolve("scripts/market-crash-server.ts"), [root], { execArgv: ["--import", "tsx"], stdio: ["ignore", "ignore", "inherit", "ipc"] })
  const message = await Promise.race([once(process, "message"), once(process, "exit").then(() => { throw new Error("故障测试服务提前退出") })])
  const ready = message[0] as { 就绪: boolean; 地址: string }
  assert.equal(ready.就绪, true)
  return { process, origin: ready.地址 }
}

async function stop(child: ChildProcess) {
  if (child.exitCode !== null || child.signalCode !== null) return
  const exit = once(child, "exit")
  child.kill("SIGKILL")
  await exit
}

test("K12,K13〔服务〕真实进程在提交前被强杀后重启，不出现半发布", { timeout: 30_000 }, async () => {
  const base = resolve(".runtime/skill-market/crash")
  await mkdir(base, { recursive: true })
  const root = await mkdtemp(join(base, "case-"))
  const children: ChildProcess[] = []
  let lock: DatabaseSync | undefined
  try {
    let app = await start(root)
    children.push(app.process)
    const login = async () => {
      const response = await fetch(`${app.origin}/api/v1/auth/session`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ username: "alice", password: "password" }) })
      assert.equal(response.status, 200)
      return { cookie: response.headers.get("set-cookie")!.split(";", 1)[0]!, "x-csrf-token": response.headers.get("x-csrf-token")! }
    }
    const publish = (headers: Record<string, string>, archive: Buffer, key: string) => fetch(`${app.origin}/api/v1/publications`, { method: "POST", headers: { ...headers, origin: app.origin, "content-type": "application/gzip", "idempotency-key": key }, body: Uint8Array.from(archive), signal: AbortSignal.timeout(20_000) })
    const headers = await login()
    const original = skill()
    assert.equal((await publish(headers, tar(original), "before-crash-0001")).status, 200)
    const device = await (await fetch(`${app.origin}/api/v1/auth/device/code`, { method: "POST" })).json()
    const approval = await fetch(`${app.origin}/api/v1/auth/device/approve`, { method: "POST", headers: { ...headers, origin: app.origin, "content-type": "application/json" }, body: JSON.stringify({ userCode: device.userCode }) })
    assert.equal(approval.status, 200)
    const token = await (await fetch(`${app.origin}/api/v1/auth/device/token`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ deviceCode: device.deviceCode }) })).json()
    assert.equal(typeof token.accessToken, "string")
    const prior = new Set(readdirSync(join(root, "publications")))
    // 独立连接锁住写事务，使真实发布器稳定停在写入快照后、提交前。
    lock = new DatabaseSync(join(root, "market.sqlite"))
    lock.exec("BEGIN IMMEDIATE")
    const changed = skill("matrix-demo", [source("example/changed.txt")])
    const pending = publish({ authorization: `Bearer ${token.accessToken}` }, tar(changed), "crash-request-0002").then(async (response) => { await response.arrayBuffer(); return response.status }).catch(() => undefined)
    await new Promise<void>((resolve, reject) => {
      const started = Date.now()
      const interval = setInterval(() => {
        if (readdirSync(join(root, "publications")).some((name) => !prior.has(name) && existsSync(join(root, "publications", name, "snapshot.tar.gz")))) { clearInterval(interval); resolve() }
        else if (Date.now() - started > 3000) { clearInterval(interval); reject(new Error("未观测到提交前快照屏障")) }
      }, 10)
    })
    await stop(app.process)
    await pending
    lock.exec("ROLLBACK"); lock.close(); lock = undefined
    app = await start(root)
    children.push(app.process)
    const detail = await (await fetch(`${app.origin}/api/v1/skills/matrix-demo`)).json()
    assert.equal(detail.latestRevision, 1)
    assert.equal(detail.releases.length, 1)
    assertContents(Buffer.from(await (await fetch(`${app.origin}/api/v1/skills/matrix-demo/releases/1/archive`)).arrayBuffer()), original)
    const recovered = await (await publish(await login(), tar(changed), "after-crash-0003")).json()
    assert.equal(recovered.release.revision, 2)
  } finally {
    if (lock) { lock.exec("ROLLBACK"); lock.close() }
    await Promise.all(children.map(stop))
    await rm(root, { recursive: true, force: true })
  }
})
