import { test } from "node:test"
import assert from "node:assert/strict"
import { DatabaseSync } from "node:sqlite"
import { AiAudit } from "../src/ai-audit.ts"

test("按已验证身份隔离请求，忽略附加正文及伪造身份", () => {
  const db = new DatabaseSync(":memory:")
  try {
    const audit = new AiAudit(db)
    audit.initialize()
    const metadata = { feature: "聊天", userId: "bob", prompt: "不得持久化" }
    const id = audit.start({ user: { id: "alice" }, subject: "目录身份" }, metadata)
    assert.equal(audit.list("bob").length, 0)
    assert.equal(audit.list("alice").length, 1)
    assert.equal(JSON.stringify(audit.list("alice")).includes("不得持久化"), false)
    assert.equal(audit.finish(id, { outcome: "success", inputTokens: 0 }), true)
    assert.equal(audit.finish(id, { outcome: "failed" }), false)
    const row = audit.list("alice")[0]!
    assert.equal(row.outcome, "success")
    assert.equal(row.input_tokens, 0)
    assert.equal(row.output_tokens, null)
  } finally {
    db.close()
  }
})

test("重启恢复为未知，只清理超过保留期限的已结束请求", () => {
  const db = new DatabaseSync(":memory:")
  let now = 0
  try {
    const audit = new AiAudit(db, () => now)
    audit.initialize()
    audit.start({ user: { id: "alice" }, subject: "目录身份" }, { feature: "索引" })
    assert.equal(audit.recover(), 1)
    assert.equal(audit.list("alice")[0]!.outcome, "unknown")
    now = 91 * 86_400_000
    audit.start({ user: { id: "alice" }, subject: "目录身份" }, { feature: "聊天" })
    assert.equal(audit.prune(), 1)
    assert.equal(audit.list("alice")[0]!.outcome, "pending")
    assert.throws(() => audit.prune(0))
    assert.throws(() => audit.list("alice", 1000))
    db.close()
    assert.throws(() => audit.start({ user: { id: "alice" }, subject: "目录身份" }, { feature: "聊天" }))
  } finally {
    if (db.isOpen) db.close()
  }
})

test("拒绝记录保留真实身份或空身份，不能伪造目录用户，分页与保留期一致", () => {
  const db = new DatabaseSync(":memory:")
  let now = 1
  try {
    const audit = new AiAudit(db, () => now)
    audit.initialize()
    audit.reject(401)
    audit.reject(400, { user: { id: "alice", displayName: "测试用户" }, subject: "目录身份" })
    const all = audit.query({})
    assert.equal(all.total, 2)
    assert.equal(all.items.filter((row) => row.user_id === null).length, 1)
    assert.equal(audit.query({ userId: "alice" }).total, 1)
    assert.equal(audit.query({ userId: "bob" }).total, 0)
    assert.equal(audit.query({ limit: 1, offset: 1 }).items.length, 1)
    audit.initialize()
    assert.equal(audit.query({}).total, 2)
    now += 91 * 86_400_000
    audit.prune()
    assert.equal(audit.query({}).total, 0)
  } finally {
    db.close()
  }
})
