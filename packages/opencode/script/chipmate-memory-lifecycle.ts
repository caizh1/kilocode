// 真实源码索引进程的在途退出与排队取消；所有产物均登记并在 finally 清理。
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises"
import path from "node:path"
import os from "node:os"
import { IndexingWorker } from "../src/chipmate/indexing-worker-client"

const output = process.argv[2]
if (!output) throw new Error("需要中文汇总 JSON 路径")
const root = await mkdtemp(path.join(os.tmpdir(), "chipmate-memory-lifecycle-"))
const engines: IndexingWorker.Driver[] = []
const pending: Promise<unknown>[] = []
const activity = [false, false, false]
const waiting = [false, false, false]
const records: object[] = []
let failure: string | undefined
const children = async () => {
  const command = Bun.spawn(["ps", "-axo", "pid=,ppid=,command="], { stdout: "pipe" })
  const text = await new Response(command.stdout).text()
  await command.exited
  return text.split("\n").flatMap((line) => {
    const item = line.trim().match(/^(\d+)\s+(\d+)\s+(.+)$/)
    return item && Number(item[2]) === process.pid && item[3]!.includes("indexing-process.ts") ? [Number(item[1])] : []
  })
}
const until = async (check: () => boolean | Promise<boolean>, timeout = 30000) => {
  const deadline = Date.now() + timeout
  while (Date.now() < deadline) {
    if (await check()) return
    await Bun.sleep(20)
  }
  throw new Error("等待真实索引状态超时")
}
try {
  await writeFile(output, JSON.stringify({ 状态: "运行中", 进程: process.pid, 创建清单: [root] }, null, 2))
  for (let index = 0; index < 3; index++) {
    const project = path.join(root, `project-${index}`)
    const cache = path.join(root, `cache-${index}`)
    await mkdir(project)
    await mkdir(cache)
    if (index < 2) for (let start = 0; start < 10000; start += 100) {
      await Promise.all(Array.from({ length: 100 }, (_, offset) => writeFile(path.join(project, `file-${start + offset}.c`), `int function_${start + offset}(int value) { return value + 1; }\n`)))
    }
    engines.push(IndexingWorker.create(project, cache, {
      status(status) { waiting[index] = status.message.includes("等待可用索引进程") },
      activity(value) { activity[index] = value },
      telemetry() {}, warning() {}, log() {}, failure(error) { records.push({ 索引通知: String(error) }) },
    }))
  }
  for (let index = 0; index < 2; index++) pending.push(engines[index]!.init({ enabled: false, embedderProvider: "openai" }).catch((error) => ({ 已取消: String(error) })))
  await until(() => activity[0]! && activity[1]!)
  const before = await children()
  if (before.length !== 2) throw new Error(`两个活动项目应只有两个进程，实际 ${before.length}`)
  pending.push(engines[2]!.init({ enabled: false, embedderProvider: "openai" }).catch((error) => ({ 已取消: String(error) })))
  await until(() => waiting[2]!)
  const queued = Date.now()
  await engines[2]!.dispose()
  const after = await children()
  if (after.length !== 2 || after.some((pid) => !before.includes(pid))) throw new Error("取消等待项目时产生了额外索引进程")
  records.push({ 场景: "进程槽等待中取消", 毫秒: Date.now() - queued, 取消前进程数: before.length, 取消后进程数: after.length })
  pending.push(engines[0]!.rebuild().catch((error) => ({ 已取消: String(error) })))
  await Bun.sleep(100)
  const stopping = Date.now()
  await engines[0]!.dispose()
  const elapsed = Date.now() - stopping
  if (elapsed > 2000) throw new Error(`取消指令被全量扫描阻塞，超过两秒响应目标：${elapsed}ms`)
  records.push({ 场景: "真实全量扫描与重建在途退出", 毫秒: elapsed, 剩余进程数: (await children()).length })
  await engines[1]!.dispose()
  await Promise.all(pending)
  await until(async () => (await children()).length === 0)
  records.push({ 场景: "全部停止后无孤儿进程", 进程数: 0 })
} catch (error) {
  failure = String(error)
} finally {
  const stopped = await Promise.allSettled(engines.map((engine) => engine.dispose()))
  if (stopped.some((result) => result.status === "rejected")) failure = `${failure ?? ""}；退出失败`
  await Promise.all(pending)
  const remaining = await children()
  const clean = remaining.length === 0
  if (clean) await rm(root, { recursive: true, force: true })
  else failure = `${failure ?? ""}；仍存在本轮进程 ${remaining.join(",")}`
  await writeFile(output, JSON.stringify({ 结果: failure ? "失败" : "通过", 错误: failure, 边界: "真实源码 worker、Tree-sitter 和监听器，无 mock；不包含 VS Code UI", 记录: records, 清理: { 专用目录: root, 已删除: clean, 残留进程: remaining } }, null, 2))
}
if (failure) throw new Error(failure)
