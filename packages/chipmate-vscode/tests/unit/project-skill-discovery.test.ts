import { expect, test } from "bun:test"
import { createHash, randomUUID } from "node:crypto"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { createCanonicalArchive } from "@chipmate/skill-spec"
import { editorAccount } from "@opencode-ai/core/chipmate/editor-service"
import { createChipMateClient, type Part } from "@chipmate/sdk/v2/client"
import { MarketplaceService } from "../../src/services/marketplace"
import {
  activateMarketplaceSkills,
  installMarketplaceItem,
  removeMarketplaceItem,
  type MarketplaceActionContext,
} from "../../src/services/marketplace/actions"
import { MarketplaceInstaller, type MarketplaceInstallerOptions } from "../../src/services/marketplace/installer"
import { MarketplacePaths } from "../../src/services/marketplace/paths"
import type { SkillMarketplaceItem } from "../../src/services/marketplace/types"
import { reply } from "../../../opencode/test/lib/llm-server"
import { testProviderConfig } from "../../../opencode/test/lib/test-provider"

const cli = path.resolve(import.meta.dir, "../../../opencode")
const model = { providerID: "test", modelID: "test-model" }
const server = "http://127.0.0.1"

function markdown(id: string, body: string) {
  return `---\nname: ${id}\ndescription: 项目 Skill 回归测试\n---\n\n# ${body}\n请通过本次工具调用确认所加载正文和路径都来自正确的版本。\n`
}

function archive(id: string, body: string, revision: number) {
  const bytes = createCanonicalArchive(id, [
    { path: "SKILL.md", data: Buffer.from(markdown(id, body)) },
    { path: "skill.json", data: Buffer.from(JSON.stringify({ id, category: "general", tags: [] })) },
  ])
  return {
    id,
    revision,
    sha256: createHash("sha256").update(bytes).digest("hex"),
    url: `data:application/gzip;base64,${bytes.toString("base64")}`,
  }
}

function fixtureModel() {
  let toolRequests = 0
  let signal = ""
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const input = (await request.json()) as {
        messages: { role: string; content: string | { type: string; text?: string }[] }[]
        tools?: unknown[]
      }
      const index = input.messages.findLastIndex((item) => item.role === "user")
      const content = input.messages[index]?.content
      const prompt = Array.isArray(content) ? content.map((item) => item.text ?? "").join("") : content
      const after = input.messages.slice(index + 1)
      const match =
        input.tools?.length &&
        !after.some((item) => item.role === "tool" || item.role === "assistant") &&
        /调用 Skill ([a-z0-9-]+)/u.exec(prompt ?? "")
      if (input.tools?.length)
        signal = JSON.stringify({
          prompt: prompt?.slice(0, 350),
          roles: after.map((item) => item.role),
          tools: input.tools.length,
        })
      const response = match ? reply().tool("skill", { name: match[1] }) : reply().text("测试结束").stop()
      if (match) toolRequests++
      const item = response.item()
      if (item.type !== "sse") throw new Error("测试模型应返回流式结果")
      const stream = [...item.head, ...item.tail].map((line) => `data: ${JSON.stringify(line)}\n\n`).join("")
      return new Response(stream + "data: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } })
    },
  })
  return { server, requests: () => toolRequests, signal: () => signal }
}

async function listen(proc: ReturnType<typeof startBackend>) {
  const reader = proc.stdout.getReader()
  const decoder = new TextDecoder()
  let text = ""
  while (true) {
    const chunk = await reader.read()
    if (chunk.done) throw new Error("共享测试后端未启动")
    text += decoder.decode(chunk.value, { stream: true })
    const address = /chipmate server listening on (http:\/\/\S+)/.exec(text)
    if (address) {
      reader.releaseLock()
      return address[1]
    }
  }
}

