// Regressions for SessionPrompt.runLoop compaction-history safety.
// Ensures ChipMate's post-filterCompacted trim and post-summary media strip are
// applied before messages are serialized for the provider request.

import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { SessionProjector } from "@opencode-ai/core/session/projector"
import { describe, expect } from "bun:test"
import { Effect, Layer, Exit, Cause, Deferred, Fiber } from "effect"
import { EffectFlock } from "@opencode-ai/core/util/effect-flock"
import { jsonSchema, type Tool } from "ai"
import * as TurnChanges from "../../src/chipmate/turn-changes/runtime"
import { ChipMateCompactionStatus } from "../../src/chipmate/session/compaction-status"
import { InstanceState } from "../../src/effect/instance-state"
import { Database } from "@opencode-ai/core/database/database"
import { Agent as AgentSvc } from "../../src/agent/agent"
import { BackgroundJob } from "../../src/background/job"
import { Bus } from "../../src/bus"
import { Command } from "../../src/command"
import { Config } from "../../src/config/config"
import { RuntimeFlags } from "../../src/effect/runtime-flags"
import { EventV2Bridge } from "../../src/event-v2-bridge"
import * as CrossSpawnSpawner from "@opencode-ai/core/cross-spawn-spawner"
import { Env } from "../../src/env"
import { Ripgrep } from "@opencode-ai/core/ripgrep"
import { FSUtil } from "@opencode-ai/core/fs-util"
import { Format } from "../../src/format"
import { Git } from "../../src/git"
import { Image } from "../../src/image/image"
import { LSP } from "../../src/lsp/lsp"
import { MCP } from "../../src/mcp"
import { Permission } from "../../src/permission"
import { Plugin } from "../../src/plugin"
import { Provider as ProviderSvc } from "../../src/provider/provider"
import { ProviderV2 } from "@opencode-ai/core/provider"
import { ModelV2 } from "@opencode-ai/core/model"
import { Question } from "../../src/question"
import { Session } from "../../src/session/session"
import { SessionCompaction } from "../../src/session/compaction"
import { Instruction } from "../../src/session/instruction"
import { LLM } from "../../src/session/llm"
import { MessageV2 } from "../../src/session/message-v2"
import { SessionProcessor } from "../../src/session/processor"
import { SessionPrompt } from "../../src/session/prompt"
import { SessionRevert } from "../../src/session/revert"
import { SessionRunState } from "../../src/session/run-state"
import { MessageID, PartID, SessionID } from "../../src/session/schema"
import { SessionStatus } from "../../src/session/status"
import { SystemPrompt } from "../../src/session/system"
import { SessionSummary } from "../../src/session/summary"
import { Todo } from "../../src/session/todo"
import { Skill } from "../../src/skill"
import { Snapshot } from "../../src/snapshot"
import { ToolRegistry } from "../../src/tool/registry"
import { Truncate } from "../../src/tool/truncate"
import { ChipMateSessions } from "../../src/chipmate-sessions/chipmate-sessions"
import * as Log from "@opencode-ai/core/util/log"
import { MemoryService } from "@chipmate/chipmate-memory/effect/service"
import { provideTmpdirServer } from "../fixture/fixture"
import { testEffect } from "../lib/effect"
import { TestLLMServer } from "../lib/llm-server"

Log.init({ print: false })

const ref = {
  providerID: ProviderV2.ID.make("test"),
  modelID: ModelV2.ID.make("test-model"),
}

const summary = Layer.succeed(
  SessionSummary.Service,
  SessionSummary.Service.of({
    summarize: () => Effect.void,
    diff: () => Effect.succeed([]),
    computeDiff: () => Effect.succeed([]),
  }),
)

const plugin = Layer.mock(Plugin.Service)({
  trigger: <Name extends string, Input, Output>(_name: Name, _input: Input, output: Output) => Effect.succeed(output),
  list: () => Effect.succeed([]),
  init: () => Effect.void,
})

