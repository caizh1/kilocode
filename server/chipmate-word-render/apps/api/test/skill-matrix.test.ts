import assert from "node:assert/strict"
import test from "node:test"
import { readFile, writeFile, mkdir, rm } from "node:fs/promises"
import { join } from "node:path"
import { randomUUID } from "node:crypto"
import { assertContents, canonicalExpected, contentCases, fixtureId, hash, skill, source, tar, zip, type SourceFile } from "../../../test-support/fixtures.ts"
import { server } from "../../../test-support/server.ts"

for (const sample of contentCases().filter((item) => !item.valid)) {
  test(`${sample.ids.join(",")}〔服务〕拒绝非法输入并保留旧版本：${sample.title}`, async (context) => {
    const app = await server(context)
    const user = await app.login()
    const old = await (await app.publish(tar(skill()), user)).json()
    for (const archive of [await zip(sample.files), tar(sample.files)]) {
      const response = await app.publish(archive, user)
      assert.ok([200, 400].includes(response.status))
      const run = await response.json()
      if (response.status === 200) {
        assert.equal(run.report.valid, false)
        assert.ok(["SECURITY_REJECTED", "NEEDS_AUTHOR_FIX"].includes(run.status))
        assert.ok(run.report.issues.some((issue: { severity: string; message: string }) => issue.severity === "error" && issue.message.length > 3))
      }
      assertContents(Buffer.from(await (await app.request(old.release.archiveUrl)).arrayBuffer()), skill())
      assert.equal((await (await app.publish(tar(skill()), user)).json()).release.revision, 1)
    }
  })
}

test("K15〔服务〕缺失或损坏归档不冒充完整下载，恢复后可下载", async (context) => {
  const app = await server(context)
  const user = await app.login()
  const run = await (await app.publish(tar(skill()), user)).json()
  const release = await app.db.release(fixtureId, 1)
  assert.ok(release)
  const original = await readFile(release.archivePath)
  const corrupt = Buffer.from(original)
  corrupt[corrupt.length - 1] = corrupt[corrupt.length - 1]! ^ 1
  await writeFile(release.archivePath, corrupt)
  assert.equal((await app.request(run.release.archiveUrl)).status, 503)
  await rm(release.archivePath)
  assert.equal((await app.request(run.release.archiveUrl)).status, 503)
  await writeFile(release.archivePath, original)
  assertContents(Buffer.from(await (await app.request(run.release.archiveUrl)).arrayBuffer()), skill())
})

for (const sample of contentCases().filter((item) => item.valid)) {
  test(`${sample.ids.join(",")}〔服务〕真实HTTP上传、下载与重传：${sample.title}`, async (context) => {
    const app = await server(context)
    const session = await app.login()
    const expected = canonicalExpected(sample.files)
    let revision: number | undefined
    for (const archive of [await zip(sample.files), tar(sample.files)]) {
      const response = await app.publish(archive, session)
      assert.equal(response.status, 200)
      const run = await response.json()
      assert.equal(run.status, "PUBLISHED", JSON.stringify(run.report))
      assert.equal(run.ownerId, session.id)
      revision ??= run.release.revision
      assert.equal(run.release.revision, revision)
      const download = await app.request(run.release.archiveUrl)
      assert.equal(download.status, 200)
      const bytes = Buffer.from(await download.arrayBuffer())
      assert.equal(Number(download.headers.get("content-length")), bytes.length)
      assert.equal(download.headers.get("x-content-sha256"), hash(bytes))
      assert.equal(run.release.sha256, hash(bytes))
      assert.match(download.headers.get("content-disposition")!, /attachment; filename="matrix-demo-r1.tar.gz"/)
      assertContents(bytes, expected)
      const again = await (await app.publish(bytes, session)).json()
      assert.equal(again.release.revision, revision)
      assert.equal(again.release.sha256, hash(bytes))
    }
    assert.equal((await app.db.releases(fixtureId)).length, 1)
  })
}

for (const [ids, username, password, status] of [
  ["A01", "alice", "password", 200], ["A04", "alice", "wrong", 401], ["A05", "unknown", "password", 401],
  ["A06", "", "", 400], ["A07", " alice ", "password", 200], ["A08", "ALICE", "password", 200], ["A09", "alice", "特殊 密码!中文", 200],
] as const) {
  test(`${ids}〔服务〕登录输入与LDAP协议边界`, async (context) => {
    const app = await server(context)
    const response = await app.request("/api/v1/auth/session", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ username, password }) })
    assert.equal(response.status, status)
    if (status !== 200) assert.equal(response.headers.get("set-cookie"), null)
  })
}

