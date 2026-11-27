import { afterEach, describe, expect, spyOn, test } from "bun:test"
import * as fs from "node:fs/promises"
import path from "path"
import { Global } from "@opencode-ai/core/global"
import { Flock } from "@opencode-ai/core/util/flock"
import { Permission } from "../../src/permission"
import { GlobalBus } from "../../src/bus/global"
import { Server } from "../../src/server/server"
import { registerDisposer } from "../../src/effect/instance-registry"
import * as Log from "@opencode-ai/core/util/log"
import { resetDatabase } from "../fixture/db"
import { disposeAllInstances, tmpdir } from "../fixture/fixture"

void Log.init({ print: false })

const root = Global.Path.config

function app() {
  return Server.Default().app
}

async function update(target: ReturnType<typeof app>, provider: "chipmate" | "openrouter") {
  return target.request("/global/config", {
    method: "PATCH",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ indexing: { provider }, model: `${provider}/test` }),
  })
}

async function provider(target: ReturnType<typeof app>, directory: string) {
  const response = await target.request("/config", { headers: { "x-chipmate-directory": directory } })
  return (await response.json()).indexing?.provider as string | undefined
}

async function config(dir: string, value: object) {
  await Bun.write(path.join(dir, "chipmate.json"), JSON.stringify(value))
}

async function edit(target: ReturnType<typeof app>, directory: string) {
  const response = await target.request("/config", { headers: { "x-chipmate-directory": directory } })
  const body = (await response.json()) as { permission?: unknown }
  return Permission.evaluate(
    "edit",
    "*",
    Permission.fromConfig((body.permission ?? {}) as Parameters<typeof Permission.fromConfig>[0]),
  ).action
}

afterEach(async () => {
  ;(Global.Path as { config: string }).config = root
  await disposeAllInstances()
  await resetDatabase()
})