const mcp = Layer.succeed(
  MCP.Service,
  MCP.Service.of({
    status: () => Effect.succeed({}),
    clients: () => Effect.succeed({}),
    tools: () => Effect.succeed({}),
    prompts: () => Effect.succeed({}),
    resources: () => Effect.succeed({}),
    instructions: () => Effect.succeed([]),
    resourceTemplates: () => Effect.succeed({}),
    add: () => Effect.succeed({ status: { status: "disabled" as const } }),
    connect: () => Effect.void,
    disconnect: () => Effect.void,
    getPrompt: () => Effect.succeed(undefined),
    readResource: () => Effect.succeed(undefined),
    startAuth: () => Effect.die("unexpected MCP auth in prompt safety tests"),
    authenticate: () => Effect.die("unexpected MCP auth in prompt safety tests"),
    finishAuth: () => Effect.die("unexpected MCP auth in prompt safety tests"),
    removeAuth: () => Effect.void,
    supportsOAuth: () => Effect.succeed(false),
    hasStoredTokens: () => Effect.succeed(false),
    getAuthStatus: () => Effect.succeed("not_authenticated" as const),
  }),
)

const lsp = Layer.succeed(
  LSP.Service,
  LSP.Service.of({
    init: () => Effect.void,
    status: () => Effect.succeed([]),
    hasClients: () => Effect.succeed(false),
    touchFile: () => Effect.void,
    diagnostics: () => Effect.succeed({}),
    hover: () => Effect.succeed(undefined),
    definition: () => Effect.succeed([]),
    references: () => Effect.succeed([]),
    implementation: () => Effect.succeed([]),
    documentSymbol: () => Effect.succeed([]),
    workspaceSymbol: () => Effect.succeed([]),
    prepareCallHierarchy: () => Effect.succeed([]),
    incomingCalls: () => Effect.succeed([]),
    outgoingCalls: () => Effect.succeed([]),
  }),
)

const memoryNode = LayerNode.make({ service: MemoryService.Service, layer: MemoryService.layer, deps: [] })
const serverNode = LayerNode.make({ service: TestLLMServer, layer: TestLLMServer.layer, deps: [] })
const root = LayerNode.group([
  EffectFlock.node,
  TurnChanges.node,
  SessionPrompt.node,
  Session.node,
  SessionProjector.node,
  MessageV2.node,
  Snapshot.node,
  LLM.node,
  Env.node,
  AgentSvc.node,
  Command.node,
  Permission.node,
  Plugin.node,
  Config.node,
  ProviderSvc.node,
  LSP.node,
  MCP.node,
  FSUtil.node,
  BackgroundJob.node,
  SessionStatus.node,
  SessionRunState.node,
  Database.node,
  EventV2Bridge.node,
  Question.node,
  Todo.node,
  ToolRegistry.node,
  Skill.node,
  Git.node,
  Ripgrep.node,
  Format.node,
  Truncate.node,
  SessionProcessor.node,
  Image.node,
  SessionCompaction.node,
  SessionRevert.node,
  Instruction.node,
  SystemPrompt.node,
  CrossSpawnSpawner.node,
  RuntimeFlags.node,
  memoryNode,
  serverNode,
])

function makeHttp(snapshot?: Layer.Layer<Snapshot.Service>) {
  const replacements = [
    [SessionSummary.node, summary],
    [Plugin.node, plugin],
    [LSP.node, lsp],
    [MCP.node, mcp],
    [RuntimeFlags.node, RuntimeFlags.layer()],
    [ChipMateSessions.node, ChipMateSessions.testLayer],
  ] as const
  return snapshot
    ? LayerNode.compile(root, [...replacements, [Snapshot.node, snapshot]] as const)
    : LayerNode.compile(root, replacements)
}

const it = testEffect(makeHttp())

