import { expect, test } from "bun:test"
import { pooledIndexingWorker } from "../../src/chipmate/indexing-pooled-worker"
import { IndexingPool } from "../../src/chipmate/indexing-pool"
import type { IndexingWorker } from "../../src/chipmate/indexing-worker-client"

test("退出先取消实际工作，再等待在途调用，不会与全量扫描互相等待", async () => {
  for (const method of ["init", "rebuild", "search"] as const) {
    const pool = new IndexingPool(1)
    const gate = Promise.withResolvers<never>()
    const started = Promise.withResolvers<void>()
    const closed = Promise.withResolvers<boolean>()
    const status = { state: "Complete" as const, message: "已就绪", processedFiles: 1, totalFiles: 1, percent: 100 }
    const block = () => { started.resolve(); return gate.promise }
    const unused = async (): Promise<never> => { throw new Error("本测试未调用该接口") }
    const engine = pooledIndexingWorker(() => ({
      init: method === "init" ? block : async () => status,
      updateConfig: unused, rebuild: block, search: block, documentSearch: unused,
      rebuildDocuments: unused, documentDiagnostics: unused, queryEvidence: unused, codeGraphStatus: unused,
      dispose: async () => { closed.resolve(true); gate.reject(new Error("实际进程已停止")) },
    }), { status() {}, telemetry() {}, warning() {}, log() {}, failure(error) { throw error } }, pool)
    if (method !== "init") await engine.init({ enabled: false, embedderProvider: "openai" })
    const pending = (method === "init" ? engine.init({ enabled: false, embedderProvider: "openai" }) : method === "rebuild" ? engine.rebuild() : engine.search("在途检索")).catch(() => undefined)
    await started.promise
    const stopping = engine.dispose()
    const interrupted = await Promise.race([closed.promise, Bun.sleep(200).then(() => false)])
    // 反例也清理测试，不能让故意阻塞的调用残留到其他测试。
    gate.reject(new Error("测试清理"))
    await Promise.all([pending, stopping])
    expect(interrupted).toBe(true)
  }
})

 test("五项目只驻留两个进程，后台扫描不被回收，被回收项目查询时重新校验", async () => {
  const pool = new IndexingPool(2)
  let live = 0
  let peak = 0
  const scans = new Map<number, IndexingWorker.Hooks>()
  const opened = new Map<number, number>()
  const status = { state: "Complete" as const, message: "已就绪", processedFiles: 1, totalFiles: 1, percent: 100 }
  const engines = Array.from({ length: 5 }, (_, index) => pooledIndexingWorker((hooks) => {
    live++
    peak = Math.max(peak, live)
    opened.set(index, (opened.get(index) ?? 0) + 1)
    const unsupported = async (): Promise<never> => { throw new Error("本测试未调用该接口") }
    return {
      init: async () => { if (index === 0) { hooks.activity?.(true); scans.set(index, hooks) }; return status },
      updateConfig: async () => status,
      search: async () => [],
      rebuild: unsupported, documentSearch: unsupported, rebuildDocuments: unsupported, documentDiagnostics: unsupported,
      queryEvidence: unsupported, codeGraphStatus: unsupported,
      dispose: async () => { expect(scans.has(index)).toBe(false); live-- },
    }
  }, { status() {}, telemetry() {}, warning() {}, log() {}, failure(error) { throw error } }, pool))
  try {
    for (const engine of engines) await engine.init({ enabled: false, embedderProvider: "openai" })
    expect(opened.get(0)).toBe(1)
    expect(peak).toBe(2)
    expect(live).toBe(2)
    await engines[1]!.search("恢复磁盘索引")
    expect(opened.get(1)).toBe(2)
    expect(peak).toBe(2)
  } finally {
    const hooks = scans.get(0)
    scans.delete(0)
    hooks?.activity?.(false)
    await Promise.all(engines.map((engine) => engine.dispose()))
  }
  expect(live).toBe(0)
})

test("等待进程槽的查询可取消，取消后不会启动迟到进程", async () => {
  const pool = new IndexingPool(1)
  const status = { state: "Complete" as const, message: "已就绪", processedFiles: 1, totalFiles: 1, percent: 100 }
  let opened = 0
  const create = () => pooledIndexingWorker((hooks) => {
    opened++
    const unsupported = async (): Promise<never> => { throw new Error("本测试未调用该接口") }
    return {
      init: async () => status, updateConfig: async () => status, search: async () => [],
      rebuild: unsupported, documentSearch: unsupported, rebuildDocuments: unsupported,
      documentDiagnostics: unsupported, queryEvidence: unsupported, codeGraphStatus: unsupported,
      dispose: async () => {},
    }
  }, { status() {}, telemetry() {}, warning() {}, log() {}, failure(error) { throw error } }, pool)
  const first = create()
  const second = create()
  const blocker = {}
  const controller = new AbortController()
  try {
    await first.init({ enabled: false, embedderProvider: "openai" })
    await second.init({ enabled: false, embedderProvider: "openai" })
    // 回收第二项目的空闲实例，用一个不可回收的实际池槽制造等待。
    await pool.acquire(blocker, { busy: () => true, open: async () => {}, close: async () => {} }, controller.signal)
    const cancellation = new AbortController()
    const request = first.search("等待中的查询", undefined, cancellation.signal)
    await Bun.sleep(10)
    cancellation.abort(new Error("用户取消"))
    await expect(request).rejects.toThrow("用户取消")
    await pool.remove(blocker)
    await Bun.sleep(10)
    expect(opened).toBe(2)
    await first.search("取消后重新使用")
    expect(opened).toBe(3)
  } finally {
    await pool.remove(blocker)
    await Promise.all([first.dispose(), second.dispose()])
  }
})
