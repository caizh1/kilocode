import { pooledIndexingWorker } from "./indexing-pooled-worker"
import { once } from "node:events"
import path from "node:path"
import { createInterface } from "node:readline"
import { fileURLToPath } from "node:url"
import type {
  CodeGraphSidecarStatus,
  DocumentDiagnosticReport,
  DocumentSearchResult,
  IndexingConfigInput,
  IndexingTelemetryEvent,
  QueryEvidenceResult,
  VectorStoreSearchResult,
} from "@chipmate/chipmate-indexing/engine"
import type { IndexingStatus } from "@chipmate/chipmate-indexing/status"
import { withTimeout } from "@/util/timeout"
import { Process } from "@/util/process"
import { MemoryDebug } from "./memory-debug"
import { indexingBudget, type IndexingResource } from "./indexing-memory"
import {
  INDEXING_PROCESS_PREFIX,
  isIndexingMessage,
  type DocumentSearchInput,
  type Log,
  type QueryEvidenceInput,
  type Request,
  type Result,
} from "./indexing-worker-protocol"
import type { IndexingWarning } from "./indexing-warning"
import { selfEnv, userEnv } from "./product-env"

const GRACEFUL_SHUTDOWN_MS = 10_000
const PROCESS_EXIT_MS = 5_000
const PROCESS_KILL_EXIT_MS = 2_000

declare global {
  const CHIPMATE_INDEXING_PROCESS_PATH: string
}

export namespace IndexingWorker {
  export type Hooks = {
    activity?(busy: boolean): void
    resource?(sample: IndexingResource): void
    status(status: IndexingStatus): void
    telemetry(event: IndexingTelemetryEvent): void
    warning(warning: IndexingWarning): void
    log(event: Log): void
    failure(err: unknown): void
  }

  export type Driver = {
    init(input: IndexingConfigInput, baselineDirectory?: string): Promise<IndexingStatus>
    updateConfig(input: IndexingConfigInput): Promise<IndexingStatus>
    search(query: string, directoryPrefix?: string, signal?: AbortSignal, qaSession?: string): Promise<VectorStoreSearchResult[]>
    documentSearch(query: string, options?: Omit<DocumentSearchInput, "query">, signal?: AbortSignal, qaSession?: string): Promise<DocumentSearchResult[]>
    rebuild(): Promise<IndexingStatus>
    rebuildDocuments(): Promise<IndexingStatus>
    documentDiagnostics(runId: string): Promise<DocumentDiagnosticReport | undefined>
    queryEvidence(query: string, options?: Omit<QueryEvidenceInput, "query">, signal?: AbortSignal, qaSession?: string): Promise<QueryEvidenceResult>
    codeGraphStatus(): Promise<CodeGraphSidecarStatus>
    dispose(): Promise<void>
  }

  export type Options = { forcedLow?: boolean }

  export type Factory = (directory: string, root: string, hooks: Hooks, options?: Options) => Driver