it.live(
  "收尾锁超时不在同一轮重复等待，锁恢复后仍可完成记录并继续",
  () =>
    provideTmpdirServer(
      Effect.fnUntraced(function* () {
        const sessions = yield* Session.Service
        const flock = yield* EffectFlock.Service
        const context = yield* InstanceState.context
        const root = context.project.vcs === "git" ? context.worktree : context.directory
        const chat = yield* sessions.create({ title: "收尾锁恢复" })
        const first = yield* user(chat.id, "第一轮")
        yield* TurnChanges.enter(chat.id, first.id)
        const ready = Promise.withResolvers<void>()
        const release = Promise.withResolvers<void>()
        const tools: Record<string, Tool> = {
          read: {
            inputSchema: jsonSchema({ type: "object" }),
            execute: async () => {
              ready.resolve()
              await release.promise
              return "工具已结束"
            },
          },
        }
        yield* TurnChanges.wrapTools(tools, chat.id)
        const pending = Promise.resolve(tools.read!.execute!({}, { toolCallId: "pending-read", messages: [] }))
        yield* Effect.promise(() => ready.promise)
        let attempts = 0
        const finish = yield* TurnChanges.complete(chat.id, Exit.fail(new Error("任务失败"))).pipe(
          Effect.provideService(EffectFlock.Service, {
            ...flock,
            acquire: (key, directory) =>
              key === `turn-changes:${root}`
                ? Effect.suspend(() => {
                    attempts++
                    return Effect.fail(new EffectFlock.LockTimeoutError({ key }))
                  })
                : flock.acquire(key, directory),
          }),
          Effect.forkChild,
        )
        const early = yield* Fiber.await(finish).pipe(Effect.timeoutOption("100 millis"))
        release.resolve()
        yield* Effect.promise(() => pending)
        yield* Fiber.await(finish)
        expect(early._tag).toBe("None")
        expect(attempts).toBe(1)
        const next = yield* user(chat.id, "继续")
        yield* TurnChanges.enter(chat.id, next.id)
        const previous = yield* TurnChanges.get(chat.id, first.id)
        expect(previous?.phase).not.toBe("running")
        expect(previous?.outcome).toBe("error")
        yield* TurnChanges.complete(chat.id, Exit.succeed(undefined))
        const completed = yield* TurnChanges.get(chat.id, next.id)
        expect(completed?.phase).not.toBe("running")
      }),
      { git: true, config: providerCfg },
    ),
  15_000,
)

it.live(
  "本轮记录等待其他进程的锁时，停止不会等待整个不可中断事务",
  () =>
    provideTmpdirServer(
      Effect.fnUntraced(function* () {
        const context = yield* InstanceState.context
        const root = context.project.vcs === "git" ? context.worktree : context.directory
        const flock = yield* EffectFlock.Service
        const turns = yield* TurnChanges.Service
        const sessions = yield* Session.Service
        const chat = yield* sessions.create({ title: "本轮锁竞争" })
        const input = yield* user(chat.id, "停止等待")
        const ready = yield* Deferred.make<void>()
        const release = yield* Deferred.make<void>()
        const owner = yield* flock
          .withLock(
            Deferred.succeed(ready, undefined).pipe(Effect.andThen(Deferred.await(release))),
            `turn-changes:${root}`,
          )
          .pipe(Effect.forkChild)
        yield* Deferred.await(ready)
        const pending = yield* turns.enter(chat.id, input.id).pipe(Effect.forkChild)
        yield* Effect.sleep("100 millis")
        yield* Fiber.interrupt(pending).pipe(Effect.forkChild)
        const stopped = yield* Fiber.await(pending).pipe(Effect.timeoutOption("500 millis"))
        yield* Deferred.succeed(release, undefined)
        yield* Fiber.await(owner)
        yield* Fiber.await(pending)
        expect(stopped._tag).toBe("Some")
        if (
          stopped._tag === "Some" &&
          (!Exit.isFailure(stopped.value) || !Cause.hasInterruptsOnly(stopped.value.cause))
        )
          console.info("锁等待意外结果", Exit.isFailure(stopped.value) ? Cause.pretty(stopped.value.cause) : "执行成功")
        if (stopped._tag === "Some")
          expect(Exit.isFailure(stopped.value) && Cause.hasInterruptsOnly(stopped.value.cause)).toBe(true)
      }),
      { git: true, config: providerCfg },
    ),
  15_000,
)

const lockFailure = testEffect(
  makeHttp(
    Layer.suspend(() => {
      let calls = 0
      return Layer.mock(Snapshot.Service)({
        track: () =>
          ++calls === 1
            ? Effect.succeed(undefined)
            : Effect.die(new EffectFlock.LockTimeoutError({ key: "snapshot:recovery-test" })),
        patch: (hash: string) => Effect.succeed({ hash, files: [] }),
      })
    }),
  ),
)

