import assert from "node:assert/strict"
import test from "node:test"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { readdir } from "node:fs/promises"
import { server } from "../../../test-support/server.ts"
import { assertContents, skill, source, tar } from "../../../test-support/fixtures.ts"

test("K11〔服务〕真实SQLite写入被拒绝时回滚版本与归档，解除故障后恢复", async (context) => {
  const app = await server(context)
  const user = await app.login()
  const original = skill()
  const first = await (await app.publish(tar(original), user)).json()
  const connection = new DatabaseSync(join(app.db.directory, "market.sqlite"))
  try {
    connection.exec("CREATE TRIGGER matrix_fail_release BEFORE INSERT ON releases WHEN NEW.revision > 1 BEGIN SELECT RAISE(ABORT,'隔离测试：数据库写入失败'); END")
    const changed = tar(skill("matrix-demo", [source("example/added.txt")]))
    assert.equal((await app.publish(changed, user)).status, 500)
    assert.equal((await app.db.get("matrix-demo"))?.latestRevision, 1)
    assert.equal((await app.db.releases("matrix-demo")).length, 1)
    assert.deepEqual(await readdir(join(app.db.directory, "releases", "matrix-demo")), ["1.tar.gz"])
    assertContents(Buffer.from(await (await app.request(first.release.archiveUrl)).arrayBuffer()), original)
    connection.exec("DROP TRIGGER matrix_fail_release")
    assert.equal((await (await app.publish(changed, user)).json()).release.revision, 2)
  } finally { connection.close() }
})

test("A11〔服务〕持续活跃仍在绝对有效期届满时失效", async (context) => {
  const app = await server(context)
  const user = await app.login()
  for (let hour = 1; hour <= 7; hour++) {
    app.clock.now += 60 * 60_000
    assert.equal((await app.request("/api/v1/auth/me", { headers: { cookie: user.cookie } })).status, 200)
  }
  app.clock.now += 60 * 60_000 + 1
  assert.equal((await app.request("/api/v1/auth/me", { headers: { cookie: user.cookie } })).status, 401)
  assert.equal((await app.publish(tar(skill()), user)).status, 401)
  assert.equal((await app.publish(tar(skill()), await app.login())).status, 200)
})