test("A02,A03,A13,A14,A15,L11〔服务〕退出、会话恢复与账号切换隔离", async (context) => {
  const app = await server(context)
  const alice = await app.login()
  assert.equal((await app.request("/api/v1/auth/me", { headers: { cookie: alice.cookie } })).status, 200)
  const another = await app.login()
  assert.equal((await app.write("/api/v1/auth/session", alice, undefined, {}, "DELETE")).status, 200)
  assert.equal((await app.request("/api/v1/auth/me", { headers: { cookie: alice.cookie } })).status, 401)
  assert.equal((await app.request("/api/v1/auth/me", { headers: { cookie: another.cookie } })).status, 200, "退出一个独立浏览器会话不撤销另一个会话")
  const bob = await app.login("bob")
  assert.notEqual(alice.id, bob.id)
  assert.deepEqual(await (await app.request("/api/v1/me/publications", { headers: { cookie: bob.cookie } })).json(), [])
})

for (const [id, delta] of [["A10", 2 * 60 * 60_000 + 1], ["A11", 8 * 60 * 60_000 + 1]] as const) {
  test(`${id}〔服务〕网页会话过期不能写入`, async (context) => {
    const app = await server(context)
    const session = await app.login()
    app.clock.now += delta
    assert.equal((await app.publish(tar(skill()), session)).status, 401)
    assert.equal(await app.db.get(fixtureId), undefined)
  })
}

test("A12〔服务〕认证配置更新撤销网页会话", async (context) => {
  const app = await server(context)
  const session = await app.login()
  const settings = await app.db.authSettings()
  assert.ok(settings)
  await app.db.putAuthSettings({ ...settings, revision: settings.revision + 1, updatedBy: "测试管理员" })
  assert.equal((await app.publish(tar(skill()), session)).status, 401)
})

test("B02,B03,B04,B05,B06,B07,B08,B09,J04,J05〔服务〕更新附件、版本冲突与历史不可变", async (context) => {
  const app = await server(context)
  const user = await app.login()
  const first = skill(fixtureId, [source("example/old.txt")], "1.0.0")
  const r1 = await (await app.publish(tar(first), user)).json()
  const before = Buffer.from(await (await app.request(r1.release.archiveUrl)).arrayBuffer())
  const second = skill(fixtureId, [source("example/new.txt", "新附件")], "1.1.0").map((file) => file.path === "SKILL.md" ? source(file.path, `${file.data.toString()}\n新增操作说明。\n`) : file)
  const r2 = await (await app.publish(await zip(second), user)).json()
  assert.equal(r2.release.revision, 2)
  assertContents(Buffer.from(await (await app.request(r2.release.archiveUrl)).arrayBuffer()), second)
  assertContents(before, first)
  assert.deepEqual(Buffer.from(await (await app.request(r1.release.archiveUrl)).arrayBuffer()), before)
  const repeat = await (await app.publish(tar(second), user)).json()
  assert.equal(repeat.release.revision, 2)
  const conflict = await app.publish(tar([...second, source("extra.txt")]), user)
  assert.equal(conflict.status, 409)
  assert.equal((await app.db.releases(fixtureId)).length, 2)
})

test("B11,B12,B13,B14,B15,J06〔服务〕下架、相同内容恢复与历史版本恢复", async (context) => {
  const app = await server(context)
  const user = await app.login()
  const one = tar(skill())
  const twoFiles = skill(fixtureId, [source("example/second.txt")])
  const two = tar(twoFiles)
  const r1 = await (await app.publish(one, user)).json()
  const r2 = await (await app.publish(two, user)).json()
  for (let round = 0; round < 2; round++) assert.equal((await app.write(`/api/v1/skills/${fixtureId}/unpublish`, user)).status, 200)
  assert.equal((await app.request(`/api/v1/skills/${fixtureId}`)).status, 404)
  assert.equal((await app.request(r1.release.archiveUrl)).status, 200)
  const restored = await (await app.publish(two, user)).json()
  assert.equal(restored.release.revision, 2)
  await app.write(`/api/v1/skills/${fixtureId}/unpublish`, user)
  const old = await (await app.publish(one, user)).json()
  assert.equal(old.release.revision, 1)
  const detail = await (await app.request(`/api/v1/skills/${fixtureId}`)).json()
  assert.equal(detail.latestRevision, 1)
  assert.deepEqual(detail.files.map((file: { path: string }) => file.path).toSorted(), skill().map((file) => file.path).toSorted())
  const third = await (await app.publish(tar(skill(fixtureId, [source("example/third.txt")])), user)).json()
  assert.equal(third.release.revision, 3)
  assert.equal((await app.db.releases(fixtureId)).length, 3)
  assert.equal((await app.request(r2.release.archiveUrl)).status, 200)
})