function startBackend(root: string, storage: string, password: string, url: URL, live: boolean) {
  const bundle = process.env.CHIPMATE_TEST_CLI_PATH
  const binary = process.env.CHIPMATE_TEST_CLI_BINARY
  const injection = path.resolve(import.meta.dir, "../fixtures/skill-slow-directory.ts")
  const command = binary
    ? [binary]
    : [process.execPath, "run", "--conditions=node", injection, path.resolve(cli, bundle ?? "src/index.ts")]
  const listener = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() })
  const port = listener.port
  listener.stop(true)
  return Bun.spawn([...command, "serve", "--hostname", "127.0.0.1", "--port", String(port)], {
    cwd: cli,
    env: {
      PATH: process.env.PATH,
      SystemRoot: process.env.SystemRoot,
      TEMP: root,
      TMPDIR: root,
      XDG_CONFIG_HOME: path.join(root, "config"),
      XDG_CACHE_HOME: path.join(root, "cache"),
      XDG_DATA_HOME: path.join(root, "data"),
      XDG_STATE_HOME: path.join(root, "state"),
      CHIPMATE_TEST_HOME: root,
      CHIPMATE_PRODUCT_PROFILE: "chipmate-v2",
      CHIPMATE_CLIENT: "vscode",
      CHIPMATE_PURE: "1",
      CHIPMATE_DISABLE_DEFAULT_PLUGINS: "1",
      CHIPMATE_DISABLE_AUTOUPDATE: "1",
      CHIPMATE_DISABLE_MODELS_FETCH: "1",
      CHIPMATE_RIPGREP_PATH: process.env.CHIPMATE_RIPGREP_PATH,
      CHIPMATE_EXPERIMENTAL_DISABLE_FILEWATCHER: "1",
      CHIPMATE_CONFIG_CONTENT: JSON.stringify({
        ...testProviderConfig(new URL("/v1", url).href),
        experimental: { agent_requirements: true },
        agent: {
          "skill-test": { mode: "primary", description: "测试 Skill 依赖", requirements: { skills: ["market-posix"] } },
          "openspec-test": {
            mode: "primary",
            description: "测试手动复制的依赖",
            requirements: { skills: ["openspec-propose"] },
          },
        },
      }),
      CHIPMATE_SERVER_PASSWORD: password,
      CHIPMATE_SERVER_USERNAME: "chipmate",
      CHIPMATE_VSCODE_GLOBAL_STORAGE: storage,
      CHIPMATE_STORAGE_ROOT: path.join(root, "backend"),
      CHIPMATE_SHARED_EDITOR: "1",
      CHIPMATE_PROJECT_SKILL_AUTO_DISCOVERY: live ? "1" : "0",
      CHIPMATE_SHARED_EDITOR_DIRECTORY: path.join(root, "shared-editor"),
      CHIPMATE_SHARED_EDITOR_SCOPE: "test",
      CHIPMATE_SHARED_EDITOR_ACCOUNT: editorAccount(server, "test"),
    },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  })
}

async function exerciseInterruptedInstall(input: {
  b: string
  storage: string
  name: string
  target: string
  load: (name: string) => Promise<Extract<Part, { type: "tool" }>>
  loaded: (pending: Promise<Extract<Part, { type: "tool" }>>, name: string, body: string, dir: string) => Promise<void>
}) {
  const { b, storage, name, target, loaded, load } = input
  async function interrupt() {
    const dir = path.resolve(cli, "../chipmate-vscode")
    const preload = process.env.CHIPMATE_TEST_VSCODE_PRELOAD ?? path.join(dir, "tests/setup/vscode-mock.ts")
    const writer =
      process.env.CHIPMATE_TEST_SKILL_WRITER ?? path.join(dir, "tests/fixtures/skill-interrupted-writer.ts")
    const child = Bun.spawn([process.execPath, "run", "--preload", preload, writer], {
      cwd: dir,
      env: {
        PATH: process.env.PATH,
        CHIPMATE_TEST_SKILL_PROFILE: storage,
        CHIPMATE_TEST_SKILL_PROJECT: b,
        CHIPMATE_TEST_SKILL_ARCHIVE: JSON.stringify(archive(name, "中断的项目版本", 2)),
      },
      stdout: "pipe",
      stderr: "pipe",
    })
    const errors = new Response(child.stderr).text()
    try {
      const text = new TextDecoder().decode((await child.stdout.getReader().read()).value)
      expect(text, text ? undefined : (await errors).slice(-1_000)).toContain("已移走旧版")
      expect(await fs.lstat(target).catch(() => undefined)).toBeUndefined()
    } finally {
      child.kill("SIGKILL")
      await child.exited
    }
  }

  await interrupt()
  await loaded(load(name), name, "项目旧版", target)

  await interrupt()
  const manifest = path.join(target, "SKILL.md")
  const edited = markdown(name, "中断后用户手工修改")
  await fs.mkdir(target)
  await fs.writeFile(manifest, edited)
  const unsafe = await load(name)
  expect(unsafe.state.status).toBe("error")
  expect(JSON.stringify(unsafe.state)).toContain("待恢复")
  expect(await fs.readFile(manifest, "utf8")).toBe(edited)
  await fs.rm(target, { recursive: true })
  await loaded(load(name), name, "项目旧版", target)

  const broken = new MarketplaceInstaller(new MarketplacePaths(path.join(storage, "config")), {
    rename: async (from, to) => {
      const leaf = path.basename(from)
      if (leaf.startsWith(".staging-") || leaf.startsWith(".backup-")) throw new Error("注入写入和回滚失败")
      await fs.rename(from, to)
    },
  })
  const failure = await broken.installVerifiedSkill(archive(name, "写入失败的版本", 2), "project", b)
  expect(failure.success).toBe(false)
  expect(failure.error).toContain("待恢复")
  await loaded(load(name), name, "项目旧版", target)
}

