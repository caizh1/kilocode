import { disabledCodeGraphSidecarStatus, type IndexingConfigInput } from "@chipmate/chipmate-indexing/engine"
import type { IndexingStatus } from "@chipmate/chipmate-indexing/status"
import type { IndexingWorker } from "./indexing-worker-client"
import { IndexingPool } from "./indexing-pool"

const workers = new IndexingPool(2)

/** 保留轻量配置代理；被回收项目下次使用时重新打开磁盘索引并执行增量校验。 */
export function pooledIndexingWorker(create: (hooks: IndexingWorker.Hooks) => IndexingWorker.Driver, hooks: IndexingWorker.Hooks, pool = workers): IndexingWorker.Driver {
  const key = {}
  const controller = new AbortController()
  let config: IndexingConfigInput | undefined
  let baseline: string | undefined
  let driver: IndexingWorker.Driver | undefined
  let latest: IndexingStatus | undefined
  let scanning = false
  let progressing = false
  let calls = 0
  let chain = Promise.resolve()
  let disposal: Promise<void> | undefined
  const events: IndexingWorker.Hooks = {
    ...hooks,
    activity(busy) { scanning = busy; hooks.activity?.(busy); pool.changed() },
    status(status) { latest = status; progressing = status.state === "In Progress"; hooks.status(status); pool.changed() },
    failure(error) { scanning = false; progressing = false; hooks.failure(error); pool.changed() },
  }
  const lifecycle = {
    busy: () => calls > 0 || scanning || progressing,
    async open() {
      if (!config) throw new Error("索引配置尚未初始化")
      driver = create(events)
      latest = await driver.init(config, baseline)
      progressing = latest.state === "In Progress"
    },
    async close() {
      await driver?.dispose()
      driver = undefined
      scanning = false
      progressing = false
    },
  }
  const invoke = <T>(run: (current: IndexingWorker.Driver, restored: boolean) => Promise<T>, prepare?: () => void, signal?: AbortSignal): Promise<T> => {
    if (calls >= 32) return Promise.reject(new Error("索引请求队列已满，请等待当前请求完成后重试"))
    const cancellation = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal
    if (cancellation.aborted) return Promise.reject(cancellation.reason)
    calls++
    const task = chain.then(async () => {
      cancellation.throwIfAborted()
      prepare?.()
      const restored = !driver
      if (restored) hooks.status({ state: "In Progress", message: "等待可用索引进程；普通聊天不受影响", processedFiles: 0, totalFiles: 0, percent: 0 })
      await pool.acquire(key, lifecycle, cancellation)
      cancellation.throwIfAborted()
      return run(driver!, restored)
    }).finally(() => { calls--; pool.changed() })
    chain = task.then(() => undefined, () => undefined)
    return new Promise<T>((resolve, reject) => {
      const abort = () => reject(cancellation.reason)
      cancellation.addEventListener("abort", abort, { once: true })
      task.then(resolve, reject).finally(() => cancellation.removeEventListener("abort", abort))
      if (cancellation.aborted) abort()
    })
  }
  return {
    init(input, directory) {
      return invoke((current, restored) => restored ? Promise.resolve(latest!) : current.updateConfig(input), () => { config = input; baseline = directory })
    },
    updateConfig(input) {
      return invoke((current, restored) => restored ? Promise.resolve(latest!) : current.updateConfig(input), () => { config = input })
    },
    search: (query, prefix, signal, qaSession) => invoke((current) => current.search(query, prefix, signal, qaSession), undefined, signal),
    documentSearch: (query, options, signal, qaSession) => invoke((current) => current.documentSearch(query, options, signal, qaSession), undefined, signal),
    rebuild: () => invoke((current) => current.rebuild()),
    rebuildDocuments: () => invoke((current) => current.rebuildDocuments()),
    documentDiagnostics: (id) => invoke((current) => current.documentDiagnostics(id)),
    queryEvidence: (query, options, signal, qaSession) => invoke((current) => current.queryEvidence(query, options, signal, qaSession), undefined, signal),
    codeGraphStatus: () => config ? invoke((current) => current.codeGraphStatus()) : Promise.resolve(disabledCodeGraphSidecarStatus({ reason: "indexing-not-initialized" })),
    dispose() {
      return disposal ??= (async () => {
        controller.abort(new Error("索引请求已取消，实例正在退出"))
        // 在途初始化/扫描可能必须等进程收到退出指令才会结束，不能先等调用链。
        // remove 仍在实际进程退出前保留槽位，防止关闭与新启动交叠超出上限。
        await pool.remove(key)
        await chain
      })()
    },
  }
}
