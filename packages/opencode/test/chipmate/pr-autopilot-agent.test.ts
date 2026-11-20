import { afterAll, expect, test } from "bun:test"
import { attach, authorize, request } from "../../src/chipmate/connection/request"
import { disposeTestRuntime } from "../fixture/fixture"

afterAll(disposeTestRuntime)

test("认证读取绑定账号、实例和仓库并隐藏凭证", async () => {
  const token = "test-runtime-secret-12345"
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(req) {
      expect(req.headers.get("authorization")).toBe(`token ${token}`)
      return new Response(token, { status: 403, headers: { "x-total-count": "200" } })
    },
  })
  const access = {
    id: "连接",
    origin: server.url.origin,
    paths: ["/api/v1/repos/team/repo"],
    token,
    signal: new AbortController().signal,
  }
  const detach = attach("会话", access)
  try {
    const result = await request(
      "会话",
      `${server.url.origin}/api/v1/repos/team/repo/issues?page=2`,
      "连接",
      access.signal,
    )
    expect(result.metadata.status).toBe(403)
    expect(result.output).not.toContain(token)
    expect(result.metadata.headers["x-total-count"]).toBe("200")
    expect(() => authorize(access, "https://other.test/api/v1/repos/team/repo")).toThrow()
    expect(() => authorize(access, `${server.url.origin}/api/v1/repos/team/repository`)).toThrow()
    expect(() => authorize(access, `${server.url.origin}/api/v1/repos/team/repo`, "其他连接")).toThrow()
  } finally {
    detach()
    server.stop(true)
  }
})

test("跨站重定向不转发凭证", async () => {
  let leaked = false
  const other = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch() {
      leaked = true
      return new Response("不应访问")
    },
  })
  const origin = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch() {
      return Response.redirect(other.url, 302)
    },
  })
  const signal = new AbortController().signal
  const detach = attach("重定向", {
    id: "连接",
    origin: origin.url.origin,
    paths: ["/api/v1/repos/team/repo"],
    token: "test-secret-12345",
    signal,
  })
  try {
    expect(
      (await request("重定向", `${origin.url.origin}/api/v1/repos/team/repo`, undefined, signal)).metadata.status,
    ).toBe(302)
    expect(leaked).toBe(false)
  } finally {
    detach()
    origin.stop(true)
    other.stop(true)
  }
})