async function expectAsyncRequirementError(
  client: ReturnType<typeof createChipMateClient>,
  directory: string,
  sessionID: string,
  name: string,
) {
  const controller = new AbortController()
  const timeout = setTimeout(() => controller.abort(), 5_000)
  try {
    const { stream } = await client.global.event({ signal: controller.signal, sseMaxRetryAttempts: 1 })
    const reader = stream[Symbol.asyncIterator]()
    const first = await reader.next()
    expect(first.done).toBe(false)
    const accepted = await client.session.promptAsync({
      directory,
      sessionID,
      agent: "skill-test",
      model,
      parts: [{ type: "text", text: "异步发送检查 Skill 依赖" }],
    })
    expect(accepted.response.status).toBe(204)
    for (let next = await reader.next(); !next.done; next = await reader.next()) {
      const event = next.value.payload
      if (event.type !== "session.error" || event.properties.sessionID !== sessionID) continue
      expect(event.properties.error?.name).toBe("AgentRequirementError")
      expect(JSON.stringify(event.properties.error)).toContain(name)
      return
    }
    throw new Error("异步请求没有返回带 Skill 名称的会话错误")
  } finally {
    clearTimeout(timeout)
    controller.abort()
  }
}

async function verifyUnreadableAndCleanup(input: {
  b: string
  paths: MarketplacePaths
  client: ReturnType<typeof createChipMateClient>
  name: string
  target: string
  load: (name: string) => Promise<Extract<Part, { type: "tool" }>>
  loaded: (pending: Promise<Extract<Part, { type: "tool" }>>, name: string, body: string, dir: string) => Promise<void>
}) {
  const { b, paths, client, name, target, loaded, load } = input
  if (process.getuid?.() === 0) return
  const sibling = path.join(b, ".chipmate-v2", ".skill-install-transactions")
  await fs.mkdir(sibling, { recursive: true })
  await fs.chmod(sibling, 0)
  try {
    await expect(fs.readdir(sibling)).rejects.toMatchObject({ code: "EACCES" })
    await client.chipmate.refreshSkills({ directory: b, scope: "project" }, { throwOnError: true })
    await loaded(load(name), name, "项目新版", target)
  } finally {
    await fs.chmod(sibling, 0o700)
  }

  const base = paths.skillsDir("project", b)
  const originalMode = (await fs.stat(base)).mode & 0o777
  const installer = new MarketplaceInstaller(paths, {
    rename: async (from, to) => {
      await fs.rename(from, to)
      if (to === target && path.basename(from).startsWith(".staging-")) await fs.chmod(base, 0o555)
    },
  })
  try {
    const result = await installer.installVerifiedSkill(archive(name, "清理失败后仍已提交", 4), "project", b)
    expect(result.success, result.error).toBe(true)
    expect((await fs.readdir(base)).some((file) => file.startsWith(".backup-" + name))).toBe(true)
    await loaded(load(name), name, "清理失败后仍已提交", target)
  } finally {
    await fs.chmod(base, originalMode)
  }
}