it.live(
  "精简等待资源锁时可以停止，状态落为中断且下一轮可继续",
  () =>
    provideTmpdirServer(
      Effect.fnUntraced(function* ({ llm }) {
        const sessions = yield* Session.Service
        const prompt = yield* SessionPrompt.Service
        const compaction = yield* SessionCompaction.Service
        const status = yield* SessionStatus.Service
        const flock = yield* EffectFlock.Service
        const context = yield* InstanceState.context
        const root = context.project.vcs === "git" ? context.worktree : context.directory
        const chat = yield* sessions.create({ title: "精简等待锁停止" })
        const original = yield* user(chat.id, "原始任务")
        yield* assistant(chat.id, original.id)
        yield* compaction.create({ sessionID: chat.id, agent: "code", model: ref, auto: false })
        const ready = yield* Deferred.make<void>()
        const release = yield* Deferred.make<void>()
        const owner = yield* flock
          .withLock(
            Deferred.succeed(ready, undefined).pipe(Effect.andThen(Deferred.await(release))),
            `turn-changes:${root}`,
          )
          .pipe(Effect.forkChild)
        yield* Deferred.await(ready)
        const pending = yield* prompt.loop({ sessionID: chat.id }).pipe(Effect.forkChild)
        yield* Effect.gen(function* () {
          while ((yield* status.get(chat.id)).type !== "busy") yield* Effect.sleep("10 millis")
        }).pipe(Effect.timeout("2 seconds"))
        yield* Effect.sleep("100 millis")
        const stop = yield* prompt.cancel(chat.id).pipe(Effect.forkChild)
        const stopped = yield* Fiber.await(stop).pipe(Effect.timeoutOption("500 millis"))
        yield* Deferred.succeed(release, undefined)
        yield* Fiber.await(owner)
        yield* Fiber.await(pending)
        expect(stopped._tag).toBe("Some")
        expect((yield* status.get(chat.id)).type).toBe("idle")
        const messages = yield* sessions.messages({ sessionID: chat.id })
        const marker = messages.flatMap((message) => message.parts).find((part) => ChipMateCompactionStatus.value(part))
        expect(ChipMateCompactionStatus.value(marker)?.state).toBe("interrupted")
        expect(ChipMateCompactionStatus.value(marker)?.completedAt).toBeNumber()
        yield* llm.text("继续成功")
        const result = yield* prompt.prompt({
          sessionID: chat.id,
          agent: "code",
          model: ref,
          parts: [{ type: "text", text: "继续" }],
        })
        expect(result.parts.some((part) => part.type === "text" && part.text === "继续成功")).toBe(true)
      }),
      { git: true, config: providerCfg },
    ),
  15_000,
)

lockFailure.live(
  "处理器创建时锁超时也会结束助手消息并释放会话",
  () =>
    provideTmpdirServer(
      Effect.fnUntraced(function* () {
        const prompt = yield* SessionPrompt.Service
        const sessions = yield* Session.Service
        const status = yield* SessionStatus.Service
        const chat = yield* sessions.create({ title: "锁失败收尾回归" })
        const input = yield* user(chat.id, "继续任务")
        const result = yield* prompt.loop({ sessionID: chat.id }).pipe(Effect.exit)
        expect(Exit.isFailure(result)).toBe(true)
        expect((yield* status.get(chat.id)).type).toBe("idle")
        const messages = yield* sessions.messages({ sessionID: chat.id })
        const answer = messages.findLast(
          (message) => message.info.role === "assistant" && message.info.parentID === input.id,
        )
        expect(answer?.info.role).toBe("assistant")
        if (answer?.info.role !== "assistant") throw new Error("缺少已结算的助手消息")
        expect(answer.info.time.completed).toBeNumber()
        expect(answer.info.finish).toBe("error")
        expect(answer.info.error?.name).toBe("UnknownError")
      }),
      { git: true, config: providerCfg },
    ),
  15_000,
)

