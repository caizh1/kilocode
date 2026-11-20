import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test"
import { CodeIndexAnalysisService, CodeIndexManager } from "@chipmate/chipmate-indexing/engine"
import { Effect } from "effect"
import fs from "node:fs/promises"
import path from "node:path"
import { normalizeIndexingStatus } from "@chipmate/chipmate-indexing/status"
import { Config } from "../../src/config/config"
import { GlobalBus } from "../../src/bus/global"
import { failed, IndexingModelError, ChipMateIndexing } from "../../src/chipmate/indexing"
import { WorkspaceV2 } from "@opencode-ai/core/workspace"
import { WorkspaceContext } from "../../src/control-plane/workspace-context"
import { indexingWarningKey } from "../../src/chipmate/indexing-warning"
import { IndexingWorker } from "../../src/chipmate/indexing-worker-client"
import { disposeAllInstances, provideTestInstance, tmpdir, withTestInstance } from "../fixture/fixture"
import { Server } from "../../src/server/server"
import * as Log from "@opencode-ai/core/util/log"

Log.init({ print: false })

const fetch = global.fetch

const cfg: Partial<Config.Info> = {
  plugin: ["@chipmate/chipmate-indexing"],
  indexing: {
    enabled: true,
    provider: "ollama",
    vectorStore: "qdrant",
    ollama: {
      baseUrl: "http://127.0.0.1:1",
    },
  },
}

const unset: Partial<Config.Info> = {
  plugin: ["@chipmate/chipmate-indexing"],
  indexing: {
    provider: "ollama",
    vectorStore: "qdrant",
    ollama: {
      baseUrl: "http://127.0.0.1:1",
    },
  },
}
const inactive: Partial<Config.Info> = {
  plugin: ["@chipmate/chipmate-indexing"],
  indexing: {
    enabled: false,
    provider: "ollama",
    vectorStore: "qdrant",
  },
}
const chipmate: Partial<Config.Info> = {
  plugin: ["@chipmate/chipmate-indexing"],
  indexing: {
    enabled: true,
    vectorStore: "qdrant",
  },
}
const implicitOpenAi: Partial<Config.Info> = {
  plugin: ["@chipmate/chipmate-indexing"],
  indexing: {
    enabled: true,
    vectorStore: "qdrant",
    openai: {
      apiKey: "openai-token",
    },
  },
}
const staleChipMate: Partial<Config.Info> = {
  plugin: ["@chipmate/chipmate-indexing"],
  indexing: {
    enabled: true,
    provider: "chipmate",
    model: "custom/model",
    dimension: 2048,
    vectorStore: "qdrant",
  },
}
const configDir = process.env["CHIPMATE_CONFIG_DIR"]
const disabled = process.env["CHIPMATE_DISABLE_CODEBASE_INDEXING"]
const emptyWorkspace = process.env["CHIPMATE_VSCODE_EMPTY_WORKSPACE_DIR"]
const error = new Error("test indexing initialization failed")

test("keeps initialization diagnostics non-empty", () => {
  const circular: Record<string, unknown> = {}
  circular.self = circular

  const cases: Array<[unknown, string]> = [
    [new Error(""), ""],
    [{ error: "structured error" }, "structured error"],
    [{ data: { message: "nested data error" } }, "nested data error"],
    ["", "Unknown indexing initialization error"],
    [circular, "Unknown indexing initialization error"],
  ]

  for (const [input, expected] of cases) {
    const status = failed(input)
    const message = status.pipelines?.rag.recentErrors?.[0]?.message ?? ""

    expect(message.trim()).not.toBe("")
    if (expected) expect(message).toContain(expected)
  }
})

function inline(directory: string, root: string, hooks: IndexingWorker.Hooks): IndexingWorker.Driver {
  const manager = new CodeIndexManager(directory, root)
  const progress = manager.onProgressUpdate.on(() => hooks.status(normalizeIndexingStatus(manager)))
  const telemetry = manager.onTelemetry.on(hooks.telemetry)

  return {
    async init(input) {
      await manager.initialize(input)
      return normalizeIndexingStatus(manager)
    },
    async updateConfig(input) {
      await manager.handleSettingsChange(input)
      return normalizeIndexingStatus(manager)
    },
    search: (query, directoryPrefix) => manager.searchIndex(query, directoryPrefix),
    async rebuild() {
      await manager.startIndexing()
      return normalizeIndexingStatus(manager)
    },
    documentSearch: (query, options) => manager.searchDocuments(query, options),
    async rebuildDocuments() {
      await manager.rebuildDocuments()
      return normalizeIndexingStatus(manager)
    },
    documentDiagnostics: (runId) => manager.getDocumentDiagnosticReport(runId),
    queryEvidence: (query, options) => manager.queryEvidence(query, options),
    codeGraphStatus: () => Promise.resolve(manager.getCodeGraphStatus()),
    async dispose() {
      progress.dispose()
      telemetry.dispose()
      await manager.dispose()
    },
  }
}