  const worker = (directory: string, root: string, hooks: Hooks, options: Options = {}): Driver => {
    const budget = indexingBudget()
    const task = Process.spawn(indexingCommand(), {
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
      env: {
        ...userEnv(process.env),
        ...selfEnv(),
        // 每个重型 worker 使用固定原生执行预算，避免按宿主 CPU 数扩张合并/索引分区。
        LANCE_CPU_THREADS: "1",
        LANCE_MEM_POOL_SIZE: String(128 * 1024 * 1024),
        // 原生扫描/碎片合并的 I/O 预读不受上面的执行池约束，默认可排队 2 GiB。
        LANCE_DEFAULT_IO_BUFFER_SIZE: String(64 * 1024 * 1024),
        LANCE_DEFAULT_BATCH_SIZE: "256",
        LANCE_DEFAULT_FRAGMENT_READAHEAD: "1",
        CHIPMATE_PLATFORM: process.env.CHIPMATE_PLATFORM,
        CHIPMATE_INDEXING_SCAN_ROOT: path.join(root, `worker-scans-${process.pid}`),
        CHIPMATE_AI_RELAY_URL: process.env.CHIPMATE_AI_RELAY_URL,
        CHIPMATE_AI_RELAY_KEY: process.env.CHIPMATE_AI_RELAY_KEY,
        CHIPMATE_INDEXING_SOFT_RSS_BYTES: String(budget.soft),
        CHIPMATE_INDEXING_CRITICAL_RSS_BYTES: String(budget.critical),
        CHIPMATE_INDEXING_HARD_RSS_BYTES: String(budget.hard),
        CHIPMATE_INDEXING_RECOVERY_RSS_BYTES: String(budget.recovery),
        CHIPMATE_INDEXING_FORCED_LOW: options.forcedLow ? "1" : "0",
      },
      extendEnv: false,
    })
    if (!task.stdin || !task.stdout || !task.stderr) throw new Error("Indexing process pipes are unavailable.")

    const stdin = task.stdin
    const stdout = task.stdout
    const stderr = task.stderr
    const lines = createInterface({ input: stdout, crlfDelay: Infinity })
    const pending = new Map<number, { resolve(message: Result): void; reject(err: unknown): void }>()
    const workspace = MemoryDebug.hash(directory)
    let id = 0
    let stopped = false
    let stopping = false
    let disposal: Promise<void> | undefined
    let warned = false
    let rss = 0
    let writes = Promise.resolve()

    stderr.on("data", (chunk) => process.stderr.write(chunk))
    void MemoryDebug.event({
      name: "indexing.worker.created",
      data: { workspace, transport: "process", pid: task.pid },
    })

    const reject = (err: unknown) => {
      for (const item of pending.values()) item.reject(err)
      pending.clear()
    }

    const fail = (err: unknown) => {
      if (stopped || stopping) return
      stopped = true
      reject(err)
      lines.close()
      task.kill()
      void MemoryDebug.event({
        name: "indexing.worker.failed",
        data: { workspace, transport: "process", pid: task.pid, rss, error: message(err) },
      })
      hooks.failure(err)
    }

    lines.on("line", (line) => {
      if (!line.startsWith(INDEXING_PROCESS_PREFIX)) {
        process.stderr.write(`${line}\n`)
        return
      }
      try {
        const value: unknown = JSON.parse(line.slice(INDEXING_PROCESS_PREFIX.length))
        if (!isIndexingMessage(value)) throw new Error("Invalid indexing process response.")
        if (value.type === "event") {
          if (stopping || stopped) return
          if (value.event === "activity") hooks.activity?.(value.data)
          if (value.event === "status") hooks.status(value.data)
          if (value.event === "telemetry") hooks.telemetry(value.data)
          if (value.event === "warning") hooks.warning(value.data)
          if (value.event === "log") hooks.log(value.data)
          if (value.event !== "resource") return
          hooks.resource?.(value.data)
          rss = value.data.rss
          if (rss >= budget.soft && !warned) {
            warned = true
            void MemoryDebug.event({
              name: "indexing.worker.memory-soft-limit",
              data: { workspace, transport: "process", pid: task.pid, rss, limit: budget.soft },
            })
          }
          if (rss < budget.recovery) warned = false
          return
        }

        const request = pending.get(value.id)
        if (!request) return
        pending.delete(value.id)
        if (value.ok) {
          request.resolve(value)
          return
        }
        request.reject(new Error(value.error))
      } catch (err) {
        fail(err)
      }
    })

    void task.exited.then((code) => {
      if (stopped || stopping) return
      if (code === 86) {
        fail(new Error(`Indexing process exceeded RSS limit: ${rss} >= ${budget.hard}`))
        return
      }
      if (code === 87) {
        fail(new Error(`Indexing process requested a memory rollover: ${rss} >= ${budget.critical}`))
        return
      }
      fail(new Error(`Indexing process exited with code ${code}.`))
    }, fail)

    const send = (request: Request, allowStopping = false) => {
      const next = writes.then(async () => {
        if (stopped || (stopping && !allowStopping)) throw new Error("Indexing process is disposed.")
        if (stdin.write(`${JSON.stringify(request)}\n`)) return
        await once(stdin, "drain")
      })
      writes = next.catch(() => undefined)
      return next
    }

    const call = <T>(request: Request, read: (message: Result) => T, allowStopping = false) => {
      if (stopped || (stopping && !allowStopping)) return Promise.reject(new Error("Indexing process is disposed."))
      return new Promise<T>((resolve, reject) => {
        pending.set(request.id, {
          resolve(message) {
            try {
              resolve(read(message))
            } catch (err) {
              reject(err)
            }
          },
          reject,
        })
        void send(request, allowStopping).catch(fail)
      })
    }

    return {
      init(config, baselineDirectory) {
        const request: Request = {
          type: "request",
          id: id++,
          method: "init",
          input: { directory, root, config, baselineDirectory, lancedbPath: process.env.CHIPMATE_LANCEDB_PATH },
        }
        return call(request, (result) => {
          if (result.ok && result.method === "init") return result.value
          throw new Error("Unexpected indexing process init response.")
        })
      },
      updateConfig(config) {
        const request: Request = { type: "request", id: id++, method: "updateConfig", input: config }
        return call(request, (result) => {
          if (result.ok && result.method === "updateConfig") return result.value
          throw new Error("Unexpected indexing process updateConfig response.")
        })
      },
      search(query, directoryPrefix, _signal, qaSession) {
        const request: Request = { type: "request", id: id++, method: "search", qaSession, input: { query, directoryPrefix } }
        return call(request, (result) => {
          if (result.ok && result.method === "search") return result.value
          throw new Error("Unexpected indexing process search response.")
        })
      },
      documentSearch(query, options = {}, _signal, qaSession) {
        const request: Request = {
          type: "request",
          id: id++,
          method: "documentSearch",
          qaSession,
          input: { query, ...options },
        }
        return call(request, (result) => {
          if (result.ok && result.method === "documentSearch") return result.value
          throw new Error("Unexpected indexing process documentSearch response.")
        })
      },
      rebuild() {
        const request: Request = { type: "request", id: id++, method: "rebuild", input: undefined }
        return call(request, (result) => {
          if (result.ok && result.method === "rebuild") return result.value
          throw new Error("索引重建返回了不匹配的响应")
        })
      },
      rebuildDocuments() {
        const request: Request = { type: "request", id: id++, method: "rebuildDocuments", input: undefined }
        return call(request, (result) => {
          if (result.ok && result.method === "rebuildDocuments") return result.value
          throw new Error("Unexpected indexing process rebuildDocuments response.")
        })
      },
      documentDiagnostics(runId) {
        const request: Request = { type: "request", id: id++, method: "documentDiagnostics", input: { runId } }
        return call(request, (result) => {
          if (result.ok && result.method === "documentDiagnostics") return result.value
          throw new Error("Unexpected indexing process documentDiagnostics response.")
        })
      },
      queryEvidence(query, options = {}, _signal, qaSession) {
        const request: Request = {
          type: "request",
          id: id++,
          method: "queryEvidence",
          qaSession,
          input: { query, ...options },
        }
        return call(request, (result) => {
          if (result.ok && result.method === "queryEvidence") return result.value
          throw new Error("Unexpected indexing process queryEvidence response.")
        })
      },
      codeGraphStatus() {
        const request: Request = { type: "request", id: id++, method: "codeGraphStatus", input: undefined }
        return call(request, (result) => {
          if (result.ok && result.method === "codeGraphStatus") return result.value
          throw new Error("Unexpected indexing process codeGraphStatus response.")
        })
      },
      dispose() {
        return disposal ??= (async () => {
        if (stopped) {
          await withTimeout(task.exited, PROCESS_EXIT_MS, "失败索引进程未退出").catch(async () => {
            task.kill("SIGKILL")
            await withTimeout(task.exited, PROCESS_KILL_EXIT_MS, "索引进程强制退出超时")
          })
          return
        }
        stopping = true
        const request: Request = { type: "request", id: id++, method: "dispose", input: undefined }
        await withTimeout(
          call(
            request,
            (result) => {
              if (result.ok && result.method === "dispose") return result.value
              throw new Error("Unexpected indexing process dispose response.")
            },
            true,
          ),
          GRACEFUL_SHUTDOWN_MS,
          "Indexing process shutdown timed out",
        ).catch(() => undefined)
        stdin.end()
        await withTimeout(task.exited, PROCESS_EXIT_MS, "Indexing process exit timed out").catch(async () => {
          task.kill("SIGKILL")
          await withTimeout(task.exited, PROCESS_KILL_EXIT_MS, "Indexing process kill timed out")
        })
        stopped = true
        lines.close()
        reject(new Error("Indexing process is disposed."))
        void MemoryDebug.event({
          name: "indexing.worker.terminated",
          data: { workspace, transport: "process", pid: task.pid, rss },
        })
        })()
      },
    }
  }

