import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { writeFile } from "node:fs/promises"
import { join } from "node:path"
import test from "node:test"
import { fixture, headers, settle } from "./ai-statistics-fixture.ts"
import type { AiRecord } from "../../../../../packages/core/src/chipmate/ai-record.ts"
const record = (): AiRecord => ({
  id: randomUUID(),
  feature: "test",
  outcome: "success",
  startedAt: Date.now(),
  finishedAt: Date.now(),
  durationMs: 1,
  inputTokens: 1,
  outputTokens: 2,
})

test("本地写入开销、丢失确认重发、部分拒绝及旧账号积压", async () => {
  const f = await fixture((_req, res) => res.end())
  const original = globalThis.fetch
  try {
    const w = f.window("alice")
    await w.start()
    const actor = await w.identity()
    const times: number[] = []
    for (let i = 0; i < 30; i++) {
      const now = performance.now()
      await w.statistics.record(actor, record())
      times.push(performance.now() - now)
    }
    console.log(`本地原子写入 P95：${times.sort((a, b) => a - b)[28]!.toFixed(2)} ms，样本 30`)
    let batches = 0
    globalThis.fetch = async (input, init) => {
      if (String(input).endsWith("/requests/batch")) {
        batches++
        const result = await original(input, init)
        if (batches === 1) throw new Error("模拟持久化后丢失确认")
        return result
      }
      return original(input, init)
    }
    await w.statistics.flush(true)
    assert.equal(w.statistics.state.pending, 30)
    await w.statistics.flush(true)
    assert.equal(w.statistics.state.pending, 0)
    assert.equal(batches, 2)
    assert.equal((await f.db.aiAudit<{ total: number }>({ action: "query", query: {} })).total, 30)
    await w.statistics.record(actor, { ...record(), feature: "x".repeat(300) })
    await w.statistics.record(actor, record())
    await w.statistics.flush(true)
    assert.equal(w.statistics.state.lost, 1)
    assert.equal(w.statistics.state.pending, 0)
    await w.statistics.record(actor, record())
    w.switch("bob")
    await w.statistics.flush(true)
    assert.equal(
      (await f.db.aiAudit<{ total: number }>({ action: "query", query: { userId: actor.userId } })).total,
      31,
    )
    w.switch("alice")
    await w.statistics.flush(true)
    assert.equal(
      (await f.db.aiAudit<{ total: number }>({ action: "query", query: { userId: actor.userId } })).total,
      32,
    )
  } finally {
    globalThis.fetch = original
    await f.close()
  }
})

test("统计接口故障不重放模型、不退出账号；写入失败和容量上限不阻断业务", async () => {
  let hits = 0
  const f = await fixture((_req, res) => {
    hits++
    res.setHeader("content-type", "application/json")
    res.end('{"usage":{"prompt_tokens":1,"completion_tokens":2}}')
  })
  const original = globalThis.fetch
  try {
    const w = f.window("alice")
    await w.start()
    for (const status of [401, 403, 404, 410, 429, 500, 503]) {
      globalThis.fetch = async (input, init) =>
        String(input).endsWith("/requests/batch") ? new Response(null, { status }) : original(input, init)
      const response = await w.client()(`${f.baseURL}/chat/completions`, {
        method: "POST",
        headers,
        body: '{"model":"test"}',
      })
      assert.equal(response.status, 200)
      await response.text()
      await settle(w.statistics)
      assert.ok(w.statistics.state.error)
      assert.equal((await w.identity()).userId, f.accounts.alice.user.id)
    }
    assert.equal(hits, 7)
    assert.equal(w.statistics.state.pending, 7)
    globalThis.fetch = original
    await w.statistics.flush(true)
    assert.equal(w.statistics.state.pending, 0)
    const path = join(f.dir, "not-a-directory")
    await writeFile(path, "故障占位")
    const broken = f.window("alice", path)
    await broken.statistics.start().catch(() => undefined)
    await broken.relay.start()
    const answer = await broken.client()(`${f.baseURL}/chat/completions`, {
      method: "POST",
      headers,
      body: '{"model":"test"}',
    })
    assert.equal(answer.status, 200)
    await answer.text()
    assert.ok(broken.statistics.state.error)
    const tiny = f.window("alice", join(f.dir, "tiny"), { bytes: 1, records: 0, memory: 1 })
    await tiny.start()
    const actor = await tiny.identity()
    await tiny.statistics.record(actor, record())
    await tiny.statistics.record(actor, record())
    assert.equal(tiny.statistics.state.lost, 1)
    assert.ok(tiny.statistics.state.error)
  } finally {
    globalThis.fetch = original
    await f.close()
  }
})

test("同进程多窗口恢复：活跃 pending 保留，属主结束后恢复未知且只入库一次", async () => {
  const f = await fixture((_req, res) => res.end())
  try {
    const a = f.window("alice"),
      b = f.window("alice")
    await a.start()
    await b.start()
    const actor = await a.identity(),
      entry = { ...record(), outcome: "pending" as const }
    delete entry.finishedAt
    delete entry.durationMs
    await a.statistics.record(actor, entry)
    await b.statistics.flush(true)
    assert.equal((await f.db.aiAudit<{ total: number }>({ action: "query", query: {} })).total, 0)
    await a.statistics.dispose()
    await new Promise((resolve) => setTimeout(resolve, 10))
    await b.statistics.flush(true)
    await b.statistics.flush(true)
    const saved = await f.db.aiAudit<{ items: { outcome: string; unknown_reason: string }[]; total: number }>({
      action: "query",
      query: {},
    })
    assert.equal(saved.total, 1)
    assert.equal(saved.items[0]!.outcome, "unknown")
    assert.equal(saved.items[0]!.unknown_reason, "process_exit")
  } finally {
    await f.close()
  }
})