test("J01,J02,J03,J14,J15,M15〔服务〕公开下载、Range与非法版本和预览路径", async (context) => {
  const app = await server(context)
  const alice = await app.login()
  const run = await (await app.publish(tar(skill()), alice)).json()
  const bob = await app.login("bob")
  for (const cookie of [undefined, alice.cookie, bob.cookie]) {
    const response = await app.request(run.release.archiveUrl, cookie ? { headers: { cookie } } : {})
    assert.equal(response.status, 200)
    assertContents(Buffer.from(await response.arrayBuffer()), skill())
  }
  assert.equal((await app.request(run.release.archiveUrl, { headers: { range: "bytes=0-9" } })).status, 416)
  for (const revision of ["0", "-1", "abc", "9007199254740992", "99999"])
    assert.ok([400, 404].includes((await app.request(`/api/v1/skills/${fixtureId}/releases/${revision}/archive`)).status))
  for (const path of ["%2e%2e%2fsecret.txt", "outside.txt", "%2fetc%2fpasswd"])
    assert.equal((await app.request(`/api/v1/skills/${fixtureId}/files/${path}`)).status, 404)
})

test("M01,M02,M03,M04,M05,M06,L12〔服务〕作者权限、CSRF、来源与账号隔离", async (context) => {
  const app = await server(context)
  const bytes = tar(skill())
  assert.equal((await app.request("/api/v1/publications", { method: "POST", headers: { "content-type": "application/gzip", "idempotency-key": randomUUID() }, body: Uint8Array.from(bytes) })).status, 401)
  const alice = await app.login()
  const run = await (await app.publish(bytes, alice)).json()
  const bob = await app.login("bob")
  assert.equal((await app.publish(bytes, bob)).status, 403)
  assert.equal((await app.write(`/api/v1/skills/${fixtureId}/unpublish`, bob)).status, 403)
  assert.equal((await app.request(`/api/v1/publications/${run.id}`, { headers: { cookie: bob.cookie } })).status, 403)
  assert.equal((await app.write(`/api/v1/skills/${fixtureId}/unpublish`, alice, undefined, { origin: "https://foreign.test" })).status, 403)
  assert.equal((await app.write(`/api/v1/skills/${fixtureId}/unpublish`, alice, undefined, { "x-csrf-token": "stale-csrf" })).status, 403)
  assert.equal((await app.publish(bytes, { ...alice, cookie: bob.cookie })).status, 403)
  assert.equal((await app.db.get(fixtureId))?.authorId, alice.id)
})

test("K03,K07,K08,K09,K13〔服务〕丢失响应后对账、服务重启与失效认证", async (context) => {
  const app = await server(context)
  const user = await app.login()
  const bytes = tar(skill())
  const key = randomUUID()
  const submitted = await app.publish(bytes, user, key)
  await submitted.arrayBuffer()
  await app.restart()
  const run = await (await app.publish(bytes, user, key)).json()
  assert.equal(run.release.revision, 1)
  assert.equal((await app.db.releases(fixtureId)).length, 1)
  assertContents(Buffer.from(await (await app.request(run.release.archiveUrl)).arrayBuffer()), skill())
  app.clock.unavailable = true
  app.clock.now += 16 * 60_000
  assert.equal((await app.publish(bytes, user)).status, 503)
})

test("K10,K11〔服务〕存储目录写入失败后可恢复且旧版本保持完整", async (context) => {
  const app = await server(context)
  const user = await app.login()
  const first = await (await app.publish(tar(skill()), user)).json()
  const path = join(app.db.directory, "publications")
  const blocked = join(app.db.directory, "releases", "new-skill")
  await writeFile(blocked, "存储故障注入")
  const response = await app.publish(tar(skill("new-skill")), user)
  assert.equal(response.status, 500)
  assert.equal(await app.db.get("new-skill"), undefined)
  await rm(blocked)
  await mkdir(path, { recursive: true })
  assert.equal((await app.publish(tar(skill("new-skill")), user)).status, 200)
  assertContents(Buffer.from(await (await app.request(first.release.archiveUrl)).arrayBuffer()), skill())
})