  type Override = (
    directory: string,
    root: string,
    hooks: Hooks,
    options?: Options,
  ) => Pick<Driver, "init" | "search" | "dispose"> & Partial<Driver>

  let factory: Factory | undefined

  export function create(directory: string, root: string, hooks: Hooks, options?: Options) {
    if (factory) return factory(directory, root, hooks, options)
    return pooledIndexingWorker((events) => worker(directory, root, events, options), hooks)
  }

  export function override(next?: Override) {
    factory = next
      ? (directory, root, hooks, options) => {
          const driver = next(directory, root, hooks, options)
          const unsupported = () => Promise.reject(new Error("Indexing worker test driver method is unavailable."))
          return {
            updateConfig: unsupported,
            documentSearch: unsupported,
            rebuild: unsupported,
            rebuildDocuments: unsupported,
            documentDiagnostics: unsupported,
            queryEvidence: unsupported,
            codeGraphStatus: unsupported,
            ...driver,
          }
        }
      : undefined
  }
}

export function indexingCommand(
  configured = process.env.CHIPMATE_INDEXING_PROCESS_PATH?.trim(),
  exec = process.execPath,
): string[] {
  const bundled = typeof CHIPMATE_INDEXING_PROCESS_PATH === "undefined" ? undefined : CHIPMATE_INDEXING_PROCESS_PATH
  const executable = configured || bundled
  if (!executable) {
    return [exec, "--smol", fileURLToPath(new URL("./indexing-process.ts", import.meta.url))]
  }
  const windows = [executable, exec].some((value) => /^[a-z]:[\\/]/i.test(value) || value.includes("\\"))
  const paths = windows ? path.win32 : path
  const file = paths.isAbsolute(executable) ? executable : paths.join(paths.dirname(exec), executable)
  return [file]
}

function message(err: unknown) {
  if (err instanceof Error) return err.message.slice(0, 512)
  return String(err).slice(0, 512)
}