for (const failure of [1, 2]) {
  const compactionFailure = testEffect(
    makeHttp(
      Layer.suspend(() => {
        let calls = 0
        return Layer.mock(Snapshot.Service)({
          track: () =>
            ++calls === failure
              ? Effect.die(new EffectFlock.LockTimeoutError({ key: "snapshot:compaction-recovery" }))
              : Effect.succeed(undefined),
          patch: (hash: string) => Effect.succeed({ hash, files: [] }),
        })
      }),
    ),
  )
  compactionFailure.live(
    `精简在${failure === 1 ? "本轮建立" : "处理器建立"}时锁失败会持久化终态且可以继续`,
    () =>
      provideTmpdirServer(
        Effect.fnUntraced(function* ({ llm }) {
          const sessions = yield* Session.Service
          const prompt = yield* SessionPrompt.Service
          const compaction = yield* SessionCompaction.Service
          const status = yield* SessionStatus.Service
          const chat = yield* sessions.create({ title: "精简锁失败恢复" })
          const original = yield* user(chat.id, "保留原始任务")
          yield* assistant(chat.id, original.id, { text: "已有的工作结果" })
          yield* compaction.create({ sessionID: chat.id, agent: "code", model: ref, auto: false })
          const failed = yield* prompt.loop({ sessionID: chat.id }).pipe(Effect.exit)
          expect(Exit.isFailure(failed)).toBe(true)
          expect((yield* status.get(chat.id)).type).toBe("idle")
          const messages = yield* sessions.messages({ sessionID: chat.id })
          const marker = messages
            .flatMap((message) => message.parts)
            .find((part) => ChipMateCompactionStatus.value(part))
          const value = ChipMateCompactionStatus.value(marker)
          expect(value?.state).toBe("failed")
          expect(value?.completedAt).toBeNumber()
          const summary = messages.findLast((message) => message.info.role === "assistant" && message.info.summary)
          if (failure === 2) {
            if (summary?.info.role !== "assistant") throw new Error("精简错误缺少摘要终态")
            expect(summary.info.finish).toBe("error")
            expect(summary.info.time.completed).toBeNumber()
          }
          expect(yield* llm.calls).toBe(0)
          yield* llm.text("已从失败精简恢复")
          const recovered = yield* prompt.prompt({
            sessionID: chat.id,
            agent: "code",
            model: ref,
            parts: [{ type: "text", text: "继续原始任务" }],
          })
          expect(recovered.parts.some((part) => part.type === "text" && part.text === "已从失败精简恢复")).toBe(true)
          expect(yield* llm.calls).toBe(1)
          expect((yield* status.get(chat.id)).type).toBe("idle")
          expect(JSON.stringify((yield* llm.inputs).at(-1)?.messages)).toContain("保留原始任务")
        }),
        { git: true, config: providerCfg },
      ),
    15_000,
  )
}

const cfg = {
  provider: {
    test: {
      name: "Test",
      id: "test",
      env: [],
      npm: "@ai-sdk/openai-compatible",
      models: {
        "test-model": {
          id: "test-model",
          name: "Test Model",
          attachment: true,
          reasoning: false,
          temperature: false,
          tool_call: true,
          release_date: "2025-01-01",
          modalities: { input: ["text" as const, "image" as const, "pdf" as const], output: ["text" as const] },
          limit: { context: 100000, output: 10000 },
          cost: { input: 0, output: 0 },
          options: {},
        },
      },
      options: {
        apiKey: "test-key",
        baseURL: "http://localhost:1/v1",
      },
    },
  },
}

function providerCfg(url: string) {
  return {
    ...cfg,
    provider: {
      ...cfg.provider,
      test: {
        ...cfg.provider.test,
        options: {
          ...cfg.provider.test.options,
          baseURL: url,
        },
      },
    },
  }
}

const user = Effect.fn("prompt-safety.user")(function* (
  sessionID: SessionID,
  text: string,
  input?: { synthetic?: boolean; editorContext?: MessageV2.User["editorContext"] },
) {
  const sessions = yield* Session.Service
  const msg = yield* sessions.updateMessage({
    id: MessageID.ascending(),
    role: "user",
    sessionID,
    agent: "code",
    model: ref,
    time: { created: Date.now() },
    tools: {},
    editorContext: input?.editorContext,
  } satisfies MessageV2.User)
  yield* sessions.updatePart({
    id: PartID.ascending(),
    messageID: msg.id,
    sessionID,
    type: "text",
    text,
    synthetic: input?.synthetic,
  } satisfies MessageV2.TextPart)
  return msg
})