test("L01,L02,L03,L04,L05,L06,L13,L15〔服务〕真实HTTP并发发布与内容幂等", async (context) => {
  const app = await server(context)
  const alice = await app.login()
  const bob = await app.login("bob")
  const bytes = tar(skill())
  const key = randomUUID()
  const same = await Promise.all(Array.from({ length: 20 }, () => app.publish(bytes, alice, key)))
  assert.ok(same.every((response) => response.status === 200))
  assert.equal((await app.db.releases(fixtureId)).length, 1)
  const conflict = await app.publish(tar(skill(fixtureId, [source("changed.txt")])), alice, key)
  assert.equal(conflict.status, 409)
  const updates = await Promise.all(Array.from({ length: 5 }, (_, index) => app.publish(tar(skill(fixtureId, [source(`update-${index}.txt`)])), alice)))
  assert.ok(updates.every((response) => response.status === 200))
  assert.equal((await app.db.releases(fixtureId)).length, 6)
  const contenders = await Promise.all([app.publish(bytes, alice), app.publish(bytes, bob), app.publish(Buffer.from("损坏归档"), alice)])
  assert.deepEqual(contenders.map((response) => response.status), [200, 403, 400])
  const other = await Promise.all([app.publish(tar(skill("other-one")), alice), app.publish(tar(skill("other-two")), bob)])
  assert.ok(other.every((response) => response.status === 200))
})

test("L07,L08,L09,L10〔服务〕发布、下架与版本绑定下载并行", async (context) => {
  const app = await server(context)
  const user = await app.login()
  const original = skill()
  const first = await (await app.publish(tar(original), user)).json()
  const responses = await Promise.all([
    app.request(first.release.archiveUrl),
    app.publish(tar(skill(fixtureId, [source("new.txt")])), user),
    app.write(`/api/v1/skills/${fixtureId}/unpublish`, user),
  ])
  assertContents(Buffer.from(await responses[0]!.arrayBuffer()), original)
  assert.ok(responses.every((response) => response.status === 200))
  assertContents(Buffer.from(await (await app.request(first.release.archiveUrl)).arrayBuffer()), original)
})

test("L14〔服务〕两个接近五十MiB的输入并发，内容与用户隔离", { timeout: 60_000 }, async (context) => {
  const app = await server(context)
  const users = await Promise.all([app.login("near-one"), app.login("near-two")])
  const attachments = Array.from({ length: 5 }, (_, index) => source(`resources/large-${index}.txt`, Buffer.alloc(index === 4 ? 9 * 1024 * 1024 : 10 * 1024 * 1024, 65)))
  const archives = await Promise.all(users.map((_, index) => zip(skill(`near-${index}`, attachments), "", "STORE")))
  assert.ok(archives.every((archive) => archive.length > 49 * 1024 * 1024 && archive.length <= 50 * 1024 * 1024))
  const responses = await Promise.all(archives.map((archive, index) => app.publish(archive, users[index]!)))
  for (const [index, response] of responses.entries()) {
    assert.equal(response.status, 200)
    const run = await response.json()
    assert.equal(run.ownerId, users[index]!.id)
    assert.equal(run.skillId, `near-${index}`)
    const download = await app.request(run.release.archiveUrl)
    assert.equal(hash(Buffer.from(await download.arrayBuffer())), run.release.sha256)
  }
})

test("L15〔服务〕二十个不同用户同时发布，身份和版本无串扰", async (context) => {
  const app = await server(context)
  const users = await Promise.all(Array.from({ length: 20 }, (_, index) => app.login(`load-${index}`)))
  const archives = await Promise.all(users.map((_, index) => zip(skill(`load-${index}`))))
  const responses = await Promise.all(users.map((user, index) => app.publish(archives[index]!, user)))
  for (const [index, response] of responses.entries()) {
    assert.equal(response.status, 200)
    const run = await response.json()
    assert.equal(run.ownerId, users[index]!.id)
    assert.equal(run.release.revision, 1)
    assert.equal(run.skillId, `load-${index}`)
  }
})