describe("global config refresh", () => {
  test("并发保存的本进程请求只由队首竞争全局文件锁", async () => {
    await using global = await tmpdir()
    ;(Global.Path as { config: string }).config = global.path
    await config(global.path, { provider: {} })
    const target = app()
    const acquire = Flock.acquire
    let waiting = 0
    let peak = 0
    let count = 0
    const observe = spyOn(Flock, "acquire").mockImplementation(async (key, options) => {
      if (key !== `config:global:${global.path}`) return acquire(key, options)
      count++
      peak = Math.max(peak, ++waiting)
      try {
        return await acquire(key, options)
      } finally {
        waiting--
      }
    })
    try {
      const ids = ["one", "two", "three", "four", "five", "six"]
      const responses = await Promise.all(ids.map((id) => target.request("/global/provider", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ operation: id, providerID: id, config: { provider: { [id]: { name: id, options: { baseURL: "http://127.0.0.1:10000" } } } },
          enable: false, credential: { mode: "preserve" } }),
      })))
      expect(responses.map((r) => r.status)).toEqual(ids.map(() => 200))
      const disk = await Bun.file(path.join(global.path, "chipmate.json")).json()
      expect(Object.keys(disk.provider).sort()).toEqual(ids.sort())
      expect(count).toBeGreaterThanOrEqual(ids.length)
      expect(peak).toBe(1)
    } finally {
      observe.mockRestore()
    }
  })

  test("提供商改名只写名称并且不释放在途实例，其他变更拒绝使用这个入口", async () => {
    await using config = await tmpdir()
    await using workspace = await tmpdir({ config: { formatter: false, lsp: false } })
    ;(Global.Path as { config: string }).config = config.path
    const file = path.join(config.path, "chipmate.jsonc")
    await fs.writeFile(file, JSON.stringify({ provider: { test: { name: "原名", options: { baseURL: "http://127.0.0.1:10000" } } } }))
    const target = app()
    const request = (value: object) => target.request("/global/config", {
      method: "PATCH",
      headers: { "content-type": "application/json", "x-chipmate-provider-label": "1" },
      body: JSON.stringify(value),
    })
    await provider(target, workspace.path)
    let disposals = 0
    const unregister = registerDisposer(async (directory) => { if (directory === workspace.path) disposals++ })
    try {
      expect((await request({ provider: { test: { name: "新名称" } } })).status).toBe(200)
      expect((await request({ provider: { test: { name: "错误名称", options: { baseURL: "http://127.0.0.1:10001" } } } })).status).toBe(400)
      expect(disposals).toBe(0)
      expect((await Bun.file(file).json()).provider.test).toEqual({
        name: "新名称", options: { baseURL: "http://127.0.0.1:10000" },
      })
    } finally {
      unregister()
    }
  })

  test.each(["json", "jsonc"])("配置 %s 部分写入失败后保留旧文件和权限", async (format) => {
    await using config = await tmpdir()
    ;(Global.Path as { config: string }).config = config.path
    const file = path.join(config.path, `chipmate.${format}`)
    const before = `${format === "jsonc" ? "// 保留注释\n" : ""}{ "model": "openrouter/test" }\n`
    await fs.writeFile(file, before, { mode: 0o640 })
    const target = app()
    const write = fs.writeFile
    let partial = false
    const failure = spyOn(fs, "writeFile").mockImplementation(async (target, content, options) => {
      if (typeof target !== "string" || !target.startsWith(file)) return write(target, content, options)
      partial = true
      await write(target, "{", options)
      throw Object.assign(new Error("测试部分写入"), { code: "ENOSPC" })
    })
    try {
      expect((await update(target, "chipmate")).status).toBe(500)
      expect(partial).toBe(true)
      expect(await fs.readFile(file, "utf8")).toBe(before)
      expect((await fs.readdir(config.path)).filter((name) => name.endsWith(".tmp"))).toEqual([])
    } finally {
      failure.mockRestore()
    }
    expect((await update(target, "chipmate")).status).toBe(200)
    const contents = await fs.readFile(file, "utf8")
    expect(contents).toContain("chipmate/test")
    if (format === "jsonc") expect(contents).toContain("// 保留注释")
    if (process.platform !== "win32") expect((await fs.stat(file)).mode & 0o777).toBe(0o640)
  })

  test("update reloads existing instance before responding", async () => {
    await using config = await tmpdir()
    await using workspace = await tmpdir({ config: { formatter: false, lsp: false } })
    ;(Global.Path as { config: string }).config = config.path
    await disposeAllInstances()
    const target = app()

    expect((await update(target, "openrouter")).status).toBe(200)
    expect(await provider(target, workspace.path)).toBe("openrouter")

    const started = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const unregister = registerDisposer(async (directory) => {
      if (directory !== workspace.path) return
      started.resolve()
      await release.promise
    })
    try {
      const pending = update(target, "chipmate")
      await started.promise
      const early = await Promise.race([pending.then(() => true), Bun.sleep(10).then(() => false)])
      expect(early).toBe(false)
      release.resolve()
      expect((await pending).status).toBe(200)
      expect(await provider(target, workspace.path)).toBe("chipmate")
    } finally {
      release.resolve()
      unregister()
    }
  })

  test("update ignores disposal notification failures", async () => {
    await using config = await tmpdir()
    ;(Global.Path as { config: string }).config = config.path
    await disposeAllInstances()
    const target = app()
    const listener = () => {
      throw new Error("listener failed")
    }
    GlobalBus.on("event", listener)
    try {
      expect((await update(target, "chipmate")).status).toBe(200)
    } finally {
      GlobalBus.off("event", listener)
    }
  })

  test("detects external global config edits", async () => {
    await using global = await tmpdir()
    await using workspace = await tmpdir({ config: { formatter: false, lsp: false } })
    ;(Global.Path as { config: string }).config = global.path
    await config(global.path, { permission: { edit: "ask" } })
    await disposeAllInstances()
    const target = app()

    expect(await edit(target, workspace.path)).toBe("ask")

    await config(global.path, { permission: { edit: { "*": "allow" } } })

    expect(await edit(target, workspace.path)).toBe("allow")
  })
})