async function wait(read: () => Promise<ChipMateIndexing.Status>, state: ChipMateIndexing.Status["state"]) {
  for (const _ of Array.from({ length: 100 })) {
    const status = await read()
    if (status.state === state) return status
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  throw new Error(`indexing did not reach ${state}`)
}

async function waitFor(
  read: () => Promise<ChipMateIndexing.Status>,
  check: (status: ChipMateIndexing.Status) => boolean,
  label: string,
) {
  let last: ChipMateIndexing.Status | undefined
  for (const _ of Array.from({ length: 300 })) {
    last = await read()
    if (check(last)) return last
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  throw new Error(`${label} did not settle: ${JSON.stringify(last)}`)
}

async function called(init: ReturnType<typeof spyOn<CodeIndexManager, "initialize">>) {
  for (const _ of Array.from({ length: 100 })) {
    if (init.mock.calls.length > 0) return
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  throw new Error("indexing initialization did not start")
}

async function updateIndexing(directory: string, enabled: boolean) {
  const response = await Server.Default().app.request("/config", {
    method: "PATCH",
    headers: {
      "content-type": "application/json",
      "x-chipmate-directory": directory,
    },
    body: JSON.stringify({ indexing: { enabled } }),
  })
  expect(response.status).toBe(200)
}

beforeEach(() => {
  IndexingWorker.override(inline)
})

afterEach(async () => {
  IndexingWorker.override()
  if (configDir === undefined) delete process.env["CHIPMATE_CONFIG_DIR"]
  else process.env["CHIPMATE_CONFIG_DIR"] = configDir
  if (disabled === undefined) delete process.env["CHIPMATE_DISABLE_CODEBASE_INDEXING"]
  else process.env["CHIPMATE_DISABLE_CODEBASE_INDEXING"] = disabled
  if (emptyWorkspace === undefined) delete process.env["CHIPMATE_VSCODE_EMPTY_WORKSPACE_DIR"]
  else process.env["CHIPMATE_VSCODE_EMPTY_WORKSPACE_DIR"] = emptyWorkspace
  global.fetch = fetch
  await disposeAllInstances()
})

describe("indexing model catalog", () => {
  test("ignores a project-scoped ChipMate origin", async () => {
    await using tmp = await tmpdir({
      git: true,
      init: async (dir) => {
        const global = path.join(dir, "global")
        const project = path.join(dir, "project")
        await fs.mkdir(path.join(project, ".chipmate"), { recursive: true })
        await fs.mkdir(global, { recursive: true })
        await Bun.write(path.join(global, "chipmate.jsonc"), "{}")
        await Bun.write(
          path.join(project, ".chipmate", "chipmate.jsonc"),
          JSON.stringify({ indexing: { chipmate: { baseUrl: "http://127.0.0.1:4567" } } }),
        )
        return { global, project }
      },
    })
    process.env["CHIPMATE_CONFIG_DIR"] = tmp.extra.global
    const calls: string[] = []
    globalThis.fetch = (async (input) => {
      calls.push(String(input))
      return new Response(
        JSON.stringify({
          defaultModel: "provider/model",
          models: [{ id: "provider/model", name: "Provider Model", dimension: 1024, scoreThreshold: 0.4 }],
          aliases: {},
        }),
      )
    }) as typeof fetch

    const response = await Server.Default().app.request("/indexing/models", {
      headers: { "x-chipmate-directory": tmp.extra.project },
    })

    const catalogs = calls.filter((url) => url.includes("embedding-models"))
    expect(response.status).toBe(200)
    expect(catalogs).toHaveLength(1)
    expect(catalogs[0]).not.toContain("127.0.0.1:4567")
  })
})

describe("indexing startup degradation", () => {
  test("keeps a project disable override when global indexing is enabled", async () => {
    await using global = await tmpdir({
      init: (dir) =>
        Bun.write(
          path.join(dir, "chipmate.jsonc"),
          JSON.stringify({
            plugin: ["@chipmate/chipmate-indexing"],
            indexing: { enabled: true, provider: "ollama", vectorStore: "qdrant" },
          }),
        ),
    })
    await using tmp = await tmpdir({
      git: true,
      config: { indexing: { enabled: false } },
    })
    process.env["CHIPMATE_CONFIG_DIR"] = global.path
    const init = spyOn(CodeIndexManager.prototype, "initialize").mockResolvedValue({ requiresRestart: false })

    try {
      await provideTestInstance({
        directory: tmp.path,
        init: Effect.promise(() => ChipMateIndexing.init()),
        fn: async () => {
          await called(init)
          expect(init.mock.calls[0]?.[0].enabled).toBe(false)
        },
      })
    } finally {
      init.mockRestore()
    }
  })

  test("hot-reloads a changed indexing profile by replacing only its worker", async () => {
    const enabled: boolean[] = []
    const done: ChipMateIndexing.Status = {
      state: "Complete",
      message: "Indexing complete.",
      processedFiles: 0,
      totalFiles: 0,
      percent: 100,
    }
    let created = 0
    IndexingWorker.override(() => {
      created += 1
      return {
        async init(input) {
          enabled.push(input.enabled)
          return done
        },
        async updateConfig(input) {
          enabled.push(input.enabled)
          return done
        },
        async search() {
          return []
        },
        async dispose() {},
      }
    })

    await using global = await tmpdir()
    await using tmp = await tmpdir({ git: true, config: cfg })
    process.env["CHIPMATE_CONFIG_DIR"] = global.path

    await provideTestInstance({
      directory: tmp.path,
      init: Effect.promise(() => ChipMateIndexing.init()),
      fn: async () => {
        for (const _ of Array.from({ length: 100 })) {
          if (enabled.length === 1) break
          await new Promise((resolve) => setTimeout(resolve, 10))
        }
        expect(enabled).toEqual([true])
        await updateIndexing(tmp.path, false)
        for (const _ of Array.from({ length: 100 })) {
          if (enabled.length === 2) break
          await new Promise((resolve) => setTimeout(resolve, 10))
        }

        expect(enabled).toEqual([true, false])
        expect(created).toBe(2)
      },
    })
  })

  test("does not let stale worker responses overwrite newer status events", async () => {
    const init = Promise.withResolvers<void>()
    const update = Promise.withResolvers<void>()
    const complete: ChipMateIndexing.Status = {
      state: "Complete",
      message: "Initial indexing event is current.",
      processedFiles: 1,
      totalFiles: 1,
      percent: 100,
    }
    const refreshed: ChipMateIndexing.Status = {
      ...complete,
      message: "Updated indexing event is current.",
    }
    const stale: ChipMateIndexing.Status = {
      state: "In Progress",
      message: "Initializing services...",
      processedFiles: 0,
      totalFiles: 0,
      percent: 0,
    }
    IndexingWorker.override((_directory, _root, hooks) => ({
      async init() {
        hooks.status(complete)
        setTimeout(() => init.resolve(), 0)
        return stale
      },
      async updateConfig() {
        hooks.status(refreshed)
        setTimeout(() => update.resolve(), 0)
        return stale
      },
      async search() {
        return []
      },
      async dispose() {},
    }))

    await using tmp = await tmpdir({ git: true, config: cfg })
    process.env["CHIPMATE_CONFIG_DIR"] = tmp.path

    await provideTestInstance({
      directory: tmp.path,
      init: Effect.promise(() => ChipMateIndexing.init()),
      fn: async () => {
        await init.promise
        expect(await ChipMateIndexing.current()).toEqual(complete)

        await updateIndexing(tmp.path, true)
        await update.promise
        expect(await ChipMateIndexing.current()).toEqual(refreshed)
      },
    })
  })

  test("suspends for a runtime emergency disable and resumes after it is cleared", async () => {
    const disposed: number[] = []
    let created = 0
    const done: ChipMateIndexing.Status = {
      state: "Complete",
      message: "Indexing complete.",
      processedFiles: 0,
      totalFiles: 0,
      percent: 100,
    }
    IndexingWorker.override(() => {
      const id = ++created
      return {
        async init() {
          return done
        },
        async updateConfig() {
          return done
        },
        async search() {
          return []
        },
        async dispose() {
          disposed.push(id)
        },
      }
    })

    await using tmp = await tmpdir({ git: true, config: cfg })
    process.env["CHIPMATE_CONFIG_DIR"] = tmp.path

    await provideTestInstance({
      directory: tmp.path,
      init: Effect.promise(() => ChipMateIndexing.init()),
      fn: async () => {
        await wait(() => ChipMateIndexing.current(), "Complete")
        process.env["CHIPMATE_DISABLE_CODEBASE_INDEXING"] = "maintenance-window"
        await updateIndexing(tmp.path, true)
        await wait(() => ChipMateIndexing.current(), "Disabled")
        expect(disposed).toEqual([1])

        delete process.env["CHIPMATE_DISABLE_CODEBASE_INDEXING"]
        await updateIndexing(tmp.path, true)
        await wait(() => ChipMateIndexing.current(), "Complete")
        expect(created).toBe(2)
      },
    })
  })

  test("applies the latest config revision after an in-flight refresh", async () => {
    const enabled: boolean[] = []
    const blocked = Promise.withResolvers<void>()
    const started = Promise.withResolvers<void>()
    const disposed: number[] = []
    const done: ChipMateIndexing.Status = {
      state: "Complete",
      message: "Indexing complete.",
      processedFiles: 0,
      totalFiles: 0,
      percent: 100,
    }
    let created = 0
    IndexingWorker.override(() => {
      const id = ++created
      return {
        async init(input) {
          enabled.push(input.enabled)
          if (!input.enabled) {
            started.resolve()
            await blocked.promise
          }
          return done
        },
        async updateConfig(input) {
          enabled.push(input.enabled)
          return done
        },
        async search() {
          return []
        },
        async dispose() {
          disposed.push(id)
          if (id === 2) blocked.reject(new Error("superseded worker disposed"))
        },
      }
    })

    await using tmp = await tmpdir({ git: true, config: cfg })
    process.env["CHIPMATE_CONFIG_DIR"] = tmp.path

    await provideTestInstance({
      directory: tmp.path,
      init: Effect.promise(() => ChipMateIndexing.init()),
      fn: async () => {
        await wait(() => ChipMateIndexing.current(), "Complete")
        await updateIndexing(tmp.path, false)
        await started.promise
        await updateIndexing(tmp.path, true)

        for (const _ of Array.from({ length: 100 })) {
          if (enabled.at(-1) === true && enabled.length >= 3) break
          await new Promise((resolve) => setTimeout(resolve, 10))
        }
        expect(enabled).toEqual([true, false, true])
        expect(disposed).toEqual([1, 2])
        expect(created).toBe(3)
      },
    })
  })

  test("marks only the exact empty-window directory as inactive", async () => {
    await using global = await tmpdir({
      init: (dir) => Bun.write(path.join(dir, "chipmate.jsonc"), JSON.stringify(cfg)),
    })
    await using empty = await tmpdir({ git: true })
    await using workspace = await tmpdir({ git: true })
    process.env["CHIPMATE_CONFIG_DIR"] = global.path
    process.env["CHIPMATE_VSCODE_EMPTY_WORKSPACE_DIR"] = empty.path
    let created = 0
    IndexingWorker.override(() => {
      created += 1
      return {
        async init() {
          return {
            state: "Complete",
            message: "Indexing complete.",
            processedFiles: 0,
            totalFiles: 0,
            percent: 100,
          }
        },
        async search() {
          return []
        },
        async dispose() {},
      }
    })

    await provideTestInstance({
      directory: empty.path,
      init: Effect.promise(() => ChipMateIndexing.init()),
      fn: async () => expect((await wait(() => ChipMateIndexing.current(), "Disabled")).state).toBe("Disabled"),
    })
    await provideTestInstance({
      directory: workspace.path,
      init: Effect.promise(() => ChipMateIndexing.init()),
      fn: async () => expect((await wait(() => ChipMateIndexing.current(), "Complete")).state).toBe("Complete"),
    })

    expect(created).toBe(1)
  })

  test("keeps server routes alive when indexing initialization fails", async () => {
    const init = spyOn(CodeIndexManager.prototype, "initialize").mockRejectedValue(error)

    await using tmp = await tmpdir({ git: true, config: cfg })
    process.env["CHIPMATE_CONFIG_DIR"] = tmp.path

    try {
      const app = Server.Default().app

      const config = await app.request("/config", {
        headers: {
          "x-chipmate-directory": tmp.path,
        },
      })
      expect(config.status).toBe(200)

      const body = await wait(async () => {
        const status = await app.request("/indexing/status", {
          headers: {
            "x-chipmate-directory": tmp.path,
          },
        })
        expect(status.status).toBe(200)
        return status.json()
      }, "Error")

      expect(body).toMatchObject({
        state: "Error",
        pipelines: {
          codeGraph: { state: "Error" },
          rag: { state: "Error" },
        },
      })
      expect(body.message).toContain("Failed to initialize: test indexing initialization failed")
    } finally {
      init.mockRestore()
    }
  })

  test("retains and deduplicates indexing warnings for TUI replay", async () => {
    const warning = {
      code: "qdrant.version-incompatible" as const,
      message:
        "Client version 1.17.0 is incompatible with server version 1.14.1. Set checkCompatibility=false to skip version check.",
    }
    const events: (typeof warning)[] = []
    const workspaces: (string | undefined)[] = []
    let emit: IndexingWorker.Hooks["warning"] | undefined

    IndexingWorker.override((_directory, _root, hooks) => {
      emit = hooks.warning
      return {
        async init() {
          hooks.log({ level: "warn", message: warning.message })
          hooks.warning(warning)
          hooks.warning(warning)
          return {
            state: "Standby",
            message: "Indexing paused.",
            processedFiles: 0,
            totalFiles: 0,
            percent: 0,
          }
        },
        async search() {
          return []
        },
        async dispose() {},
      }
    })

    await using tmp = await tmpdir({ git: true, config: cfg })
    process.env["CHIPMATE_CONFIG_DIR"] = tmp.path
    const on = (data: {
      directory?: string
      workspace?: string
      payload?: { type?: string; properties?: typeof warning }
    }) => {
      if (data.directory !== tmp.path) return
      if (data.payload?.type !== ChipMateIndexing.Warning.type) return
      if (data.payload.properties) events.push(data.payload.properties)
      workspaces.push(data.workspace)
    }
    GlobalBus.on("event", on)

    try {
      const workspace = WorkspaceV2.ID.make("wrk_indexing_warning")
      await WorkspaceContext.provide({
        workspaceID: workspace,
        fn: () =>
          withTestInstance({
            directory: tmp.path,
            fn: () => ChipMateIndexing.current(),
          }),
      })
      const app = Server.Default().app

      const list = await (async () => {
        for (const _ of Array.from({ length: 100 })) {
          const response = await app.request("/indexing/warnings", {
            headers: {
              "x-chipmate-directory": tmp.path,
            },
          })
          expect(response.status).toBe(200)
          const body = (await response.json()) as (typeof warning)[]
          if (body.length > 0) return body
          await new Promise((resolve) => setTimeout(resolve, 10))
        }
        throw new Error("indexing warning was not retained")
      })()
      for (const _ of Array.from({ length: 100 })) {
        if (events.length > 0 && events.length === workspaces.length) break
        await new Promise((resolve) => setTimeout(resolve, 10))
      }

      expect(list).toEqual([warning])
      expect(events.length).toBeGreaterThan(0)
      expect(events.every((item) => indexingWarningKey(item) === indexingWarningKey(warning))).toBe(true)
      expect(workspaces.every((item) => item === undefined || item === workspace)).toBe(true)

      const offset = events.length
      const second = WorkspaceV2.ID.make("wrk_indexing_warning_second")
      await WorkspaceContext.provide({
        workspaceID: second,
        fn: () =>
          withTestInstance({
            directory: tmp.path,
            fn: () => ChipMateIndexing.warnings(),
          }),
      })
      const next = { ...warning, message: `${warning.message} Again.` }
      emit?.(next)
      for (const _ of Array.from({ length: 100 })) {
        if (workspaces.slice(offset).includes(workspace) && workspaces.slice(offset).includes(second)) break
        await new Promise((resolve) => setTimeout(resolve, 10))
      }

      const scoped = workspaces.slice(offset)
      expect(events.slice(offset).every((item) => indexingWarningKey(item) === indexingWarningKey(next))).toBe(true)
      expect(scoped.includes(workspace)).toBe(true)
      expect(scoped.includes(second)).toBe(true)
      expect(scoped.every((item) => item === undefined || item === workspace || item === second)).toBe(true)
    } finally {
      GlobalBus.off("event", on)
    }
  })

  test("coalesces burst indexing progress publications", async () => {
    const complete: ChipMateIndexing.Status = {
      state: "Complete",
      message: "Index up-to-date.",
      processedFiles: 50,
      totalFiles: 50,
      percent: 100,
    }
    IndexingWorker.override((_directory, _root, hooks) => ({
      async init() {
        for (const processedFiles of Array.from({ length: 50 }, (_, index) => index + 1)) {
          hooks.status({
            state: "In Progress",
            message: `Indexed ${processedFiles} / 50 files.`,
            processedFiles,
            totalFiles: 50,
            percent: processedFiles * 2,
          })
        }
        return complete
      },
      async search() {
        return []
      },
      async dispose() {},
    }))

    await using tmp = await tmpdir({ git: true, config: cfg })
    process.env["CHIPMATE_CONFIG_DIR"] = tmp.path
    const events: ChipMateIndexing.Status[] = []
    const on = (data: {
      directory?: string
      payload?: { type?: string; properties?: { status?: ChipMateIndexing.Status } }
    }) => {
      if (data.directory !== tmp.path) return
      if (data.payload?.type !== ChipMateIndexing.Event.type) return
      if (data.payload.properties?.status) events.push(data.payload.properties.status)
    }
    GlobalBus.on("event", on)

    try {
      await withTestInstance({
        directory: tmp.path,
        fn: async () => expect(await wait(() => ChipMateIndexing.current(), "Complete")).toEqual(complete),
      })
      await new Promise((resolve) => setTimeout(resolve, 150))

      const progress = events.filter((status) => status.state === "In Progress")
      expect(progress.length).toBeLessThanOrEqual(2)
      expect(progress.filter((status) => status.processedFiles > 0)).toHaveLength(1)
      expect(events.filter((status) => status.state === "Complete")).toEqual([complete])
    } finally {
      GlobalBus.off("event", on)
    }
  })

  test("publishes pipeline-only status changes", async () => {
    const pipeline = (message: string) => ({
      state: "Standby" as const,
      message,
      processedFiles: 0,
      totalFiles: 0,
      percent: 0,
      errorCount: 0,
      staleCount: 0,
      skippedCount: 0,
    })
    const first: ChipMateIndexing.Status = {
      state: "Standby",
      message: "Indexing pipelines are starting.",
      processedFiles: 0,
      totalFiles: 0,
      percent: 0,
      pipelines: {
        codeGraph: pipeline("Code Graph complete."),
        rag: pipeline("Code RAG complete."),
        documents: pipeline("Document RAG waiting."),
      },
    }
    const second: ChipMateIndexing.Status = {
      ...first,
      pipelines: {
        ...first.pipelines!,
        documents: pipeline("Document RAG starting."),
      },
    }
    IndexingWorker.override((_directory, _root, hooks) => ({
      async init() {
        hooks.status(first)
        hooks.status(second)
        return second
      },
      async search() {
        return []
      },
      async dispose() {},
    }))

    await using tmp = await tmpdir({ git: true, config: cfg })
    process.env["CHIPMATE_CONFIG_DIR"] = tmp.path
    const events: ChipMateIndexing.Status[] = []
    const on = (data: {
      directory?: string
      payload?: { type?: string; properties?: { status?: ChipMateIndexing.Status } }
    }) => {
      if (data.directory !== tmp.path) return
      if (data.payload?.type !== ChipMateIndexing.Event.type) return
      if (data.payload.properties?.status) events.push(data.payload.properties.status)
    }
    GlobalBus.on("event", on)

    try {
      await withTestInstance({
        directory: tmp.path,
        fn: async () => expect(await wait(() => ChipMateIndexing.current(), "Standby")).toEqual(second),
      })
      await new Promise((resolve) => setTimeout(resolve, 50))

      const messages = events
        .map((item) => item.pipelines?.documents.message)
        .filter((item) => item === "Document RAG waiting." || item === "Document RAG starting.")
      expect(messages).toEqual(["Document RAG waiting.", "Document RAG starting."])
    } finally {
      GlobalBus.off("event", on)
    }
  })

  test("reports routes as in progress while initialization is in flight", async () => {
    await using tmp = await tmpdir({ git: true, config: cfg })
    process.env["CHIPMATE_CONFIG_DIR"] = tmp.path
    const gate = Promise.withResolvers<{ requiresRestart: boolean }>()
    const init = spyOn(CodeIndexManager.prototype, "initialize").mockImplementation(() => gate.promise)

    try {
      const app = Server.Default().app

      const config = await app.request("/config", {
        headers: {
          "x-chipmate-directory": tmp.path,
        },
      })
      expect(config.status).toBe(200)
      await called(init)

      const status = await app.request("/indexing/status", {
        headers: {
          "x-chipmate-directory": tmp.path,
        },
      })
      expect(status.status).toBe(200)

      const body = await status.json()
      expect(body).toMatchObject({
        state: "In Progress",
        message: "Indexing is initializing.",
        pipelines: {
          codeGraph: { state: "In Progress" },
          rag: { state: "In Progress" },
        },
      })
    } finally {
      gate.resolve({ requiresRestart: false })
      init.mockRestore()
    }
  })

  test("does not publish initialized status after in-flight startup is disposed", async () => {
    await using tmp = await tmpdir({ git: true, config: cfg })
    process.env["CHIPMATE_CONFIG_DIR"] = tmp.path
    const gate = Promise.withResolvers<{ requiresRestart: boolean }>()
    const init = spyOn(CodeIndexManager.prototype, "initialize").mockImplementation(() => gate.promise)
    const events: ChipMateIndexing.Status[] = []
    const on = (data: {
      directory?: string
      payload?: { type?: string; properties?: { status?: ChipMateIndexing.Status } }
    }) => {
      if (data.directory !== tmp.path) return
      if (data.payload?.type !== ChipMateIndexing.Event.type) return
      if (data.payload.properties?.status) events.push(data.payload.properties.status)
    }
    GlobalBus.on("event", on)

    try {
      await provideTestInstance({
        directory: tmp.path,
        init: Effect.promise(() => ChipMateIndexing.init()),
        fn: async () => {
          await called(init)
          expect((await ChipMateIndexing.current()).state).toBe("In Progress")
        },
      })

      await disposeAllInstances()
      gate.resolve({ requiresRestart: false })
      await new Promise((resolve) => setTimeout(resolve, 0))

      expect(events.some((status) => status.state === "Complete" || status.state === "Standby")).toBe(false)
    } finally {
      GlobalBus.off("event", on)
      gate.resolve({ requiresRestart: false })
      init.mockRestore()
    }
  })

  test("keeps degraded indexing queryable but releases its failed engine", async () => {
    const init = spyOn(CodeIndexManager.prototype, "initialize").mockRejectedValue(error)
    const dispose = spyOn(CodeIndexManager.prototype, "dispose")

    await using tmp = await tmpdir({ git: true, config: cfg })
    process.env["CHIPMATE_CONFIG_DIR"] = tmp.path

    try {
      await provideTestInstance({
        directory: tmp.path,
        init: Effect.promise(() => ChipMateIndexing.init()),
        fn: async () => {
          const status = await wait(() => ChipMateIndexing.current(), "Error")

          expect(status.state).toBe("Error")
          expect(status.message).toContain("Failed to initialize: test indexing initialization failed")
          expect(await ChipMateIndexing.available()).toBe(false)
          expect(ChipMateIndexing.ready()).toBe(false)
          expect(await ChipMateIndexing.search("boot failure")).toEqual([])
          expect(dispose).toHaveBeenCalledTimes(1)
        },
      })
    } finally {
      dispose.mockRestore()
      init.mockRestore()
    }
  })

  test("routes queryEvidence through the initialized indexing driver", async () => {
    const calls: Array<{ query: string; options: unknown }> = []
    const statuses: string[] = []
    const done: ChipMateIndexing.Status = {
      state: "Complete",
      message: "Indexing complete.",
      processedFiles: 0,
      totalFiles: 0,
      percent: 100,
    }
    IndexingWorker.override(() => ({
      async init() {
        return done
      },
      async updateConfig() {
        return done
      },
      async search() {
        return []
      },
      async documentSearch() {
        return []
      },
      async rebuildDocuments() {
        return done
      },
      async queryEvidence(query, options = {}) {
        calls.push({ query, options })
        return CodeIndexAnalysisService.createStub(query, options)
      },
      async codeGraphStatus() {
        statuses.push("called")
        return {
          state: "container_ready",
          enabled: true,
          evidenceAvailable: false,
          detail: "test sidecar container",
          workspacePath: tmp.path,
          snippetLimit: 240,
          transitions: [
            {
              state: "container_ready",
              reason: "test",
              timestamp: 1,
            },
          ],
        }
      },
      async dispose() {},
    }))

    await using tmp = await tmpdir({ git: true, config: cfg })
    process.env["CHIPMATE_CONFIG_DIR"] = tmp.path

    await provideTestInstance({
      directory: tmp.path,
      fn: async () => {
        await wait(() => ChipMateIndexing.current(), "Complete")

        const result = await ChipMateIndexing.queryEvidence("find callers", {
          retrievalMode: "graph-only",
          maxEvidenceItems: 2,
        })

        const graph = await ChipMateIndexing.codeGraphStatus()

        expect(calls).toEqual([
          {
            query: "find callers",
            options: {
              retrievalMode: "graph-only",
              maxEvidenceItems: 2,
            },
          },
        ])
        expect(statuses).toEqual(["called"])
        expect(result.trace.retrievalMode).toBe("graph-only")
        expect(graph).toMatchObject({
          state: "container_ready",
          evidenceAvailable: false,
        })
      },
    })
  })

  test("reports not ready while initialization is in flight", async () => {
    await using tmp = await tmpdir({ git: true, config: cfg })
    process.env["CHIPMATE_CONFIG_DIR"] = tmp.path
    const gate = Promise.withResolvers<{ requiresRestart: boolean }>()
    const init = spyOn(CodeIndexManager.prototype, "initialize").mockImplementation(() => gate.promise)

    try {
      await provideTestInstance({
        directory: tmp.path,
        init: Effect.promise(() => ChipMateIndexing.init()),
        fn: async () => {
          await called(init)

          expect(init).toHaveBeenCalled()
          expect(ChipMateIndexing.ready()).toBe(false)
          expect(await ChipMateIndexing.available()).toBe(false)
          expect(await ChipMateIndexing.search("boot failure")).toEqual([])
          expect(await ChipMateIndexing.codeGraphStatus()).toMatchObject({
            state: "disabled",
            evidenceAvailable: false,
          })
          const search = ChipMateIndexing.search("boot failure")
          const pending = await Promise.race([search.then(() => false), Promise.resolve(true)])
          expect(pending).toBe(true)
          gate.resolve({ requiresRestart: false })
          expect(await search).toEqual([])
        },
      })
    } finally {
      gate.resolve({ requiresRestart: false })
      init.mockRestore()
    }
  })

  test("keeps Code Graph enabled when RAG indexing enablement is unset", async () => {
    await using tmp = await tmpdir({ git: true, config: unset })
    process.env["CHIPMATE_CONFIG_DIR"] = tmp.path
    const init = spyOn(CodeIndexManager.prototype, "initialize")

    try {
      await provideTestInstance({
        directory: tmp.path,
        fn: async () => {
          const status = await waitFor(
            () => ChipMateIndexing.current(),
            (item) =>
              item.state !== "Error" &&
              item.pipelines?.rag.state === "Disabled" &&
              item.pipelines?.codeGraph.state !== "Disabled" &&
              item.pipelines?.codeGraph.state !== "Error",
            "graph-only indexing",
          )

          expect(status.state).not.toBe("Error")
          expect(status.pipelines?.codeGraph.state).not.toBe("Disabled")
          expect(status.pipelines?.rag.state).toBe("Disabled")
          expect(await ChipMateIndexing.available()).toBe(false)
          expect(ChipMateIndexing.ready()).toBe(false)
          expect(ChipMateIndexing.analysisReady()).toBe(true)
          expect(await ChipMateIndexing.search("disabled")).toEqual([])
          expect(await ChipMateIndexing.codeGraphStatus()).toMatchObject({
            state: "container_ready",
            enabled: true,
            evidenceAvailable: false,
          })
          expect(init).toHaveBeenCalled()
        },
      })
    } finally {
      init.mockRestore()
    }
  })

  test("allocates a graph-only engine when RAG indexing is disabled", async () => {
    const created: string[] = []
    IndexingWorker.override((directory, root, hooks) => {
      created.push(directory)
      return inline(directory, root, hooks)
    })

    await using tmp = await tmpdir({ git: true, config: inactive })
    process.env["CHIPMATE_CONFIG_DIR"] = tmp.path

    await provideTestInstance({
      directory: tmp.path,
      fn: async () => {
        const status = await waitFor(
          () => ChipMateIndexing.current(),
          (item) =>
            item.state !== "Error" &&
            item.pipelines?.rag.state === "Disabled" &&
            item.pipelines?.codeGraph.state !== "Disabled" &&
            item.pipelines?.codeGraph.state !== "Error",
          "graph-only indexing",
        )

        expect(status.state).not.toBe("Error")
        expect(status.pipelines?.codeGraph.state).not.toBe("Disabled")
        expect(status.pipelines?.rag.state).toBe("Disabled")
        expect(await ChipMateIndexing.available()).toBe(false)
        expect(ChipMateIndexing.ready()).toBe(false)
        expect(ChipMateIndexing.analysisReady()).toBe(true)
        expect(await ChipMateIndexing.search("disabled")).toEqual([])
        expect(created).toEqual([tmp.path])
      },
    })
  })

  test("restarts a failed indexing process in forced low-memory mode", async () => {
    const modes: boolean[] = []
    IndexingWorker.override((directory, root, hooks, options) => {
      const driver = inline(directory, root, hooks)
      modes.push(options?.forcedLow === true)
      if (modes.length !== 1) return driver
      return {
        ...driver,
        async init(input) {
          const status = await driver.init(input)
          setTimeout(() => {
            void driver.dispose().finally(() => {
              hooks.failure(new Error("Indexing process requested a memory rollover"))
            })
          }, 0)
          return status
        },
      }
    })

    await using tmp = await tmpdir({ git: true, config: inactive })
    process.env["CHIPMATE_CONFIG_DIR"] = tmp.path

    await provideTestInstance({
      directory: tmp.path,
      fn: async () => {
        const status = await waitFor(
          () => ChipMateIndexing.current(),
          (item) => modes.length >= 2 && item.state !== "Error",
          "low-memory indexing recovery",
        )
        expect(modes.slice(0, 2)).toEqual([false, true])
        expect(status.pipelines?.codeGraph.state).not.toBe("Error")
      },
    })
  })

  test("does not validate the indexing model when indexing is disabled", async () => {
    global.fetch = (() =>
      Promise.resolve(
        new Response(
          JSON.stringify({
            defaultModel: "mistralai/mistral-embed-2312",
            models: [
              { id: "mistralai/mistral-embed-2312", name: "Mistral Embed 2312", dimension: 1024, scoreThreshold: 0.35 },
            ],
            aliases: {},
          }),
        ),
      )) as unknown as typeof global.fetch
    const logger = Log.create({ service: "chipmate-indexing" })
    const warn = spyOn(logger, "warn")
    const key = process.env.CHIPMATE_API_KEY

    const config: Partial<Config.Info> = {
      ...staleChipMate,
      indexing: { ...staleChipMate.indexing, enabled: false, model: "removed/model" },
    }
    await using tmp = await tmpdir({ git: true, config })
    process.env["CHIPMATE_CONFIG_DIR"] = tmp.path
    process.env.CHIPMATE_API_KEY = "chipmate-token"

    try {
      await provideTestInstance({
        directory: tmp.path,
        init: Effect.promise(() => ChipMateIndexing.init()),
        fn: async () => {
          const status = await wait(() => ChipMateIndexing.current(), "Disabled")
          expect(status.state).toBe("Disabled")
          const modelErr = warn.mock.calls.find((call) => IndexingModelError.isInstance(call[1]?.err))?.[1]?.err
          expect(modelErr).toBeUndefined()
        },
      })
    } finally {
      if (key === undefined) delete process.env.CHIPMATE_API_KEY
      else process.env.CHIPMATE_API_KEY = key
      warn.mockRestore()
    }
  })

  test("disabled indexing does not resolve the ChipMate model catalog", async () => {
    const fetchSpy = spyOn(globalThis, "fetch")
    const key = process.env.CHIPMATE_API_KEY

    const config: Partial<Config.Info> = {
      ...staleChipMate,
      indexing: {
        ...staleChipMate.indexing,
        enabled: false,
        model: "removed/model",
        chipmate: { baseUrl: "not a url" },
      },
    }
    await using tmp = await tmpdir({ git: true, config })
    process.env["CHIPMATE_CONFIG_DIR"] = tmp.path
    process.env.CHIPMATE_API_KEY = "chipmate-token"

    try {
      await provideTestInstance({
        directory: tmp.path,
        init: Effect.promise(() => ChipMateIndexing.init()),
        fn: async () => {
          const status = await wait(() => ChipMateIndexing.current(), "Disabled")
          expect(status.state).toBe("Disabled")
          expect(fetchSpy).not.toHaveBeenCalled()
        },
      })
    } finally {
      if (key === undefined) delete process.env.CHIPMATE_API_KEY
      else process.env.CHIPMATE_API_KEY = key
      fetchSpy.mockRestore()
    }
  })

  test("enriches ChipMate provider config from env auth", async () => {
    global.fetch = (() =>
      Promise.resolve(
        new Response(
          JSON.stringify({
            defaultModel: "mistralai/mistral-embed-2312",
            models: [
              { id: "mistralai/mistral-embed-2312", name: "Mistral Embed 2312", dimension: 1024, scoreThreshold: 0.35 },
            ],
            aliases: {},
          }),
        ),
      )) as unknown as typeof global.fetch
    const init = spyOn(CodeIndexManager.prototype, "initialize").mockResolvedValue({ requiresRestart: false })
    const key = process.env.CHIPMATE_API_KEY
    const org = process.env.CHIPMATE_ORG_ID

    await using tmp = await tmpdir({ git: true, config: chipmate })
    process.env["CHIPMATE_CONFIG_DIR"] = tmp.path
    process.env.CHIPMATE_API_KEY = "chipmate-token"
    process.env.CHIPMATE_ORG_ID = "org_123"

    try {
      await provideTestInstance({
        directory: tmp.path,
        init: Effect.promise(() => ChipMateIndexing.init()),
        fn: async () => {
          await called(init)
          expect(init.mock.calls[0]?.[0]).toMatchObject({
            embedderProvider: "chipmate",
            chipmateApiKey: "chipmate-token",
            chipmateOrganizationId: "org_123",
            modelId: "mistralai/mistral-embed-2312",
            modelDimension: 1024,
            searchMinScore: 0.35,
          })
        },
      })
    } finally {
      if (key === undefined) delete process.env.CHIPMATE_API_KEY
      else process.env.CHIPMATE_API_KEY = key
      if (org === undefined) delete process.env.CHIPMATE_ORG_ID
      else process.env.CHIPMATE_ORG_ID = org
      init.mockRestore()
    }
  })

  test("reports an error for an unsupported explicit ChipMate model instead of falling back", async () => {
    global.fetch = (() =>
      Promise.resolve(
        new Response(
          JSON.stringify({
            defaultModel: "mistralai/mistral-embed-2312",
            models: [
              { id: "mistralai/mistral-embed-2312", name: "Mistral Embed 2312", dimension: 1024, scoreThreshold: 0.35 },
            ],
            aliases: {},
          }),
        ),
      )) as unknown as typeof global.fetch
    const logger = Log.create({ service: "chipmate-indexing" })
    const warn = spyOn(logger, "warn")
    const key = process.env.CHIPMATE_API_KEY

    await using tmp = await tmpdir({ git: true, config: staleChipMate })
    process.env["CHIPMATE_CONFIG_DIR"] = tmp.path
    process.env.CHIPMATE_API_KEY = "chipmate-token"

    try {
      await provideTestInstance({
        directory: tmp.path,
        init: Effect.promise(() => ChipMateIndexing.init()),
        fn: async () => {
          const status = await wait(() => ChipMateIndexing.current(), "Error")
          expect(status.state).toBe("Error")
          expect(status.message).toBe('Failed to initialize: Invalid indexing.model "custom/model"')
          expect(await ChipMateIndexing.available()).toBe(false)
          expect(ChipMateIndexing.ready()).toBe(false)
          expect(await ChipMateIndexing.search("unsupported model")).toEqual([])

          const err = warn.mock.calls[0]?.[1]?.err
          expect(err).toBeDefined()
          expect(IndexingModelError.isInstance(err)).toBe(true)
          expect(err.data.model).toBe("custom/model")
        },
      })
    } finally {
      if (key === undefined) delete process.env.CHIPMATE_API_KEY
      else process.env.CHIPMATE_API_KEY = key
      warn.mockRestore()
    }
  })

  test("passes a valid explicit ChipMate model through without error", async () => {
    global.fetch = (() =>
      Promise.resolve(
        new Response(
          JSON.stringify({
            defaultModel: "mistralai/mistral-embed-2312",
            models: [
              { id: "mistralai/mistral-embed-2312", name: "Mistral Embed 2312", dimension: 1024, scoreThreshold: 0.35 },
            ],
            aliases: {},
          }),
        ),
      )) as unknown as typeof global.fetch
    const logger = Log.create({ service: "chipmate-indexing" })
    const warn = spyOn(logger, "warn")
    const init = spyOn(CodeIndexManager.prototype, "initialize").mockResolvedValue({ requiresRestart: false })
    const key = process.env.CHIPMATE_API_KEY

    const config: Partial<Config.Info> = {
      ...staleChipMate,
      indexing: { ...staleChipMate.indexing, model: "mistralai/mistral-embed-2312" },
    }
    await using tmp = await tmpdir({ git: true, config })
    process.env["CHIPMATE_CONFIG_DIR"] = tmp.path
    process.env.CHIPMATE_API_KEY = "chipmate-token"

    try {
      await provideTestInstance({
        directory: tmp.path,
        init: Effect.promise(() => ChipMateIndexing.init()),
        fn: async () => {
          await called(init)
          expect(init.mock.calls[0]?.[0]).toMatchObject({
            embedderProvider: "chipmate",
            modelId: "mistralai/mistral-embed-2312",
            modelDimension: 1024,
            searchMinScore: 0.35,
          })
          const modelErr = warn.mock.calls.find((call) => IndexingModelError.isInstance(call[1]?.err))?.[1]?.err
          expect(modelErr).toBeUndefined()
          expect((await ChipMateIndexing.current()).state).not.toBe("Error")
        },
      })
    } finally {
      if (key === undefined) delete process.env.CHIPMATE_API_KEY
      else process.env.CHIPMATE_API_KEY = key
      init.mockRestore()
      warn.mockRestore()
    }
  })

  test("uses hosted dimensions for supported ChipMate models", async () => {
    global.fetch = (() =>
      Promise.resolve(
        new Response(
          JSON.stringify({
            defaultModel: "mistralai/mistral-embed-2312",
            models: [
              { id: "mistralai/mistral-embed-2312", name: "Mistral Embed 2312", dimension: 1024, scoreThreshold: 0.35 },
              {
                id: "openai/text-embedding-3-small",
                name: "OpenAI Text Embedding 3 Small",
                dimension: 1536,
                scoreThreshold: 0.4,
              },
            ],
            aliases: {},
          }),
        ),
      )) as unknown as typeof global.fetch
    const init = spyOn(CodeIndexManager.prototype, "initialize").mockResolvedValue({ requiresRestart: false })
    const key = process.env.CHIPMATE_API_KEY
    const config: Partial<Config.Info> = {
      ...staleChipMate,
      indexing: {
        ...staleChipMate.indexing,
        model: "openai/text-embedding-3-small",
        dimension: 256,
      },
    }

    await using tmp = await tmpdir({ git: true, config })
    process.env["CHIPMATE_CONFIG_DIR"] = tmp.path
    process.env.CHIPMATE_API_KEY = "chipmate-token"

    try {
      await provideTestInstance({
        directory: tmp.path,
        init: Effect.promise(() => ChipMateIndexing.init()),
        fn: async () => {
          await called(init)
          expect(init.mock.calls[0]?.[0]).toMatchObject({
            embedderProvider: "chipmate",
            modelId: "openai/text-embedding-3-small",
            modelDimension: 1536,
          })
        },
      })
    } finally {
      if (key === undefined) delete process.env.CHIPMATE_API_KEY
      else process.env.CHIPMATE_API_KEY = key
      init.mockRestore()
    }
  })

  test("leaves ChipMate model metadata unset when the hosted catalog is unavailable", async () => {
    global.fetch = (() => Promise.resolve(new Response(undefined, { status: 500 }))) as unknown as typeof global.fetch
    const init = spyOn(CodeIndexManager.prototype, "initialize").mockResolvedValue({ requiresRestart: false })
    const key = process.env.CHIPMATE_API_KEY

    await using tmp = await tmpdir({ git: true, config: staleChipMate })
    process.env["CHIPMATE_CONFIG_DIR"] = tmp.path
    process.env.CHIPMATE_API_KEY = "chipmate-token"

    try {
      await provideTestInstance({
        directory: tmp.path,
        init: Effect.promise(() => ChipMateIndexing.init()),
        fn: async () => {
          await called(init)
          expect(init.mock.calls[0]?.[0]).toMatchObject({
            embedderProvider: "chipmate",
            modelId: undefined,
            modelDimension: undefined,
            searchMinScore: undefined,
          })
        },
      })
    } finally {
      if (key === undefined) delete process.env.CHIPMATE_API_KEY
      else process.env.CHIPMATE_API_KEY = key
      init.mockRestore()
    }
  })

  test("does not default to ChipMate when an existing provider config is present", async () => {
    const init = spyOn(CodeIndexManager.prototype, "initialize").mockResolvedValue({ requiresRestart: false })
    const key = process.env.CHIPMATE_API_KEY

    await using tmp = await tmpdir({ git: true, config: implicitOpenAi })
    process.env["CHIPMATE_CONFIG_DIR"] = tmp.path
    process.env.CHIPMATE_API_KEY = "chipmate-token"

    try {
      await provideTestInstance({
        directory: tmp.path,
        init: Effect.promise(() => ChipMateIndexing.init()),
        fn: async () => {
          await called(init)
          expect(init.mock.calls[0]?.[0]).toMatchObject({
            embedderProvider: "openai",
            openAiKey: "openai-token",
          })
        },
      })
    } finally {
      if (key === undefined) delete process.env.CHIPMATE_API_KEY
      else process.env.CHIPMATE_API_KEY = key
      init.mockRestore()
    }
  })

  test("honors an explicit environment kill switch and reports its reason", async () => {
    await using tmp = await tmpdir({ git: true, config: cfg })
    process.env["CHIPMATE_CONFIG_DIR"] = tmp.path
    process.env["CHIPMATE_DISABLE_CODEBASE_INDEXING"] = "maintenance-window"
    const init = spyOn(CodeIndexManager.prototype, "initialize")

    try {
      await provideTestInstance({
        directory: tmp.path,
        init: Effect.promise(() => ChipMateIndexing.init()),
        fn: async () => {
          const status = await wait(() => ChipMateIndexing.current(), "Disabled")

          expect(status).toMatchObject({
            state: "Disabled",
            message: "Codebase indexing is disabled by CHIPMATE_DISABLE_CODEBASE_INDEXING (reason: maintenance-window).",
          })
          expect(await ChipMateIndexing.available()).toBe(false)
          expect(ChipMateIndexing.ready()).toBe(false)
          expect(await ChipMateIndexing.search("environment disabled")).toEqual([])
          expect(init).not.toHaveBeenCalled()
        },
      })
    } finally {
      init.mockRestore()
    }
  })
})