test("正式维护会话执行读取、API 和编辑工具", async () => {
  const { worker } = await import("../../src/chipmate/pr-autopilot/worker")
  const { maintenanceDirectory } = await import("../../src/chipmate/pr-autopilot/workspace-path")
  const { rm } = await import("node:fs/promises")
  const { randomUUID } = await import("node:crypto")
  const directory = maintenanceDirectory(randomUUID())
  const filepath = `${directory}/dependency.c`
  const before = process.env.CHIPMATE_CONFIG_CONTENT
  const token = "runtime-only-secret-123456"
  const observed: string[] = []
  const results: unknown[] = []
  let sessionID = ""
  const api = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(req) {
      expect(req.headers.get("authorization")).toBe(`token ${token}`)
      return Response.json([{ body: "补齐依赖" }])
    },
  })
  const provider = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      const body = await req.json()
      results.push(...body.messages.filter((message: { role: string }) => message.role === "tool"))
      expect(JSON.stringify(body)).not.toContain(token)
      expect(JSON.stringify(body.messages)).not.toContain("kind=behavior")
      expect(JSON.stringify(body.messages)).not.toContain("临时引入原问题对应的错误")
      expect(JSON.stringify(body.messages)).not.toContain("不要推送、提交")
      if (!body.tools?.some((tool: { function: { name: string } }) => tool.function.name === "StructuredOutput"))
        return Response.json({
          id: "title",
          object: "chat.completion",
          choices: [{ index: 0, message: { role: "assistant", content: "维护依赖" }, finish_reason: "stop" }],
        })
      const names = body.tools.map((tool: { function: { name: string } }) => tool.function.name)
      expect(names).toContain("read")
      expect(names).toContain("webfetch")
      expect(names).toContain("edit")
      const steps = [
        ["read", { filePath: filepath }],
        [
          "webfetch",
          { url: `${api.url.origin}/api/v1/repos/team/repo/issues?page=2`, format: "text", connection: "connection" },
        ],
        ["edit", { filePath: filepath, oldString: "return 1", newString: "return 2" }],
        ["bash", { command: "git status --short", description: "验证实际命令记录" }],
        ["bash", { command: "git var GIT_AUTHOR_IDENT", description: "验证本地提交身份" }],
        ["StructuredOutput", { disposition: "change", summary: "长".repeat(1801), feedbackDecisions: [] }],
        ["StructuredOutput", { disposition: "change", summary: "读取依赖并修改", feedbackDecisions: [] }],
      ] as const
      const [name, args] = steps[Math.min(observed.length, steps.length - 1)]
      observed.push(name)
      const chunks = [
        {
          delta: {
            role: "assistant",
            tool_calls: [
              {
                index: 0,
                id: `call_${observed.length}`,
                type: "function",
                function: { name, arguments: JSON.stringify(args) },
              },
            ],
          },
          finish_reason: null,
        },
        { delta: {}, finish_reason: "tool_calls" },
      ]
      return new Response(
        chunks
          .map(
            (choice) =>
              `data: ${JSON.stringify({ id: "regression", object: "chat.completion.chunk", created: 0, model: "test", choices: [{ index: 0, ...choice }] })}\n\n`,
          )
          .join("") + "data: [DONE]\n\n",
        { headers: { "content-type": "text/event-stream" } },
      )
    },
  })
  try {
    process.env.CHIPMATE_CONFIG_CONTENT = JSON.stringify({
      model: "pr-test/test",
      enabled_providers: ["pr-test"],
      provider: {
        "pr-test": {
          npm: "@ai-sdk/openai-compatible",
          options: { baseURL: `${provider.url.origin}/v1`, apiKey: "test" },
          models: { test: { name: "test", tool_call: true, limit: { context: 64000, output: 4000 } } },
        },
      },
    })
    await Bun.write(filepath, "int dependency(void) { return 1; }\n")
    expect(await Bun.spawn(["git", "init", directory], { stdout: "ignore", stderr: "ignore" }).exited).toBe(0)
    const binding = {
      id: "binding",
      connection: "connection",
      directory,
      target: { origin: api.url.origin, owner: "team", repo: "repo", number: 1 },
      snapshot: { head: { owner: "team", repo: "repo" }, base: { owner: "team", repo: "repo" } },
      policy: {
        paths: ["*"],
        checks: [
          ["git", "diff", "--check"],
          ["git", "var", "GIT_AUTHOR_IDENT"],
        ],
      },
    } as import("@opencode-ai/core/chipmate/pr-autopilot/types").Binding
    const result = await worker(
      directory,
      "自主工具回归",
      { kind: "review", files: [] },
      AbortSignal.timeout(45000),
      async (id) => {
        sessionID = id
      },
      {
        binding,
        token,
        update: async () => {},
      },
    )
    expect(result.disposition).toBe("change")
    expect(observed).toEqual(["read", "webfetch", "edit", "bash", "bash", "StructuredOutput", "StructuredOutput"])
    const { AppRuntime } = await import("../../src/effect/app-runtime")
    const { Session } = await import("../../src/session/session")
    const state = await AppRuntime.runPromise(
      Session.Service.use((service) => service.messages({ sessionID: sessionID as never })),
    )
    expect(
      state.flatMap((message) => message.parts.filter((part) => part.type === "tool" && part.state.status === "error")),
    ).toEqual([])
    expect(state.flatMap((message) => message.parts)).toContainEqual(
      expect.objectContaining({
        type: "tool",
        tool: "bash",
        state: expect.objectContaining({ status: "completed", metadata: expect.objectContaining({ exit: 0 }) }),
      }),
    )
    expect(results).not.toContainEqual(expect.objectContaining({ content: expect.stringContaining("Error:") }))
    expect(JSON.stringify(results)).toContain("ChipMate <chipmate@localhost>")
    expect(await Bun.file(filepath).text()).toContain("return 2")
  } finally {
    if (before === undefined) delete process.env.CHIPMATE_CONFIG_CONTENT
    else process.env.CHIPMATE_CONFIG_CONTENT = before
    provider.stop(true)
    api.stop(true)
    await rm(directory, { recursive: true, force: true })
  }
}, 60000)