const assistant = Effect.fn("prompt-safety.assistant")(function* (
  sessionID: SessionID,
  parentID: MessageID,
  input?: { text?: string; summary?: boolean },
) {
  const sessions = yield* Session.Service
  const msg = yield* sessions.updateMessage({
    id: MessageID.ascending(),
    role: "assistant",
    parentID,
    sessionID,
    mode: "code",
    agent: "code",
    path: { cwd: "/tmp", root: "/tmp" },
    cost: 0,
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    modelID: ref.modelID,
    providerID: ref.providerID,
    time: { created: Date.now() },
    finish: "end_turn",
    summary: input?.summary,
  } satisfies MessageV2.Assistant)
  yield* sessions.updatePart({
    id: PartID.ascending(),
    messageID: msg.id,
    sessionID,
    type: "text",
    text: input?.text ?? "done",
  } satisfies MessageV2.TextPart)
  return msg
})

const dangling = Effect.fn("prompt-safety.dangling")(function* (sessionID: SessionID, parentID: MessageID) {
  const sessions = yield* Session.Service
  return yield* sessions.updateMessage({
    id: MessageID.ascending(),
    role: "assistant",
    parentID,
    sessionID,
    mode: "build",
    agent: "build",
    path: { cwd: "/tmp", root: "/tmp" },
    cost: 0,
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    modelID: ref.modelID,
    providerID: ref.providerID,
    time: { created: Date.now() },
  } satisfies MessageV2.Assistant)
})

const file = Effect.fn("prompt-safety.file")(function* (
  sessionID: SessionID,
  messageID: MessageID,
  input: { mime: string; name: string; body: string },
) {
  const sessions = yield* Session.Service
  return yield* sessions.updatePart({
    id: PartID.ascending(),
    messageID,
    sessionID,
    type: "file",
    mime: input.mime,
    filename: input.name,
    url: `data:${input.mime};base64,${input.body}`,
  } satisfies MessageV2.FilePart)
})

