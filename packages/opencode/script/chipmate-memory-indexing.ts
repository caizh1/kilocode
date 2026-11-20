// 真实索引进程与文件监听器压力测试；本地固定语料，不使用生产聊天或索引。
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises"
import os from "node:os"
import { createHash } from "node:crypto"
import path from "node:path"
import { IndexingWorker } from "../src/chipmate/indexing-worker-client"
import type { IndexingStatus } from "@chipmate/chipmate-indexing/status"

const count = Number(process.argv[2] ?? 10000)
const rounds = Number(process.argv[3] ?? 20)
const output = process.argv[4]
if (!output || ![10000, 50000, 100000].includes(count) || !Number.isInteger(rounds) || rounds < 0) throw new Error("参数：文件数、重复轮数、中文汇总 JSON 路径")
const root = await mkdtemp(path.join(os.tmpdir(), "chipmate-memory-indexing-"))
const project = path.join(root, "project")
const cache = path.join(root, "cache")
await mkdir(project)
await mkdir(cache)
const structure = (index: number) => `struct function_${index}_context { int input_value; int output_value; int retry_count; int error_code; }`
const content = (index: number, changed = false) => `/* 固定压力语料：${index}${changed ? "，修改" : ""} */\n${rag ? structure(index) + ";\n" : ""}int function_${index}(int input) {\n  int value = input + ${index % 97};\n  if (value > 100) return value - 100;\n  return value;\n}\n`
const rag = process.env.CHIPMATE_MEMORY_RAG === "1"
let embedded = 0
const embedding = rag ? Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
  const input = await request.json() as { input: string | string[] }
  const values = Array.isArray(input.input) ? input.input : [input.input]
  embedded += values.length
  return Response.json({ object: "list", data: values.map((text, index) => {
    // 固定质量门禁协议回放仅用于接通持久化压力链，不作为模型语义能力证据。
    const probes = [/retry_connection|failed network connection/, /enter_recovery|控制器进入错误恢复/, /translate_page|physical page address translation/, /queue_push|互斥锁保护队列/, /verify_packet|CRC checksum/, /copy_frame|限制长度以避免缓冲区越界/]
    const probe = probes.findIndex((pattern) => pattern.test(text))
    let seed = createHash("sha256").update(probe < 0 ? text : `固定质量门禁回放-${probe}`).digest().readUInt32LE(0) || 1
    let noise = createHash("sha256").update(text).digest().readUInt32LE(0) || 1
    return { object: "embedding", index, embedding: Array.from({ length: 1024 }, () => {
      seed ^= seed << 13; seed ^= seed >>> 17; seed ^= seed << 5
      noise ^= noise << 13; noise ^= noise >>> 17; noise ^= noise << 5
      const value = (seed >>> 0) / 0x100000000 * 2 - 1
      return probe >= 0 && !text.includes("{") ? value * 0.8 + ((noise >>> 0) / 0x100000000 * 2 - 1) * 0.2 : value
    }) }
  }), usage: { prompt_tokens: values.length, total_tokens: values.length } })
} }) : undefined
let engine: IndexingWorker.Driver | undefined
let status: IndexingStatus | undefined
let busy = false
let activeAt = Date.now()
let problem: Error | undefined
let reportedRss = 0
let heap = 0
let external = 0
let buffers = 0
let heapTotal = 0
let phase = "生成语料"
const cancel = () => {
  problem = new Error("本轮测试已取消，执行进程与数据清理")
  void engine?.dispose().catch((error) => { problem = new Error(`取消后进程退出失败：${error.message}`) })
}
process.on("SIGINT", cancel)
process.on("SIGTERM", cancel)
let sampling = false
let timer: ReturnType<typeof setInterval> | undefined
const measurements: Record<string, { rss: number[]; heaps: number[]; processes: number; started: number; ended?: number }> = {}
const curve: Array<{ 时间: number; 阶段: string; RSS: number; 堆: number; 运行时RSS: number; 外部内存: number; 缓冲区: number; 堆容量: number; 进程数: number }> = []
const started = Date.now()
let lastCurve = 0
let lastSample = Date.now()
let lastProgress = 0
const sample = async () => {
  if (sampling) return
  sampling = true
  try {
    const now = Date.now()
    if (now - lastSample > 30_000) throw new Error(`测试采样中断 ${now - lastSample}ms，需排查系统休眠后重跑，不能判定性能通过`)
    lastSample = now
    const command = Bun.spawn(["ps", "-axo", "pid=,ppid=,rss=,comm="], { stdout: "pipe", stderr: "ignore" })
    const rows = (await new Response(command.stdout).text()).split("\n").flatMap((line) => {
      const match = line.trim().match(/^(\d+)\s+(\d+)\s+(\d+)\s+(.+)$/)
      return match ? [{ pid: Number(match[1]), parent: Number(match[2]), rss: Number(match[3]) * 1024, name: match[4]! }] : []
    })
    await command.exited
    const ids = new Set([process.pid])
    for (let pass = 0; pass < 8; pass++) for (const row of rows) if (ids.has(row.parent) && row.pid !== command.pid) ids.add(row.pid)
    const children = rows.filter((row) => ids.has(row.pid) && row.pid !== process.pid)
    const rss = children.reduce((sum, row) => sum + row.rss, 0)
    const group = measurements[phase] ??= { rss: [], heaps: [], processes: 0, started: Date.now() }
    group.rss.push(rss)
    group.heaps.push(heap)
    group.processes = Math.max(group.processes, children.length)
    group.ended = Date.now()
    if (Date.now() - lastCurve >= 10000) { curve.push({ 时间: Date.now() - started, 阶段: phase, RSS: rss, 堆: heap, 运行时RSS: reportedRss, 外部内存: external, 缓冲区: buffers, 堆容量: heapTotal, 进程数: children.length }); lastCurve = Date.now() }
    if (Date.now() - lastProgress >= 30000) {
      console.log(JSON.stringify({ 阶段: phase, 状态: status?.state, 索引状态: status?.pipelines?.rag.state, 进程RSS: rss, 运行时RSS: reportedRss, JS堆: heap, 在途工作: busy }))
      lastProgress = Date.now()
    }
    if (rss > 3 * 1024 ** 3 && !problem) {
      problem = new Error("索引子树超过 3 GiB 停止线，停止本组并保留最小证据")
      void engine?.dispose().catch((error) => { problem = new Error(`${problem?.message}；退出失败：${error.message}`) })
    }
  } finally { sampling = false }
}
const wait = async () => {
  const deadline = Date.now() + 45 * 60 * 1000
  while (Date.now() < deadline) {
    if (problem) throw problem
    if (rag && status?.pipelines?.rag.state === "Error") throw new Error(status.pipelines.rag.message)
    if (status?.state === "Error" || status?.pipelines?.codeGraph.state === "Error") throw new Error(status.message)
    if (status?.pipelines?.codeGraph.state === "Complete" && status.state !== "In Progress") return
    await Bun.sleep(100)
  }
  throw new Error("索引超过本组 45 分钟停止线")
}
let failure: string | undefined
let bytes = 0
let completed = 0
let changes = 0
let files = 0
const verify = async (expected: number) => {
  const deadline = Date.now() + 45 * 60 * 1000
  while (Date.now() < deadline) {
    if (problem) throw problem
    const graph = await engine!.codeGraphStatus()
    files = graph.storage?.validFileCount ?? 0
    if (files === expected && status?.state !== "In Progress") return
    if (rag && status?.pipelines?.rag.state === "Error") throw new Error(status.pipelines.rag.message)
    if (status?.state === "Error" || status?.pipelines?.codeGraph.state === "Error") throw new Error(status.message)
    await Bun.sleep(250)
  }
  throw new Error(`等待索引收敛超时：有效文件预期 ${expected}，实际 ${files}`)
}
try {
  await writeFile(output, JSON.stringify({ 状态: "运行中", 创建清单: [root], 进程: process.pid, 文件数: count }, null, 2))
  for (let start = 0; start < count; start += 128) {
    if (problem) throw problem
    await Promise.all(Array.from({ length: Math.min(128, count - start) }, (_, offset) => {
      const index = start + offset
      return writeFile(path.join(project, `file-${index}.c`), content(index))
    }))
  }
  timer = setInterval(() => { void sample().catch((error) => { problem = error }) }, 250)
  phase = "首次扫描"
  engine = IndexingWorker.create(project, cache, {
    status(value) { status = value; if (value.state === "In Progress") activeAt = Date.now() },
    activity(value) { busy = value; activeAt = Date.now() }, resource(value) { reportedRss = value.rss; heap = value.heapUsed; external = value.external; buffers = value.arrayBuffers; heapTotal = value.heapTotal },
    telemetry() {}, warning() {}, log() {}, failure(error) { problem = error instanceof Error ? error : new Error(String(error)) },
  })
  await engine.init(rag ? { enabled: true, embedderProvider: "openai-compatible", vectorStoreProvider: "lancedb", modelId: "qa-embedding", dimensionMode: "auto", openAiCompatibleBaseUrl: embedding!.url.origin + "/v1", openAiCompatibleApiKey: "qa-only", lancedbVectorStoreDirectory: path.join(cache, "vectors"), embeddingBatchSize: 16 } : { enabled: false, embedderProvider: "openai" })
  await wait()
  await verify(count)
  for (let round = 1; round <= rounds; round++) {
    if (problem) throw problem
    phase = `重复扫描-${round}`
    console.log(`开始 ${count} 文件第 ${round} 轮扫描`)
    await engine.rebuild()
    await wait()
    await verify(count)
    completed++
    await sample()
  }
  if (process.env.CHIPMATE_MEMORY_DIAGNOSTIC_IDLE_ONLY !== "1") {
  phase = "文件增删改一万次"
  for (let start = 0; start < 10000; start += 100) {
    await Promise.all(Array.from({ length: 100 }, (_, offset) => {
      const index = start + offset
      if (index % 3 === 0) return rm(path.join(project, `file-${index}.c`))
      return writeFile(path.join(project, index % 3 === 1 ? `file-${index}.c` : `added-${index}.c`), content(index, true))
    }))
    changes += 100
    if (problem) throw problem
  }
  await engine.rebuild()
  await wait()
  await verify(count - 1)
  }
  if (rag) {
    const matches = await engine.search(structure(10))
    if (!matches.length) throw new Error("真实 LanceDB 检索未返回已索引语料")
  }
  phase = "等待监听队列收敛"
  const deadline = Date.now() + 15 * 60 * 1000
  while (busy || status?.state === "In Progress" || Date.now() - activeAt < 35000) {
    if (problem) throw problem
    if (Date.now() > deadline) throw new Error("监听队列在卸载压力后十五分钟仍未收敛")
    await Bun.sleep(250)
  }
  phase = "自然空闲五分钟"
  for (let second = 0; second < 300; second++) {
    await Bun.sleep(1000)
    if (problem) throw problem
  }
} catch (error) {
  failure = error instanceof Error ? error.message : String(error)
} finally {
  if (timer) clearInterval(timer)
  try { await engine?.dispose() } catch (error) { failure = `${failure ?? ""}；进程退出失败：${String(error)}` }
  embedding?.stop(true)
  while (sampling) await Bun.sleep(10)
  const usage = Bun.spawn(["du", "-sk", root], { stdout: "pipe", stderr: "ignore" })
  bytes = Number((await new Response(usage.stdout).text()).split(/\s+/)[0]) * 1024
  await usage.exited
  if (!failure?.includes("进程退出失败")) await rm(root, { recursive: true, force: true })
  const groups = Object.fromEntries(Object.entries(measurements).map(([name, data]) => {
    const sorted = [...data.rss].sort((a, b) => a - b)
    return [name, { 样本数: sorted.length, 峰值: sorted.at(-1) ?? 0, P95: sorted[Math.floor((sorted.length - 1) * .95)] ?? 0, 堆峰值: Math.max(0, ...data.heaps), 最大子进程数: data.processes, 耗时毫秒: (data.ended ?? data.started) - data.started }]
  }))
  await writeFile(output, JSON.stringify({ 结果: failure ? "失败" : "通过", 运行时: Bun.version, 失败原因: failure, 边界: rag ? "真实索引进程、Tree-sitter、LanceDB、监听器；1024 维本地向量协议回放，不是语义检索准确率或 VS Code 验收" : "真实索引进程、文件监听器及 Code Graph；未覆盖 RAG、LanceDB 或 Tree-sitter 分块，不是 VS Code 整体验收", 向量请求文本数: embedded, 文件数: count, 最终有效文件数: files, 已完成重复扫描轮数: completed, 变更次数: changes, 强制GC: false, 自定义停止线: { hard: process.env.CHIPMATE_INDEXING_HARD_RSS_BYTES, critical: process.env.CHIPMATE_INDEXING_CRITICAL_RSS_BYTES }, 分组: groups, 曲线: curve, 清理: { 专用目录: root, 已删除: !failure?.includes("进程退出失败"), 释放字节: bytes } }, null, 2))
}
if (failure) throw new Error(failure)