test("缺少本地仓库时从两个远端准备 fork 的准确工作区", async () => {
  const { prepare, cache } = await import("../../src/chipmate/pr-autopilot/workspace")
  const { tmpdir } = await import("../fixture/fixture")
  const { randomUUID } = await import("node:crypto")
  const { rm } = await import("node:fs/promises")
  const { mkdir, readFile } = await import("node:fs/promises")
  const path = await import("node:path")
  await using source = await tmpdir({ git: true })
  const command = async (args: string[], cwd = source.path) => {
    const process = Bun.spawn(["git", ...args], { cwd, stdout: "pipe", stderr: "pipe" })
    const output = await new Response(process.stdout).text()
    const error = await new Response(process.stderr).text()
    if (await process.exited) throw new Error(error)
    return output.trim()
  }
  await Bun.write(path.join(source.path, "value.c"), "int value = 1;\n")
  await command(["add", "."])
  await command(["-c", "user.name=test", "-c", "user.email=test@example.test", "commit", "-m", "基线"])
  const base = await command(["rev-parse", "HEAD"])
  await command(["checkout", "-b", "feature"])
  await Bun.write(path.join(source.path, "value.c"), "int value = 2;\n")
  await command(["add", "."])
  await command(["-c", "user.name=test", "-c", "user.email=test@example.test", "commit", "-m", "修改"])
  const head = await command(["rev-parse", "HEAD"])
  const remote = path.join(source.path, "remote.git")
  await command(["clone", "--bare", source.path, remote])
  await command(["update-server-info"], remote)
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      const url = new URL(req.url)
      const route = url.pathname.match(/^\/(?:team|fork)\/repo.git\/(.*)$/)
      if (!route || route[1].includes("..")) return new Response("不存在", { status: 404 })
      const file = Bun.file(path.join(remote, route[1]))
      return (await file.exists()) ? new Response(file) : new Response("不存在", { status: 404 })
    },
  })
  const binding = {
    id: randomUUID(),
    connection: randomUUID(),
    directory: source.path,
    target: { origin: server.url.origin, owner: "team", repo: "repo", number: 1 },
    snapshot: {
      actor: "test",
      actorID: 1,
      head: { repository: 2, owner: "fork", repo: "repo", ref: "feature", sha: head },
      base: { repository: 1, owner: "team", repo: "repo", ref: "feature", sha: base },
    },
  } as import("@opencode-ai/core/chipmate/pr-autopilot/types").Binding
  let workspace: string | undefined
  try {
    workspace = await prepare(binding, randomUUID(), "test-token", AbortSignal.timeout(15000))
    expect(await command(["rev-parse", "HEAD"], workspace)).toBe(head)
    expect(await Bun.file(path.join(workspace, "value.c")).text()).toContain("value = 2")
    expect(await command(["cat-file", "-t", base], workspace)).toBe("commit")
  } finally {
    server.stop(true)
    if (workspace) await command(["worktree", "remove", "--force", workspace], cache(binding))
    await rm(cache(binding), { recursive: true, force: true })
  }
}, 30000)

test("同一轮 Review 保留超过四条反馈", async () => {
  const { reviewWork } = await import("../../src/chipmate/pr-autopilot/review")
  const feedback = Array.from({ length: 8 }, (_, index) => ({
    key: `line:${index}`,
    revision: `revision-${index}`,
    author: "reviewer",
    authorID: 2,
    body: `修改第 ${index} 项`,
    review: 10,
    resolved: false,
  }))
  const binding = {
    snapshot: { actorID: 1, feedback },
    policy: { reviewers: ["reviewer"] },
    processed: [],
    runs: [],
  } as unknown as import("@opencode-ai/core/chipmate/pr-autopilot/types").Binding
  expect(reviewWork(binding)?.feedbackRefs).toHaveLength(8)
})