async function exerciseSharedBackend(live: boolean) {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "chipmate-project-skill-")))
  const storage = path.join(root, "profile")
  const a = path.join(root, "project-a")
  const b = path.join(root, "project-b")
  await Promise.all([a, b, storage].map((dir) => fs.mkdir(dir)))
  const fixture = fixtureModel()
  using _model = fixture.server
  const password = randomUUID()
  const proc = startBackend(root, storage, password, fixture.server.url, live)
  const stderr = new Response(proc.stderr).text()
  const deadline = setTimeout(() => proc.kill(), 75_000)
  try {
    const baseUrl = await listen(proc)
    const headers = { authorization: `Basic ${Buffer.from(`chipmate:${password}`).toString("base64")}` }
    const control = await Bun.file(path.join(root, "shared-editor", "control.json")).json()
    expect(control.pid).toBe(proc.pid)
    const windows = new Map([
      [a, randomUUID()],
      [b, randomUUID()],
    ])
    for (const id of windows.values()) {
      const attached = await fetch(new URL("/attach", control.url), {
        method: "POST",
        headers: { ...headers, "content-type": "application/json" },
        body: JSON.stringify({
          id,
          pid: process.pid,
          credentials: {
            server,
            userId: "test",
            token: "fixture",
            generation: 1,
            expiresAt: Date.now() + 120_000,
            renewalId: "1".repeat(64),
          },
        }),
      })
      expect(attached.status).toBe(200)
    }
    const connect = (directory: string) =>
      createChipMateClient({
        baseUrl,
        directory,
        headers: { ...headers, "x-chipmate-client-id": windows.get(directory)! },
      })
    const first = connect(a)
    const client = connect(b)
    const health = new URL("/skill", baseUrl)
    health.searchParams.set("directory", b)
    expect((await fetch(health, { headers })).status).toBe(200)
    const paths = new MarketplacePaths(path.join(storage, "config"))
    const action = { connection: { getClientAsync: async (dir: string) => connect(dir) } } as MarketplaceActionContext
    const opts = { throwOnError: true } as const
    const agentPrompt = () =>
      client.session.prompt({
        directory: b,
        sessionID: session,
        agent: "skill-test",
        model,
        parts: [{ type: "text", text: "检查 Agent 的 Skill 依赖" }],
      })
    const agentStatus = () => client.chipmate.agentRequirements({ directory: b, agent: "skill-test" }, opts)
    const session = (await client.session.create({ directory: b, title: "项目 B 原会话" }, opts)).data.id
    const list = () => client.app.skills({ directory: b }, opts).then(({ data }) => data)
    if (live && !process.env.CHIPMATE_TEST_CLI_BINARY) {
      const installer = new MarketplaceInstaller(paths)
      const installed = await installer.installVerifiedSkill(archive("market-posix", "全局空闲版本", 1), "global")
      expect(installed.success, installed.error).toBe(true)
      await client.chipmate.refreshSkills({ directory: b, scope: "global" }, opts)
      const delay = path.join(storage, "delay-skill-directory")
      await fs.writeFile(delay, "让下一次枚举变慢")
      const pending = client.app.skills({ directory: b })
      const deadline = performance.now() + 10_000
      while (!(await Bun.file(delay + ".started").exists()) && performance.now() < deadline) await Bun.sleep(10)
      expect(await Bun.file(delay + ".started").exists()).toBe(true)
      const response = await agentPrompt()
      expect(response.response.status).toBe(200)
      expect(response.data?.parts).toEqual(
        expect.arrayContaining([expect.objectContaining({ type: "text", text: "测试结束" })]),
      )
      expect((await pending).response.status).toBe(200)
      expect((await list()).some((item) => item.name === "market-posix")).toBe(true)
      expect((await list()).some((item) => item.name === "market-posix")).toBe(true)
      expect((await first.app.skills({ directory: a })).response.status).toBe(200)
      const location = installed.filePath!
      expect((await installer.removeSkill({ id: "market-posix" }, "global", undefined, location)).success).toBe(true)
    }
    const seen = new Set<string>()
    const load = async (name: string, agent = "code") => {
      const answer = await client.session.prompt(
        {
          sessionID: session,
          directory: b,
          model,
          agent,
          parts: [{ type: "text", text: `调用 Skill ${name}` }],
        },
        opts,
      )
      const part = answer.data.parts.find((part) => part.type === "tool" && part.tool === "skill")
      if (part) {
        seen.add(part.id)
        return part
      }
      const history = (await client.session.messages({ sessionID: session, directory: b }, opts)).data
      const found = history
        .flatMap(({ parts }) => parts)
        .findLast(
          (item): item is Extract<Part, { type: "tool" }> =>
            item.type === "tool" && item.tool === "skill" && item.state.input?.name === name && !seen.has(item.id),
        )
      if (!found)
        throw new Error(
          `未产生 Skill 调用。${fixture.signal()}。最近消息：${JSON.stringify(answer.data).slice(0, 1_200)}`,
        )
      seen.add(found.id)
      return found
    }
    const loaded = async (pending: ReturnType<typeof load>, name: string, body: string, location: string) => {
      const part = await pending
      if (part?.state.status !== "completed") throw new Error(JSON.stringify(part?.state))
      expect(part.state.title).toBe(`Loaded skill: ${name}`)
      expect(part.state.output).toContain(`# ${body}\n`)
      expect(part.state.metadata?.dir).toBe(location)
    }

    if (!live) {
      const id = "openspec-propose"
      const target = path.join(paths.skillsDir("project", b), id)
      const market = new MarketplaceService(path.join(storage, "config"))
      const actionContext = { ...action, marketplace: market }
      const item = (name: string, body: string, revision: number): SkillMarketplaceItem => {
        const pkg = archive(name, body, revision)
        return {
          id: name,
          name,
          displayName: name,
          description: body,
          category: "general",
          displayCategory: "通用",
          type: "skill",
          content: pkg.url,
          revision,
          sha256: pkg.sha256,
          origin: "market",
        }
      }
      const global = await installMarketplaceItem(
        actionContext,
        item(id, "同名全局正文", 1),
        { target: "global" },
        b,
        b,
      )
      expect(global.success, global.error).toBe(true)
      const firstItem = await installMarketplaceItem(
        actionContext,
        item(id, "恢复后的项目第一版", 1),
        { target: "project" },
        b,
        b,
      )
      expect(firstItem.success, firstItem.error).toBe(true)
      await loaded(load(id), id, "恢复后的项目第一版", target)
      const card = await market.skillInstance("project:" + id, b)
      if (!card) throw new Error("市场必须能找到已安装的项目版本")
      const paused = Promise.withResolvers<void>()
      const resume = Promise.withResolvers<void>()
      // 触发 POSIX 项目目录暂时移走，同时保留真实的市场动作和刷新。
      const updater = new MarketplaceInstaller(paths, {
        platform: "linux",
        rename: async (from, to) => {
          if (path.basename(from).startsWith(".staging-")) throw new Error("注入新版发布失败")
          await fs.rename(from, to)
          if (from === target) {
            paused.resolve()
            await resume.promise
          }
        },
      })
      const failingMarket = new MarketplaceService(path.join(storage, "config"))
      Object.assign(failingMarket, { installer: updater })
      const failed = installMarketplaceItem(
        { ...action, marketplace: failingMarket },
        {
          ...item(id, "不会提交的项目第二版", 2),
          instanceId: card.instanceId,
          localScope: "project",
          localSha256: card.sha256,
          localWriteToken: card.writeToken,
        },
        { target: "project" },
        b,
        b,
      )
      try {
        await Promise.race([
          paused.promise,
          failed.then((result) => {
            throw new Error("升级未到达备份阶段 " + result.error)
          }),
        ])
        await expect(fs.stat(target)).rejects.toHaveProperty("code", "ENOENT")
        const other = await installMarketplaceItem(
          actionContext,
          item("another-skill", "另一张市场卡片", 1),
          { target: "project" },
          b,
          b,
        )
        expect(other.success, other.error).toBe(true)
      } finally {
        resume.resolve()
      }
      expect((await failed).error).toContain("注入新版发布失败")
      expect(await fs.readFile(path.join(target, "SKILL.md"), "utf8")).toContain("恢复后的项目第一版")
      await loaded(load(id), id, "恢复后的项目第一版", target)
      await loaded(load(id), id, "恢复后的项目第一版", target)
      const restored = await market.skillInstance("project:" + id, b)
      if (!restored) throw new Error("市场必须能找到回滚后的项目版本")
      const removed = await removeMarketplaceItem(
        actionContext,
        {
          ...item(id, "恢复后的项目第一版", 1),
          instanceId: restored.instanceId,
          localScope: "project",
          localSha256: restored.sha256,
          localWriteToken: restored.writeToken,
        },
        "project",
        b,
        b,
      )
      expect(removed.success, removed.error).toBe(true)
      await expect(fs.stat(target)).rejects.toHaveProperty("code", "ENOENT")
      await loaded(load(id), id, "同名全局正文", path.join(paths.skillsDir("global"), id))
      return
    }

    for (const platform of [process.platform, ...(process.platform === "win32" ? [] : ["win32" as const])]) {
      const name = platform === "win32" ? "market-windows" : "market-posix"
      const global = path.join(paths.skillsDir("global"), name)
      const target = path.join(paths.skillsDir("project", b), name)
      const standard = new MarketplaceInstaller(paths, { platform })
      const install = async (
        installer: MarketplaceInstaller,
        scope: "project" | "global",
        body: string,
        revision: number,
      ) => {
        const result = await installer.installVerifiedSkill(archive(name, body, revision), scope, b)
        expect(result.success, result.error).toBe(true)
        expect((await activateMarketplaceSkills(action, scope, b, [name], { [name]: result.filePath! })).status).toBe(
          "ready",
        )
      }
      await install(standard, "global", "同名全局正文", 1)
      await install(standard, "project", "项目旧版", 1)
      if (platform !== "win32") await exerciseInterruptedInstall({ b, storage, loaded, load, name, target })

      for (const rollback of [false, true]) {
        const call: { pending?: ReturnType<typeof load> } = {}
        async function duringWrite() {
          await client.chipmate.refreshSkills({ directory: b, scope: "project" }, opts)
          const visible = await list()
          expect(visible.find((item) => item.name === name)).toBeUndefined()
          expect(visible.some((item) => item.name === "grill-me")).toBe(true)
          const unrelated = await load("grill-me")
          expect(unrelated.state.status).toBe("completed")
          if (rollback && platform !== "win32") {
            const status = (await agentStatus()).data
            expect(status.skills[0]).toMatchObject({ status: "error", reason: "updating" })
            const waiting = await agentPrompt()
            expect(waiting.response.status).toBe(409)
            expect(JSON.stringify(waiting.error)).toContain(name)
            await expectAsyncRequirementError(client, b, session, name)
          }
          if (rollback) {
            const result = await load(name)
            expect(result?.state.status).toBe("error")
            expect(JSON.stringify(result?.state)).toContain("正在更新")
            return
          }
          const requests = fixture.requests()
          call.pending = load(name)
          for (let attempt = 0; attempt < 100; attempt++) {
            const history = (await client.session.messages({ sessionID: session, directory: b }, opts)).data
            if (
              history.some(({ parts }) =>
                parts.some((part) => part.type === "tool" && part.tool === "skill" && part.state.status === "running"),
              )
            ) {
              expect(fixture.requests()).toBe(requests + 1)
              return
            }
            await Bun.sleep(10)
          }
          throw new Error("在升级提交前未观测到正在等待的 Skill 调用")
        }
        const hooks: MarketplaceInstallerOptions =
          platform === "win32"
            ? {
                platform,
                onTransactionPhase: async (phase) => {
                  if (phase === "copying") {
                    await duringWrite()
                    if (rollback) throw new Error("注入更新失败，验证旧版回滚")
                  }
                },
              }
            : {
                platform,
                rename: async (from, to) => {
                  if (rollback && path.basename(from).startsWith(".staging-"))
                    throw new Error("注入更新失败，验证旧版回滚")
                  await fs.rename(from, to)
                  if (path.basename(to).startsWith(".backup-")) await duringWrite()
                },
              }
        const installer = new MarketplaceInstaller(paths, hooks)
        if (rollback) {
          const failed = await installer.installVerifiedSkill(archive(name, "不应加载的版本", 3), "project", b)
          expect(failed.success).toBe(false)
          expect(failed.error).toContain("注入更新失败")
        } else {
          await install(installer, "project", "项目新版", 2)
          expect(call.pending).toBeDefined()
          await loaded(call.pending!, name, "项目新版", target)
        }
        await loaded(load(name), name, "项目新版", target)
      }
      if (platform !== "win32") {
        expect((await agentPrompt()).response.status).toBe(200)
        await verifyUnreadableAndCleanup({ b, paths, client, name, target, loaded, load })
      }
      expect(
        (await standard.removeSkill({ id: name, type: "skill" }, "project", b, path.join(target, "SKILL.md"))).success,
      ).toBe(true)
      await client.chipmate.refreshSkills({ directory: b, scope: "project" }, opts)
      await loaded(load(name), name, "同名全局正文", global)
    }

    expect((await list()).some((item) => item.name === "openspec-propose")).toBe(false)
    await first.app.skills({ directory: a }, opts)
    const missing = await client.chipmate.agentRequirements({ directory: b, agent: "openspec-test" }, opts)
    expect(missing.data.skills).toContainEqual({ name: "openspec-propose", status: "missing" })
    const manual = path.join(paths.skillsDir("project", b), "openspec-propose")
    const file = path.join(manual, "SKILL.md")
    await fs.mkdir(manual, { recursive: true })
    expect((await list()).some((item) => item.name === "openspec-propose")).toBe(false)
    await fs.writeFile(file, markdown("openspec-propose", "手动放入"))
    await loaded(load("openspec-propose", "openspec-test"), "openspec-propose", "手动放入", manual)
    expect((await list()).find((item) => item.name === "openspec-propose")?.location).toBe(file)
    expect((await first.app.skills({ directory: a }, opts)).data.some((item) => item.name === "openspec-propose")).toBe(
      false,
    )
    await fs.writeFile(file, markdown("openspec-propose", "修改后的正文") + "\n{file:./steps.md}\n")
    const incomplete = await load("openspec-propose")
    expect(incomplete.state.status).toBe("error")
    expect(JSON.stringify(incomplete.state)).toContain("文件未齐")
    await fs.writeFile(path.join(manual, "steps.md"), "补齐的项目步骤")
    const included = await load("openspec-propose")
    expect(included.state.status).toBe("completed")
    expect(JSON.stringify(included.state)).toContain("补齐的项目步骤")
    await fs.writeFile(path.join(manual, "steps.md"), "重新编辑的项目步骤")
    expect(JSON.stringify((await load("openspec-propose")).state)).toContain("重新编辑的项目步骤")
    await fs.writeFile(path.join(manual, "skill.json"), JSON.stringify({ id: "wrong-id" }))
    expect((await list()).some((item) => item.name === "openspec-propose")).toBe(false)
    await fs.writeFile(path.join(manual, "skill.json"), JSON.stringify({ id: "openspec-propose" }))
    await client.chipmate.removeSkill({ directory: b, scope: "project", location: file }, opts)
    expect((await list()).some((item) => item.name === "openspec-propose")).toBe(false)
    await expect(fs.stat(manual)).rejects.toMatchObject({ code: "ENOENT" })
  } catch (error) {
    proc.kill()
    const log = (await stderr).replaceAll(password, "已隐藏")
    throw new Error(`${String(error)}\n${log.slice(-3_000)}`, { cause: error })
  } finally {
    clearTimeout(deadline)
    proc.kill()
    await proc.exited
    await fs.rm(root, { recursive: true, force: true })
  }
}

test("共享后端在原会话发现手动 Skill，市场替换和回滚期间不会选错同名副本", () => exerciseSharedBackend(true), 80_000)
test("并发安装刷新后，关闭自动发现的原会话仍取得项目回滚正文与路径", () => exerciseSharedBackend(false), 80_000)