describe("SessionPrompt compaction safety", () => {
  it.live(
    "关闭自动精简时在本地结束超限请求，不发送模型请求或遗留忙碌状态",
    () =>
      provideTmpdirServer(
        Effect.fnUntraced(function* ({ llm }) {
          const prompt = yield* SessionPrompt.Service
          const sessions = yield* Session.Service
          const status = yield* SessionStatus.Service
          const chat = yield* sessions.create({ title: "手动精简边界" })
          const answer = yield* prompt.prompt({
            sessionID: chat.id,
            agent: "code",
            model: ref,
            parts: [{ type: "text", text: "超长上下文".repeat(100_000) }],
          })
          expect(yield* llm.calls).toBe(0)
          expect(answer.info.role === "assistant" && answer.info.error?.name).toBe("ContextOverflowError")
          if (answer.info.role !== "assistant") throw new Error("超限请求未生成错误终态")
          expect(answer.info.time.completed).toBeNumber()
          expect((yield* status.get(chat.id)).type).toBe("idle")
        }),
        { git: true, config: (url) => ({ ...providerCfg(url), compaction: { auto: false } }) },
      ),
    15_000,
  )

  it.live("compacts estimated outgoing context before the provider request", () =>
    provideTmpdirServer(
      Effect.fnUntraced(function* ({ llm }) {
        const prompt = yield* SessionPrompt.Service
        const sessions = yield* Session.Service
        const chat = yield* sessions.create({
          title: "Preflight compaction",
          permission: [{ permission: "*", pattern: "*", action: "allow" }],
        })

        const old = yield* user(chat.id, "x".repeat(240_000))
        yield* assistant(chat.id, old.id, { text: "old answer" })
        const current = yield* user(chat.id, "continue")
        yield* file(chat.id, current.id, { mime: "image/png", name: "current.png", body: "CURRENTIMAGE" })
        yield* llm.text("compacted history")
        yield* llm.text("final answer")

        const result = yield* prompt.loop({ sessionID: chat.id })

        expect(yield* llm.calls).toBe(2)
        expect(result.parts.some((part) => part.type === "text" && part.text === "final answer")).toBe(true)
        const inputs = yield* llm.inputs
        expect(JSON.stringify(inputs.at(-1)?.messages)).toContain("CURRENTIMAGE")
        const msgs = yield* sessions.messages({ sessionID: chat.id })
        expect(msgs.some((msg) => msg.info.role === "assistant" && msg.info.summary === true)).toBe(true)
        const marker = msgs.flatMap((msg) => msg.parts).find((part) => part.type === "compaction")
        expect(marker?.type).toBe("compaction")
        if (marker?.type === "compaction") expect(marker.overflow).toBe(false)
      }),
      {
        git: true,
        config: (url) => ({
          ...providerCfg(url),
          compaction: {
            auto: true,
            threshold_percent: 70,
            tail_turns: 0,
            preserve_recent_tokens: 0,
          },
        }),
      },
    ),
  )

  it.live("trims plain-text summary history before provider request", () =>
    provideTmpdirServer(
      Effect.fnUntraced(function* ({ llm }) {
        const prompt = yield* SessionPrompt.Service
        const sessions = yield* Session.Service
        const chat = yield* sessions.create({
          title: "Prompt safety",
          permission: [{ permission: "*", pattern: "*", action: "allow" }],
        })

        const early = yield* user(chat.id, "old prompt with image")
        yield* file(chat.id, early.id, { mime: "image/png", name: "old.png", body: "OLDPAYLOAD" })
        yield* assistant(chat.id, early.id, { text: "old answer" })
        const status = yield* user(chat.id, "status?")
        yield* assistant(chat.id, status.id, { text: "summary body", summary: true })
        yield* user(chat.id, "new prompt")
        yield* llm.text("final answer")

        yield* prompt.loop({ sessionID: chat.id })

        const inputs = yield* llm.inputs
        const body = JSON.stringify(inputs.at(-1)?.messages)
        expect(body).toContain("status?")
        expect(body).toContain("summary body")
        expect(body).toContain("new prompt")
        expect(body).not.toContain("old prompt with image")
        expect(body).not.toContain("OLDPAYLOAD")
      }),
      { git: true, config: providerCfg },
    ),
  )

  it.live("strips historical media before provider request", () =>
    provideTmpdirServer(
      Effect.fnUntraced(function* ({ llm }) {
        const prompt = yield* SessionPrompt.Service
        const sessions = yield* Session.Service
        const chat = yield* sessions.create({
          title: "Prompt media safety",
          permission: [{ permission: "*", pattern: "*", action: "allow" }],
        })

        const status = yield* user(chat.id, "status?")
        yield* assistant(chat.id, status.id, { text: "summary body", summary: true })
        const hist = yield* user(chat.id, "historical media")
        yield* file(chat.id, hist.id, { mime: "image/png", name: "hist.png", body: "HISTIMAGE" })
        yield* file(chat.id, hist.id, { mime: "application/pdf", name: "hist.pdf", body: "HISTPDF" })
        yield* user(chat.id, "current prompt")
        yield* llm.text("final answer")

        yield* prompt.loop({ sessionID: chat.id })

        const inputs = yield* llm.inputs
        const body = JSON.stringify(inputs.at(-1)?.messages)
        expect(body).toContain("[Attached image/png: hist.png]")
        expect(body).toContain("[Attached application/pdf: hist.pdf]")
        expect(body).toContain("current prompt")
        expect(body).not.toContain("HISTIMAGE")
        expect(body).not.toContain("HISTPDF")
      }),
      { git: true, config: providerCfg },
    ),
  )

  it.live("preserves current media before synthetic handoff with editor context", () =>
    provideTmpdirServer(
      Effect.fnUntraced(function* ({ llm }) {
        const prompt = yield* SessionPrompt.Service
        const sessions = yield* Session.Service
        const chat = yield* sessions.create({
          title: "Prompt handoff safety",
          permission: [{ permission: "*", pattern: "*", action: "allow" }],
        })

        const status = yield* user(chat.id, "status?")
        yield* assistant(chat.id, status.id, { text: "summary body", summary: true })
        const hist = yield* user(chat.id, "older image")
        yield* file(chat.id, hist.id, { mime: "image/png", name: "old.png", body: "OLDIMAGE" })
        const current = yield* user(chat.id, "check this image")
        yield* file(chat.id, current.id, { mime: "image/png", name: "current.png", body: "CURRENTIMAGE" })
        yield* assistant(chat.id, current.id, { text: "handoff", summary: false })
        yield* user(chat.id, "Summarize the task tool output above and continue with your task.", {
          synthetic: true,
          editorContext: { activeFile: "src/app.ts" },
        })
        yield* llm.text("final answer")

        yield* prompt.loop({ sessionID: chat.id })

        const inputs = yield* llm.inputs
        const body = JSON.stringify(inputs.at(-1)?.messages)
        expect(body).toContain("[Attached image/png: old.png]")
        expect(body).toContain("CURRENTIMAGE")
        expect(body).toContain("src/app.ts")
        expect(body).not.toContain("OLDIMAGE")
        expect(body).not.toContain("[Attached image/png: current.png]")
      }),
      { git: true, config: providerCfg },
    ),
  )
})