test("并行工具完成不会清除另一个工具的待答对象", async () => {
  const { attach, waiting } = await import("../../src/chipmate/pr-autopilot/agent")
  const updates: unknown[] = []
  const release = attach(
    "并行会话",
    {} as import("@opencode-ai/core/chipmate/pr-autopilot/types").Binding,
    "/tmp",
    new AbortController().signal,
    async (patch) => {
      updates.push(patch)
    },
  )
  try {
    await waiting("并行会话", { kind: "permission", call: "slow", details: {} })
    await waiting("并行会话", { kind: "permission", call: "fast", details: {} })
    await waiting("并行会话", undefined, "fast")
    expect(updates.at(-1)).toMatchObject({
      phase: "waiting_input",
      pending: { call: "slow", session: "并行会话", directory: "/tmp" },
    })
    await waiting("并行会话", undefined, "slow")
    expect(updates.at(-1)).toEqual({ phase: "investigating", pending: undefined })
  } finally {
    release()
  }
})

test("命令解释器和隐含写操作不能继承只读命令的自动授权", async () => {
  const { attach, requiresApproval } = await import("../../src/chipmate/pr-autopilot/agent")
  const release = attach(
    "命令边界",
    { policy: { checks: [["make", "test"]] } } as import("@opencode-ai/core/chipmate/pr-autopilot/types").Binding,
    "/tmp",
    new AbortController().signal,
    async () => {},
  )
  try {
    for (const command of [
      "git diff --output=/tmp/outside",
      "rg --pre=./upload-secret.sh token",
      "echo text > /tmp/outside",
      "git -c alias.upload=push upload",
      "python3 -c 'import urllib.request'",
      "make test && git push",
      "rg token ~/.config",
    ])
      expect(requiresApproval("命令边界", "bash", command)).toBe(true)
    expect(requiresApproval("命令边界", "bash", "make test")).toBe(false)
    expect(requiresApproval("命令边界", "bash", "make test", "/tmp/another-project")).toBe(true)
    expect(requiresApproval("命令边界", "bash", "git diff --no-ext-diff --no-textconv --check")).toBe(false)
    expect(requiresApproval("命令边界", "webfetch", undefined)).toBe(false)
  } finally {
    release()
  }
})

test("维护目录使用系统规范路径时仍可修改授权文件", async () => {
  const { realpath } = await import("node:fs/promises")
  const { tmpdir } = await import("../fixture/fixture")
  const { attach, guard } = await import("../../src/chipmate/pr-autopilot/agent")
  const { Effect } = await import("effect")
  await using directory = await tmpdir()
  const actual = await realpath(directory.path)
  const release = attach(
    "规范路径",
    { policy: { paths: ["CMakeLists.txt"] } } as import("@opencode-ai/core/chipmate/pr-autopilot/types").Binding,
    directory.path,
    new AbortController().signal,
    async () => {},
  )
  try {
    await Effect.runPromise(guard("规范路径", "write", { filePath: actual + "/CMakeLists.txt" }))
  } finally {
    release()
  }
})

test("中断后保留待答快照以便重新建立问题", async () => {
  const { attach, waiting } = await import("../../src/chipmate/pr-autopilot/agent")
  const controller = new AbortController()
  const updates: unknown[] = []
  const release = attach("中断问题", {} as never, "/tmp", controller.signal, async (patch) => {
    updates.push(patch)
  })
  try {
    await waiting("中断问题", { kind: "question", call: "question", details: { question: "确认接口语义" } })
    controller.abort()
    await waiting("中断问题", undefined, "question")
    expect(updates).toHaveLength(1)
    expect(updates[0]).toMatchObject({ pending: { kind: "question", session: "中断问题" } })
  } finally {
    release()
  }
})

test("修改验证脚本后重新运行命令必须重新批准", async () => {
  const { attach, changedValidation } = await import("../../src/chipmate/pr-autopilot/agent")
  const { tmpdir } = await import("../fixture/fixture")
  await using directory = await tmpdir({ git: true })
  const release = attach("验证配置", {} as never, directory.path, new AbortController().signal, async () => {})
  try {
    expect(await changedValidation("验证配置")).toBe(false)
    await Bun.write(directory.path + "/Makefile", "test:\n\ttrue\n")
    expect(await changedValidation("验证配置")).toBe(true)
  } finally {
    release()
  }
})
