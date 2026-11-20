import assert from "node:assert/strict"
import { readdir, readFile } from "node:fs/promises"
import { join } from "node:path"
import { randomUUID } from "node:crypto"
import test from "node:test"
import { fixture, headers, settle } from "./ai-statistics-fixture.ts"
import { AiUsage } from "../../../../../packages/core/src/chipmate/ai-usage.ts"
import { multipartModel } from "../../../../../packages/core/src/chipmate/ai-metadata.ts"

test(
  "两个 LDAP 账号、三个窗口、210 次真实 HTTP：直连、用量、异步去重和账号隔离",
  { timeout: 60000 },
  async () => {
    const received: { headers: Record<string, unknown>; model: string }[] = []
    const f = await fixture(async (req, res) => {
      const chunks: Buffer[] = []
      for await (const chunk of req) chunks.push(chunk)
      const body = JSON.parse(Buffer.concat(chunks).toString())
      received.push({ headers: req.headers, model: body.model })
      if (body.model === "error") {
        res.writeHead(429, { "content-type": "application/json" })
        res.end('{"error":"不能上报的错误详情"}')
        return
      }
      res.writeHead(200, { "content-type": "text/event-stream", "x-request-id": "upstream-test" })
      const data =
        'data: {"choices":[{"delta":{"content":"不能上报的回答"}}]}\n\ndata: {"usage":{"prompt_tokens":7,"completion_tokens":3}}\n\ndata: [DONE]\n\n'
      for (let index = 0; index < data.length; index += 11) res.write(data.slice(index, index + 11))
      res.end()
    })
    try {
      const windows = [f.window("alice"), f.window("alice"), f.window("bob")]
      for (const w of windows) await w.start()
      assert.equal((await fetch(`${f.server}/api/v1/ai/company/chat/completions`, { method: "POST" })).status, 410)
      const durations: number[] = []
      for (let i = 0; i < 210; i++) {
        const w = windows[i % 3]!,
          client = w.client(),
          begin = performance.now()
        const response = await client(`${f.baseURL}/${i % 7 === 0 ? "embeddings" : "chat/completions"}`, {
          method: "POST",
          headers: {
            ...headers,
            "x-chipmate-feature":
              i % 7 === 0
                ? "indexing/embeddings"
                : ["chat", "agent", "subtask", "autocomplete", "title", "summary"][i % 6]!,
            "x-chipmate-operation": `operation-${Math.floor(i / 3)}`,
            "x-chipmate-attempt": String((i % 3) + 1),
          },
          body: JSON.stringify({
            model: i % 10 === 0 ? "error" : "model",
            messages: [{ content: "不能上报的提示词" }],
            userId: "伪造用户",
          }),
        })
        assert.equal(response.status, i % 10 === 0 ? 429 : 200)
        await response.text()
        durations.push(performance.now() - begin)
      }
      for (const w of windows) for (let i = 0; i < 3; i++) await settle(w.statistics)
      const query = async (name: "alice" | "bob", path = "requests") =>
        (
          await fetch(`${f.server}/api/v1/ai/${path}`, {
            headers: { authorization: `Bearer ${f.accounts[name].accessToken}` },
          })
        ).json()
      const alice = await query("alice"),
        bob = await query("bob")
      assert.equal(alice.total, 140)
      assert.equal(bob.total, 70)
      const summaries = [...(await query("alice", "summary")), ...(await query("bob", "summary"))]
      assert.equal(
        summaries.reduce((n, r) => n + r.requests, 0),
        210,
      )
      assert.equal(
        summaries.reduce((n, r) => n + r.success, 0),
        189,
      )
      assert.equal(
        summaries.reduce((n, r) => n + r.failed, 0),
        21,
      )
      assert.equal(
        summaries.reduce((n, r) => n + (r.inputTokens ?? 0), 0),
        189 * 7,
      )
      assert.equal(
        summaries.reduce((n, r) => n + (r.outputTokens ?? 0), 0),
        189 * 3,
      )
      assert.equal(
        summaries.reduce((n, r) => n + r.unknownUsage, 0),
        21,
      )
      assert.ok(
        alice.items.every(
          (r: { user_id: string; source: string }) => r.user_id === f.accounts.alice.user.id && r.source === "client",
        ),
      )
      assert.ok(bob.items.every((r: { user_id: string }) => r.user_id === f.accounts.bob.user.id))
      assert.equal(received.length, 210)
      assert.ok(
        received.every(
          (r) =>
            r.headers.authorization === headers.authorization &&
            !Object.keys(r.headers).some((k) => k.startsWith("x-chipmate") || k.startsWith("x-deepseek")),
        ),
      )
      const oldRelay = windows[0]!.relay.environment()
      windows[0]!.switch("bob")
      assert.equal(
        (
          await fetch(`${oldRelay.CHIPMATE_AI_RELAY_URL}/forward`, {
            method: "POST",
            headers: { "x-chipmate-relay": oldRelay.CHIPMATE_AI_RELAY_KEY },
          })
        ).status,
        403,
      )
      const captured=JSON.stringify(f.uploads)
      for(const secret of ["不能上报的提示词","不能上报的回答","不能上报的错误详情","personal-test-key",f.accounts.alice.accessToken])assert.ok(!captured.includes(secret))
      assert.ok(f.uploads.length>0)
      const dbfiles = await readdir(join(f.dir, "db"))
      for (const name of dbfiles.filter((name) => name.startsWith("market.sqlite"))) {
        const bytes = await readFile(join(f.dir, "db", name))
        for (const secret of ["不能上报的提示词", "不能上报的回答", "不能上报的错误详情", "personal-test-key"])
          assert.equal(bytes.includes(Buffer.from(secret)), false)
      }
      console.log(
        `固定基准：210 次，完整率 100%，重复 0，错配 0；端到端 P95 ${durations.sort((a, b) => a - b)[199]!.toFixed(1)} ms（包含模型和网络）`,
      )
    } finally {
      await f.close()
    }
  },
)

