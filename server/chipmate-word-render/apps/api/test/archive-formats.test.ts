import assert from "node:assert/strict"
import test from "node:test"
import { archiveSamples } from "../../../test-support/archive-samples.ts"
import { invalidArchiveSamples } from "../../../test-support/archive-invalid-samples.ts"
import { server } from "../../../test-support/server.ts"

test("真实 HTTP 发布常见归档共用一个版本，危险包不改变已发布版本", async (context) => {
  const app = await server(context)
  const session = await app.login()
  let sha: string | undefined
  for (const sample of archiveSamples()) {
    const response = await app.publish(sample.data, session, undefined, sample.mime)
    assert.equal(response.status, 200, await response.clone().text())
    const run = await response.json()
    assert.equal(run.status, "PUBLISHED", JSON.stringify(run.report))
    assert.equal(run.release.revision, 1)
    sha ??= run.release.sha256
    assert.equal(run.release.sha256, sha)
    const file = await app.db.file("archive-demo", "resources/guide.txt", 1)
    assert.ok(file)
  }
  for (const sample of invalidArchiveSamples) {
    const response = await app.publish(sample.data, session, undefined, "application/octet-stream")
    assert.ok([200, 400].includes(response.status), `${sample.name}: ${response.status}`)
    const result = await response.json()
    if (response.status === 200) assert.equal(result.report.valid, false, sample.name)
    assert.equal((await app.db.releases("archive-demo")).length, 1)
    assert.equal((await app.db.release("archive-demo", 1))?.sha256, sha)
  }
})