test("取消、断流、个人 Key 401 不触发适配器重试", async () => {
  let hits = 0,
    closed = 0
  const f = await fixture(async (req, res) => {
    hits++
    const chunks: Buffer[] = []
    for await (const part of req) chunks.push(part)
    const body = JSON.parse(Buffer.concat(chunks).toString())
    if (body.model === "unauthorized") {
      res.writeHead(401, { "content-type": "application/json" })
      res.end('{"error":"错误个人 Key"}')
      return
    }
    res.writeHead(200, { "content-type": "text/event-stream" })
    res.write('data: {"choices":[]}\n\n')
    res.on("close", () => closed++)
    if (body.model === "broken") setTimeout(() => res.destroy(), 20)
  })
  try {
    const w = f.window("alice")
    await w.start()
    const client = w.client()
    const denied = await client(`${f.baseURL}/chat/completions`, {
      method: "POST",
      headers,
      body: '{"model":"unauthorized"}',
    })
    assert.equal(denied.status, 401)
    await denied.text()
    const broken = await client(`${f.baseURL}/chat/completions`, {
      method: "POST",
      headers,
      body: '{"model":"broken"}',
    })
    await assert.rejects(() => broken.text())
    const controller = new AbortController(),
      waiting = await client(`${f.baseURL}/chat/completions`, {
        method: "POST",
        headers,
        body: '{"model":"waiting"}',
        signal: controller.signal,
      })
    await waiting.body!.getReader().read()
    controller.abort()
    await new Promise((resolve) => setTimeout(resolve, 30))
    await settle(w.statistics)
    const result = await f.db.aiAudit<{ items: { model: string; outcome: string }[] }>({ action: "query", query: {} })
    assert.equal(hits, 3)
    assert.equal(closed, 2)
    assert.equal(result.items.find((r) => r.model === "unauthorized")?.outcome, "failed")
    assert.equal(result.items.find((r) => r.model === "broken")?.outcome, "unknown")
    assert.equal(result.items.find((r) => r.model === "waiting")?.outcome, "cancelled")
  } finally {
    await f.close()
  }
})

test("开始记录超过 100 ms 后继续 AI；账号切换后的迟到结果仍归原账号",async()=>{
  let finish:()=>void=()=>{},started:()=>void=()=>{}
  const began=new Promise<void>(resolve=>{started=resolve})
  const f=await fixture((req,res)=>{
    req.resume();res.writeHead(200,{"content-type":"text/event-stream"});res.write('data: {"choices":[]}\n\n');started()
    finish=()=>res.end('data: [DONE]\n\n')
  })
  try{
    const w=f.window("alice");await w.start()
    const original=w.statistics.record.bind(w.statistics)
    w.statistics.record=async(actor,value)=>{if(value.outcome==="pending")await new Promise(resolve=>setTimeout(resolve,400));await original(actor,value)}
    const before=performance.now()
    const response=await w.client()(`${f.baseURL}/chat/completions`,{method:"POST",headers,body:'{"model":"slow-start"}'})
    await began;assert.ok(performance.now()-before<300,"统计写入不能阻塞模型启动")
    const consumption=response.text().catch(()=>undefined)
    w.switch("bob");finish();await consumption
    await new Promise(resolve=>setTimeout(resolve,450));await settle(w.statistics)
    assert.equal((await f.db.aiAudit<{total:number}>({action:"query",query:{userId:f.accounts.bob.user.id}})).total,0)
    w.switch("alice");await settle(w.statistics)
    const result=await f.db.aiAudit<{items:{user_id:string;outcome:string}[]}>({action:"query",query:{}})
    assert.equal(result.items.length,1);assert.equal(result.items[0]!.user_id,f.accounts.alice.user.id);assert.equal(result.items[0]!.outcome,"cancelled")
  }finally{await f.close()}
})

test("真实子进程被杀后恢复 pending，另一活跃窗口不受影响",async()=>{
  const f=await fixture((_req,res)=>res.end())
  const {spawn}=await import("node:child_process")
  const {resolve}=await import("node:path")
  const path=resolve("../../packages/chipmate-vscode/src/services/ai-statistics.ts")
  const actor={server:f.server,userId:f.accounts.alice.user.id}
  const value={...record(),outcome:"pending"};delete value.finishedAt;delete value.durationMs
  const source=`import {AiStatistics} from ${JSON.stringify(path)};const s=new AiStatistics(${JSON.stringify(join(f.dir,"queue"))},async()=>{throw new Error("不上传")});await s.start();await s.record(${JSON.stringify(actor)},${JSON.stringify(value)});console.log("准备完成");setInterval(()=>{},1000)`
  const child=spawn(process.execPath,["--import","tsx","--input-type=module","-e",source],{stdio:["ignore","pipe","pipe"]})
  try{
    await new Promise<void>((resolve,reject)=>{const timeout=setTimeout(()=>reject(new Error("子进程启动超时")),10000);child.stdout.once("data",()=>{clearTimeout(timeout);resolve()});child.once("exit",code=>{clearTimeout(timeout);reject(new Error(`子进程提前退出 ${code}`))})})
    const w=f.window("alice");await w.start();await w.statistics.flush(true)
    assert.equal((await f.db.aiAudit<{total:number}>({action:"query",query:{}})).total,0)
    const exit=new Promise(resolve=>child.once("exit",resolve));child.kill("SIGKILL");await exit
    await w.statistics.flush(true);await w.statistics.flush(true)
    const rows=await f.db.aiAudit<{items:{outcome:string}[]}>({action:"query",query:{}});assert.equal(rows.items.length,1);assert.equal(rows.items[0]!.outcome,"unknown")
  }finally{if(child.exitCode===null)child.kill("SIGKILL");await f.close()}
})