test("批次身份验证、部分拒绝、内容冲突、数据库失败以及幂等重放", async () => {
  const f = await fixture((_req, res) => res.end())
  try {
    const record = {
      id: randomUUID(),
      feature: "test",
      outcome: "success",
      startedAt: 1,
      finishedAt: 2,
      durationMs: 1,
      inputTokens: 9,
      outputTokens: 3,
    }
    const envelope = {
      schemaVersion: 1,
      installationId: randomUUID(),
      expectedUserId: f.accounts.alice.user.id,
      records: [record, { ...record, id: randomUUID(), prompt: "非法正文" }],
    }
    const send = (body: unknown, token = f.accounts.alice.accessToken) =>
      f.app.inject({
        method: "POST",
        url: "/api/v1/ai/requests/batch",
        headers: { authorization: `Bearer ${token}` },
        payload: body as object,
      })
    assert.equal((await send(envelope, f.accounts.bob.accessToken)).statusCode, 409)
    assert.equal((await send(envelope, "bad-token")).statusCode, 401)
    const first = (await send(envelope)).json()
    assert.deepEqual(first.accepted, [record.id])
    assert.equal(first.rejected.length, 1)
    const again = (await send(envelope)).json()
    assert.deepEqual(again.duplicates, [record.id])
    assert.equal(again.accepted.length, 0)
    const conflict = (await send({ ...envelope, records: [{ ...record, inputTokens: 200 }] })).json()
    assert.equal(conflict.rejected[0].reason, "conflict")
    const summary = (
      await f.app.inject({
        url: "/api/v1/ai/summary",
        headers: { authorization: `Bearer ${f.accounts.alice.accessToken}` },
      })
    ).json()
    assert.equal(summary[0].requests, 1)
    assert.equal(summary[0].inputTokens, 9)
    const own = (
      await f.app.inject({
        url: `/api/v1/ai/requests?userId=${f.accounts.alice.user.id}`,
        headers: { authorization: `Bearer ${f.accounts.bob.accessToken}` },
      })
    ).json()
    assert.equal(own.total, 0)
    const original = f.db.aiAudit.bind(f.db)
    f.db.aiAudit = async (input) => {
      if (input.action === "batch") throw new Error("测试数据库故障")
      return original(input)
    }
    assert.equal((await send({ ...envelope, records: [{ ...record, id: randomUUID() }] })).statusCode, 503)
    f.db.aiAudit = original
  } finally {
    await f.close()
  }
})