test("N01,N02,N03,N04,N05,N06,N07,N08,N09,N12〔服务〕搜索、分页、收藏、长历史与SSE恢复", async (context) => {
  const app = await server(context)
  const user = await app.login()
  for (let index = 0; index < 105; index++) await app.publish(await zip(skill(`history-${index}`, [source("说明.txt")])), user)
  const response = await app.request("/api/v1/me/publications", { headers: { cookie: user.cookie } })
  const history = await response.json()
  assert.equal(history.length, 100)
  assert.ok(history.every((item: { patches: unknown[]; report?: unknown }) => item.patches.length === 0 && !item.report), "列表不应复制修复补丁全文")
  const detail = await (await app.request(`/api/v1/publications/${history[0].id}`, { headers: { cookie: user.cookie } })).json()
  assert.equal(detail.report.valid, true, "详情必须继续保留完整报告")
  assert.ok(Array.isArray(detail.patches))
  const rest = await (await app.request(`/api/v1/me/publications?cursor=${response.headers.get("x-next-cursor")}`, { headers: { cookie: user.cookie } })).json()
  assert.equal(rest.length, 5)
  assert.equal(new Set([...history, ...rest].map((item) => item.id)).size, 105)
  const exact = await (await app.request("/api/v1/skills?q=history-0")).json()
  assert.ok(exact.items.some((item: { id: string }) => item.id === "history-0"))
  const chinese = await (await app.request(`/api/v1/skills?q=${encodeURIComponent("核对")}`)).json()
  assert.ok(chinese.items.length > 0, "中文内部子串应能检索到描述")
  const special = await (await app.request(`/api/v1/skills?q=${encodeURIComponent("#%&+")}`)).json()
  assert.equal(special.items.length, 0, "特殊字符不能退化为无条件全量查询")
  const page = await (await app.request("/api/v1/skills?limit=10&sort=name&category=general")).json()
  assert.equal(page.items.length, 10)
  const next = await (await app.request(`/api/v1/skills?limit=10&sort=name&cursor=${page.nextCursor}`)).json()
  assert.notEqual(page.items[0].id, next.items[0].id)
  assert.equal((await app.write("/api/v1/favorites/history-0", user, undefined, {}, "PUT")).status, 200)
  assert.equal((await app.write("/api/v1/favorites/history-0", user, undefined, {}, "DELETE")).status, 200)
  const controller = new AbortController()
  const stream = await app.request("/api/v1/market/stream", { signal: controller.signal })
  const reader = stream.body!.getReader()
  assert.match(new TextDecoder().decode((await reader.read()).value), /catalog.invalidated/)
  controller.abort()
})

test("S08〔服务〕二十固定种子各五十步状态机与不可变历史", async (context) => {
  const app = await server(context)
  const user = await app.login()
  for (let seed = 1; seed <= 20; seed++) {
    const id = `state-${seed}`
    let random = seed
    let published = false
    const known = new Map<number, SourceFile[]>()
    let lastFiles = skill(id)
    for (let step = 0; step < 50; step++) {
      random = (Math.imul(random, 1664525) + 1013904223) >>> 0
      const action = random % 5
      const label = `种子${seed}，步骤${step}，动作${action}`
      if (action === 0 && known.size) {
        assert.equal((await app.write(`/api/v1/skills/${id}/unpublish`, user)).status, 200, label)
        published = false
      } else if (action <= 2 || !known.size) {
        if (action === 2) lastFiles = skill(id, [source(`resources/revision-${step}.txt`, `种子${seed}步骤${step}`)])
        const response = await app.publish(await zip(lastFiles), user)
        assert.equal(response.status, 200, label)
        const run = await response.json()
        known.set(run.release.revision, lastFiles)
        published = true
      } else if (action === 3) {
        assert.equal((await app.publish(Buffer.from("损坏输入"), user)).status, 400, label)
      } else {
        const revision = [...known.keys()][random % known.size]!
        const response = await app.request(`/api/v1/skills/${id}/releases/${revision}/archive`)
        assertContents(Buffer.from(await response.arrayBuffer()), known.get(revision)!, id)
      }
      assert.equal((await app.request(`/api/v1/skills/${id}`)).status, published ? 200 : 404, label)
    }
    for (const [revision, files] of known) assertContents(Buffer.from(await (await app.request(`/api/v1/skills/${id}/releases/${revision}/archive`)).arrayBuffer()), files, id)
  }
})