describe("SessionPrompt recovery", () => {
  it.live("recovers from a dangling assistant row before replying", () =>
    provideTmpdirServer(
      Effect.fnUntraced(function* ({ llm }) {
        const prompt = yield* SessionPrompt.Service
        const sessions = yield* Session.Service
        const chat = yield* sessions.create({ title: "Prompt tail recovery" })
        const first = yield* user(chat.id, "Before the crash")
        const stale = yield* dangling(chat.id, first.id)

        yield* llm.text("recovered")

        const result = yield* prompt.prompt({
          sessionID: chat.id,
          agent: "build",
          parts: [{ type: "text", text: "Continue after the dangling assistant" }],
        })

        expect(result.info.role).toBe("assistant")
        expect(result.info.id).not.toBe(stale.id)
        expect(result.parts.some((part) => part.type === "text" && part.text === "recovered")).toBe(true)
        expect(yield* llm.calls).toBe(1)

        const msgs = yield* sessions.messages({ sessionID: chat.id })
        const empty = msgs.filter(
          (msg) => msg.info.role === "assistant" && msg.parts.length === 0 && !msg.info.finish && !msg.info.error,
        )
        expect(empty).toHaveLength(0)
        expect(msgs.some((msg) => msg.info.id === stale.id)).toBe(false)
      }),
      { git: true, config: providerCfg },
    ),
  )

  it.live("recovers from persisted provider finish errors before replying", () =>
    provideTmpdirServer(
      Effect.fnUntraced(function* ({ llm }) {
        const prompt = yield* SessionPrompt.Service
        const sessions = yield* Session.Service
        const chat = yield* sessions.create({ title: "Provider finish error recovery" })
        const first = yield* user(chat.id, "before provider finish error")
        const stale = yield* sessions.updateMessage({
          id: MessageID.ascending(),
          role: "assistant",
          parentID: first.id,
          sessionID: chat.id,
          mode: "code",
          agent: "code",
          path: { cwd: "/tmp", root: "/tmp" },
          cost: 0,
          tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
          modelID: ref.modelID,
          providerID: ref.providerID,
          time: { created: Date.now() },
          finish: "error",
        } satisfies MessageV2.Assistant)
        yield* sessions.updatePart({
          id: PartID.ascending(),
          messageID: stale.id,
          sessionID: chat.id,
          type: "step-start",
        } satisfies MessageV2.StepStartPart)
        yield* sessions.updatePart({
          id: PartID.ascending(),
          messageID: stale.id,
          sessionID: chat.id,
          type: "step-finish",
          reason: "error",
          cost: 0,
          tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
        } satisfies MessageV2.StepFinishPart)
        yield* llm.text("recovered")

        const result = yield* prompt.prompt({
          sessionID: chat.id,
          agent: "code",
          parts: [{ type: "text", text: "continue after provider finish error" }],
        })

        expect(result.info.role).toBe("assistant")
        expect(result.info.id).not.toBe(stale.id)
        expect(result.parts.some((part) => part.type === "text" && part.text === "recovered")).toBe(true)
        const msgs = yield* sessions.messages({ sessionID: chat.id })
        expect(msgs.some((msg) => msg.info.id === stale.id)).toBe(false)
      }),
      { git: true, config: providerCfg },
    ),
  )
})