test("用量解析有界，按字节分块和 multipart 模型不丢失，错误不误报成功", async () => {
  const usage = new AiUsage(true)
  for (const byte of new TextEncoder().encode(
    'data: {"usage":{"input_tokens":0}}\n\ndata: {"usage":{"output_tokens":9}}\n\ndata: {"type":"message_stop"}\n\n',
  ))
    usage.push(Uint8Array.of(byte))
  usage.end()
  assert.equal(usage.inputTokens, 0)
  assert.equal(usage.outputTokens, 9)
  assert.equal(usage.complete, true)
  const large = new AiUsage(true)
  large.push(new TextEncoder().encode("data: " + "x".repeat(1100000) + "\n\ndata: [DONE]\n\n"))
  large.end()
  assert.equal(large.inputTokens, undefined)
  assert.equal(large.unknownReason, "observer_limit")
  const failed = new AiUsage(false)
  failed.push(new TextEncoder().encode('{"error":{"message":"不能保存的正文"}}'))
  failed.end()
  assert.equal(failed.failed, true)
  const form = new FormData()
  form.append("file", new Blob(["不能保存的音频"]), "test.wav")
  form.append("model", "audio-model")
  const request = new Request("https://example.test", { method: "POST", body: form })
  assert.equal(
    multipartModel(Buffer.from(await request.arrayBuffer()), request.headers.get("content-type")!),
    "audio-model",
  )
})

test("历史网关与客户端记录统一查询，普通用户隔离，管理员汇总全部",async()=>{
  const f=await fixture((_req,res)=>res.end())
  try{
    const unlock=await f.app.inject({method:"POST",url:"/api/v1/admin/auth/session",payload:{key:"break-glass-test-key"}})
    const grant=await f.app.inject({method:"POST",url:"/api/v1/admin/auth/admins",headers:{cookie:String(unlock.headers["set-cookie"]).split(";",1)[0]!,"x-csrf-token":String(unlock.headers["x-csrf-token"]),host:"market.test",origin:"http://market.test"},payload:{username:"admin",subject:"guid-admin"}})
    assert.equal(grant.statusCode,200)
    const {deviceTokens}=await import("./auth-fixture.ts")
    const admin=await deviceTokens(f.app,"admin")
    const old=await f.db.aiAudit<string>({action:"start",principal:{user:{id:f.accounts.bob.user.id},subject:"guid-bob"},metadata:{feature:"history"}})
    await f.db.aiAudit({action:"finish",id:old,result:{outcome:"success",inputTokens:2,outputTokens:3}})
    const w=f.window("alice");await w.start();await w.statistics.record(await w.identity(),{id:randomUUID(),feature:"new",outcome:"success",startedAt:1,finishedAt:2,durationMs:1});await w.statistics.flush(true)
    const query=async(path:string,token=admin.accessToken)=>(await f.app.inject({url:`/api/v1/ai/${path}`,headers:{authorization:`Bearer ${token}`}})).json()
    assert.equal((await query("requests")).total,2)
    assert.equal((await query("requests?source=gateway")).total,1)
    assert.equal((await query("requests?source=client")).total,1)
    assert.equal((await query("summary"))[0].requests,2)
    assert.equal((await query("summary?groupBy=user")).length,2)
    assert.equal((await query("summary?source=client"))[0].unknownUsage,1)
    assert.equal((await query(`requests?userId=${f.accounts.bob.user.id}`,f.accounts.alice.accessToken)).items[0].user_id,f.accounts.alice.user.id)
  }finally{await f.close()}
})
