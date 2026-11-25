import { afterEach, expect, test } from "bun:test"
import { createHash } from "node:crypto"
import { Database } from "@opencode-ai/core/database/database"
import { MessageTable, PartTable, TodoTable } from "@opencode-ai/core/session/sql"
import { Effect } from "effect"
import { and, eq, sql } from "drizzle-orm"
import { AppRuntime } from "../../../src/effect/app-runtime"
import { MessageID, PartID, SessionID } from "../../../src/session/schema"
import * as HttpApiApp from "../../../src/server/routes/instance/httpapi/server"
import { disposeAllInstances, tmpdir } from "../../fixture/fixture"
import { testProviderConfig } from "../../lib/test-provider"
import { encodeRow } from "../../../src/chipmate/session/colleague-archive"
import { colleagueExcerpt } from "../../../src/chipmate/session/colleague-excerpts"

afterEach(disposeAllInstances)

const MiB = 1024 * 1024
function call(directory: string, route: string, body?: unknown) {
  const url = new URL(route, "http://localhost")
  url.searchParams.set("directory", directory)
  return HttpApiApp.webHandler().handler(
    new Request(
      url,
      body
        ? {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(body),
          }
        : undefined,
    ),
    HttpApiApp.context,
  )
}

async function json(response: Promise<Response>) {
  const result = await response
  const body = await result.json()
  expect(result.status, JSON.stringify(body).slice(0, 300)).toBe(200)
  return body
}

test("保存分享后立即预测下一问，读取导入问答正文", async () => {
  const user = "请定位启动日志里的 CHECK_3916。"
  const answer = "CHECK_3916 已定位，等待用第二份日志交叉验证。"
  const suggestion = "第二份日志里同一个检查码的结果是什么？"
  const predictions: string[] = []
  using gateway = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const predicting = request.headers.get("x-chipmate-feature") === "prompt-prediction"
      if (predicting) predictions.push(await request.text())
      const send = (delta: Record<string, string>, finish_reason: string | null = null) =>
        "data: " + JSON.stringify({
          id: "colleague-prediction", object: "chat.completion.chunk", model: "test-model",
          choices: [{ index: 0, delta, finish_reason }],
        }) + "\n\n"
      return new Response(send({ role: "assistant" }) +
        send({ content: predicting ? JSON.stringify({ suggestion }) : answer }) +
        send({}, "stop") + "data: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } })
    },
  })
  const model = { providerID: "test", modelID: "test-model" }
  const config = testProviderConfig(new URL("/v1", gateway.url).href)
  await using source = await tmpdir({ git: true, config })
  await using target = await tmpdir({ git: true, config })
  const original = (await json(call(source.path, "/session", { title: "启动日志" }))).id
  await json(call(source.path, `/session/${original}/message`, { agent: "build", model, parts: [{ type: "text", text: user }] }))
  const snapshot = await json(call(source.path, `/chipmate/session/${original}/colleague-share`))
  const copy = (await json(call(target.path, "/chipmate/session/colleague-import", { key: "9".repeat(64), snapshot }))).id
  const messages = await json(call(target.path, `/session/${copy}/message`))
  const sourceMessageID = messages.at(-1).info.id
  expect(messages.at(-1).info.role).toBe("assistant")
  const payload = { sessionID: copy, sourceMessageID, model }
  const result = await json(call(target.path, "/prompt-prediction", payload))
  expect(result.text).toBe(suggestion)
  expect(predictions).toHaveLength(1)
  const wire = JSON.parse(predictions[0]!)
  expect(JSON.parse(wire.messages.at(-1).content).history).toEqual([
    { role: "user", content: user },
    { role: "assistant", content: answer },
  ])
  const wrong = await json(call(target.path, "/prompt-prediction", { ...payload, sourceMessageID: messages[0].info.id }))
  expect(wrong).toMatchObject({ text: null, failure: "stale" })
  expect(predictions).toHaveLength(1)
}, 30_000)

test("导入遇到无效子记录时整笔回滚，分块摘要不符时清除暂存", async () => {
  await using target = await tmpdir({ git: true })
  const route = "/chipmate/colleague-archive"
  const owner = "异常导入测试"
  const root = SessionID.make("ses_rollback_fixture")
  const archive = Buffer.concat([
    ...encodeRow("sessions", { id: root, parent: null, title: "不应保留的会话", created: 1 }),
    ...encodeRow("parts", {
      id: "prt_invalid",
      session: root,
      message: "msg_missing",
      created: 1,
      data: { type: "text", text: "正文" },
    }),
  ])
  const manifest = {
    title: "异常会话",
    bytes: archive.length,
    chunks: 1,
    digest: createHash("sha256").update(archive).digest("hex"),
  }
  const before = await json(call(target.path, "/session"))
  const receive = (key: string, digest = manifest.digest) =>
    json(
      call(target.path, route, {
        action: "receive",
        owner,
        key,
        manifest: { ...manifest, digest },
      }),
    )
  const invalid = await receive("c".repeat(64))
  const append = (id: string) =>
    json(call(target.path, route, { action: "append", owner, id, index: 0, data: archive.toString("base64") }))
  try {
    await append(invalid.id)
    await json(call(target.path, route, { action: "seal", owner, id: invalid.id }))
    expect((await call(target.path, route, { action: "import", owner, id: invalid.id })).status).toBe(400)
    expect(await json(call(target.path, "/session"))).toEqual(before)
  } finally {
    await json(call(target.path, route, { action: "drop", owner, id: invalid.id }))
  }

  const corrupt = await receive("d".repeat(64), "0".repeat(64))
  await append(corrupt.id)
  expect((await call(target.path, route, { action: "seal", owner, id: corrupt.id })).status).toBe(400)
  expect(
    (await call(target.path, route, { action: "page", owner, id: corrupt.id, cursor: { offset: 0, skip: 0 } })).status,
  ).toBe(404)
})

test("分页分享超过 128 MiB 会话，续传后原子保存并继续提问", async () => {
  let requestBytes = 0
  let suppliedHistory = false
  let suppliedImageHistory = false
  let sentTools: string[] = []
  const previousAnswer = "开头参数 START_38169。" + "该项用于区分采样。".repeat(550) + "末尾参数 TAIL_9247。"
  using model = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const body = await request.text()
      requestBytes = Buffer.byteLength(body)
      const tools: { function?: { name?: string } }[] = JSON.parse(body).tools ?? []
      sentTools = tools.flatMap((tool) => tool.function?.name ?? [])
      suppliedHistory ||= body.includes("启动参数 1497") && body.includes(previousAnswer) &&
        body.includes("中间证据 MIDDLE_63824 RING=0x2f18") && body.includes("请继续解释")
      suppliedImageHistory ||= body.includes("请结合图片核对") && body.includes("data:image/") && body.includes(previousAnswer)
      const chunk = (delta: Record<string, string>, finish_reason: string | null = null) =>
        "data: " +
        JSON.stringify({
          id: "large-share",
          object: "chat.completion.chunk",
          model: "test-model",
          choices: [{ index: 0, delta, finish_reason }],
        }) +
        "\n\n"
      return new Response(
        chunk({ role: "assistant" }) + chunk({ content: "已继续说明" }) + chunk({}, "stop") + "data: [DONE]\n\n",
        {
          headers: { "content-type": "text/event-stream" },
        },
      )
    },
  })
  await using source = await tmpdir({ git: true })
  const config = testProviderConfig(new URL("/v1", model.url).href)
  await using target = await tmpdir({
    git: true,
    config: {
      ...config,
      provider: { test: { ...config.provider.test, models: {
        "test-model": {
          ...config.provider.test.models["test-model"], attachment: true,
          limit: { context: 24_000, output: 2_048 }, modalities: { input: ["text", "image"], output: ["text"] },
        },
      } } },
      permission: { "*": "deny" },
    },
  })
  const root = SessionID.make((await json(call(source.path, "/session", { title: "长会话" }))).id)
  const child = SessionID.make((await json(call(source.path, "/session", { title: "末尾子任务", parentID: root }))).id)
  const first = MessageID.ascending()
  const last = MessageID.ascending()
  const answer = MessageID.ascending()
  const toolStep = MessageID.ascending()
  const sub = MessageID.ascending()
  const data = {
    role: "user",
    agent: "build",
    time: { created: 1 },
    model: { providerID: "test", modelID: "test-model" },
  } as const
  await AppRuntime.runPromise(
    Effect.gen(function* () {
      const { db } = yield* Database.Service
      for (const [id, session_id, time_created] of [
        [first, root, 1],
        [last, root, 2],
        [sub, child, 3],
      ] as const)
        yield* db.insert(MessageTable).values({ id, session_id, time_created, data }).run()
      yield* db.insert(MessageTable).values({
        id: answer, session_id: root, time_created: 3,
        data: {
          role: "assistant", parentID: last, agent: "build", mode: "build",
          modelID: "test-model", providerID: "test", path: { cwd: source.path, root: source.path },
          cost: 0, tokens: { input: 999_999, output: 1, reasoning: 0, cache: { read: 0, write: 0 } },
          time: { created: 3, completed: 4 }, finish: "stop",
        } as never,
      }).run()
      yield* db.insert(MessageTable).values({
        id: toolStep, session_id: root, time_created: 2,
        data: {
          role: "assistant", parentID: last, agent: "build", mode: "build",
          modelID: "test-model", providerID: "test", path: { cwd: source.path, root: source.path },
          cost: 0, tokens: { input: 10, output: 1, reasoning: 0, cache: { read: 0, write: 0 } },
          time: { created: 2, completed: 3 }, finish: "tool-calls",
        } as never,
      }).run()
      for (let index = 0; index < 4; index++) {
        yield* db
          .insert(PartTable)
          .values({
            id: PartID.ascending(),
            session_id: root,
            message_id: index === 0 ? toolStep : first,
            time_created: index,
            data: {
              type: "tool",
              tool: "read",
              callID: `large-${index}`,
              state: {
                status: "completed",
                input: {},
                output: index === 0
                  ? "startup MIDDLE_63824 已开始\n" + "a".repeat(16 * MiB - 8) + "中间证据 MIDDLE_63824 RING=0x2f18" + "a".repeat(16 * MiB - 1) + "尾部0文"
                  : "a".repeat(32 * MiB + 17) + `尾部${index}文`,
                title: "长工具结果",
                metadata: {},
                time: { start: 1, end: 2 },
              },
            } as never,
          })
          .run()
      }
      for (let index = 0; index < 8; index++) {
        yield* db
          .insert(PartTable)
          .values({
            id: PartID.ascending(),
            session_id: root,
            message_id: first,
            time_created: index + 4,
            data: {
              type: "file",
              filename: `附件-${index}.png`,
              mime: "image/png",
              url: "data:image/png;base64," + "A".repeat(2 * MiB),
            } as never,
          })
          .run()
      }
      yield* db
        .insert(PartTable)
        .values([
          {
            id: PartID.ascending(),
            session_id: root,
            message_id: last,
            data: { type: "text", text: "启动参数 1497" } as never,
          },
          {
            id: PartID.ascending(),
            session_id: root,
            message_id: answer,
            data: { type: "text", text: previousAnswer } as never,
          },
          {
            id: PartID.ascending(),
            session_id: child,
            message_id: sub,
            data: { type: "text", text: "子任务结束记录" } as never,
          },
        ])
        .run()
      yield* db
        .insert(TodoTable)
        .values({ session_id: child, content: "检查子任务结果", status: "completed", priority: "high", position: 0 })
        .run()
    }).pipe(Effect.orDie),
  )

  const route = "/chipmate/colleague-archive"
  const owner = "发送方"
  const receiveOwner = "接收方"
  const draft = await json(call(source.path, route, { action: "prepare", owner, sessionID: root }))
  const ops = (input: Record<string, unknown>) => json(call(source.path, route, { owner, id: draft.id, ...input }))
  expect(draft.manifest.bytes).toBeGreaterThan(128 * MiB)
  expect(draft.manifest.bytes).toBeLessThan(129 * MiB)
  expect(draft.volumes).toBeGreaterThan(1)
  const firstPage = await ops({ action: "page", cursor: { offset: 0, skip: 0 } })
  expect(firstPage.entries[0].row.title).toBe("长会话")
  const fragment = await ops({ action: "page", cursor: firstPage.next })
  expect(fragment.entries[0].kind).toBe("fragment")
  expect(Buffer.byteLength(fragment.entries[0].text)).toBeLessThanOrEqual(96 * 1024)
  expect(
    (
      await call(source.path, route, {
        action: "page",
        owner: receiveOwner,
        id: draft.id,
        cursor: { offset: 0, skip: 0 },
      })
    ).status,
  ).toBe(404)

  const receive = { owner: receiveOwner, action: "receive", key: "b".repeat(64), manifest: draft.manifest }
  const stage = await json(call(target.path, route, receive))
  const targetOp = (input: Record<string, unknown>) =>
    json(call(target.path, route, { owner: receiveOwner, id: stage.id, ...input }))
  try {
    expect((await call(target.path, route, { owner: receiveOwner, id: stage.id, action: "import" })).status).toBe(400)
    for (let index = 0; index < draft.manifest.chunks; index++) {
      const { data } = await ops({ action: "chunk", index })
      const append = { action: "append", index, data }
      await targetOp(append)
      if (index === 2) {
        expect(await json(call(target.path, route, receive))).toEqual({ id: stage.id, next: 3 })
        expect(await targetOp(append)).toEqual({ next: 3 })
      }
    }
    await targetOp({ action: "seal" })
    const end = await targetOp({ action: "page", mode: "last", cursor: { offset: 0, skip: 0 } })
    expect(JSON.stringify(end.entries)).toContain("子任务结束记录")
    const [saved, duplicate] = await Promise.all([targetOp({ action: "import" }), targetOp({ action: "import" })])
    expect(saved.id).toBe(duplicate.id)
    await AppRuntime.runPromise(
      Effect.gen(function* () {
        const { db } = yield* Database.Service
        const result = yield* db
          .select({
            bytes: sql<number>`length(json_extract(${PartTable.data}, '$.state.output'))`,
            suffix: sql<string>`substr(json_extract(${PartTable.data}, '$.state.output'), -4)`,
          })
          .from(PartTable)
          .where(and(eq(PartTable.session_id, saved.id), sql`json_extract(${PartTable.data}, '$.type')='tool'`))
          .orderBy(PartTable.time_created)
          .all()
        expect(result.map((row) => row.bytes)).toEqual([
          32 * MiB - 9 + "startup MIDDLE_63824 已开始\n中间证据 MIDDLE_63824 RING=0x2f18尾部0文".length,
          ...Array(3).fill(32 * MiB + 21),
        ])
        expect(result.at(-1)?.suffix).toBe("尾部3文")
      }).pipe(Effect.orDie),
    )
    const continued = await json(
      call(target.path, "/session/" + saved.id + "/message", {
        agent: "build",
        model: { providerID: "test", modelID: "test-model" },
        tools: { recall: false, chipmate_local_recall: false },
        parts: [{
          type: "text",
          text: "请继续解释上一条和 startup 日志中的 MIDDLE_63824\n" + "日志检查已结束。 ".repeat(520),
        }],
      }),
    )
    expect(JSON.stringify(continued)).toContain("已继续说明")
    expect(suppliedHistory).toBe(true)
    expect(sentTools).not.toContain("recall")
    expect(sentTools).not.toContain("chipmate_local_recall")
    expect(requestBytes).toBeLessThan(256 * 1024)

    const image = await Bun.file(new URL("../../tool/fixtures/large-image.png", import.meta.url)).arrayBuffer()
    await json(call(target.path, "/session/" + saved.id + "/message", {
      agent: "build",
      model: { providerID: "test", modelID: "test-model" },
      parts: [
        { type: "text", text: "请结合图片核对上一轮参数。" },
        { type: "file", mime: "image/png", filename: "sample.png", url: "data:image/png;base64," + Buffer.from(image).toString("base64") },
      ],
    }))
    expect(suppliedImageHistory).toBe(true)
  } finally {
    await ops({ action: "drop" })
    await targetOp({ action: "drop" })
  }
}, 90_000)

test("两个接收预览共用断点，关闭一个不会中断另一个预览或保存", async () => {
  await using target = await tmpdir({ git: true })
  const route = "/chipmate/colleague-archive"
  const owner = "双预览"
  const archive = Buffer.concat([...encodeRow("sessions", {
    id: "ses_preview_test", parent: null, title: "双预览内容", created: 1,
  })])
  const receive = {
    owner, action: "receive", key: "b".repeat(64),
    manifest: { title: "双预览内容", bytes: archive.length, chunks: 1, digest: createHash("sha256").update(archive).digest("hex") },
  }
  const first = await json(call(target.path, route, { ...receive, consumer: "a".repeat(36) }))
  const second = await json(call(target.path, route, { ...receive, consumer: "b".repeat(36) }))
  expect(second.id).not.toBe(first.id)
  await json(call(target.path, route, { owner, id: first.id, action: "append", index: 0, data: archive.toString("base64") }))
  expect(await json(call(target.path, route, { ...receive, consumer: "b".repeat(36) }))).toEqual({ id: second.id, next: 1 })
  await json(call(target.path, route, { owner, id: second.id, action: "seal" }))
  await json(call(target.path, route, { owner, id: first.id, action: "drop" }))
  const cursor = { offset: 0, skip: 0 }
  expect((await call(target.path, route, { owner, id: first.id, action: "page", cursor })).status).toBe(404)
  expect(JSON.stringify(await json(call(target.path, route, { owner, id: second.id, action: "page", cursor })))).toContain("双预览内容")
  const saved = await json(call(target.path, route, { owner, id: second.id, action: "import" }))
  expect(await json(call(target.path, route, { owner, id: second.id, action: "import" }))).toEqual(saved)
  await json(call(target.path, route, { owner, id: second.id, action: "drop" }))
  expect((await call(target.path, route, { owner, id: second.id, action: "page", cursor })).status).toBe(404)
})

test("重复的错误码能定位到含诊断值的原文，选段位置按 Unicode 字符计数", () => {
  const head = "CHK_3517 已开始\n" + "🐛 普通进度 CHK_3517\n".repeat(10_000)
  const diagnosis = "CHK_3517 处理值 RING=0x2f18"
  const body = head + diagnosis + "\n" + "普通进度\n".repeat(1000) + "CHK_3517 已结束"
  const excerpt = colleagueExcerpt({ body, prefix: null }, ["CHK_3517"], 96)
  expect(excerpt.matches.length).toBeLessThanOrEqual(3)
  const selected = excerpt.matches.find(({ text }) => text.includes(diagnosis))
  expect(selected).toBeDefined()
  expect(selected!.offset + [...selected!.text.slice(0, selected!.text.indexOf(diagnosis))].length).toBe([...head].length)
  expect(excerpt.total).toBe([...body].length)
})

test("分享差异随会话树原子发布，按文件读取和再次分享时保留原文", async () => {
  await using target = await tmpdir({ git: true })
  const route = "/chipmate/colleague-archive"
  const owner = "差异保存测试"
  const root = "ses_diff_source"
  const child = "ses_diff_child"
  const patch = "@@ -0,0 +1 @@\n+" + "差异🐛".repeat(75_000)
  const diff = { file: "src/sample.txt", additions: 1, deletions: 0, status: "added", patch }
  const archive = Buffer.concat([
    ...encodeRow("sessions", { id: root, parent: null, title: "根会话", created: 1, diffs: [diff] }),
    ...encodeRow("sessions", { id: child, parent: root, title: "子会话", created: 2, diffs: [{ ...diff, file: "src/child.txt" }] }),
  ])
  const chunk = 512 * 1024
  const manifest = { title: "原文差异", bytes: archive.length, chunks: Math.ceil(archive.length / chunk), digest: createHash("sha256").update(archive).digest("hex") }
  const staged = await json(call(target.path, route, { action: "receive", owner, key: "e".repeat(64), manifest }))
  const send = (action: string, args = {}) => json(call(target.path, route, { owner, id: staged.id, action, ...args }))
  try {
    for (let index = 0; index < manifest.chunks; index++) {
      await send("append", { index, data: archive.subarray(index * chunk, (index + 1) * chunk).toString("base64") })
    }
    await send("seal")
    await send("import-start")
    expect(await json(call(target.path, "/session"))).toEqual([])
    const saved = await send("import")
    expect((await send("import-commit")).id).toBe(saved.id)
    const children = await json(call(target.path, "/session/" + saved.id + "/children"))
    expect(children).toHaveLength(1)
    const headers = await json(call(target.path, "/session/" + saved.id + "/diff"))
    expect(headers).toEqual([{ ...diff, patch: "" }])
    for (const [id, file] of [[saved.id, diff.file], [children[0].id, "src/child.txt"]]) {
      const details = await json(call(target.path, "/session/" + id + "/diff?full=true&file=" + encodeURIComponent(file)))
      expect(details).toEqual([{ ...diff, file }])
    }
    const sent = await json(call(target.path, "/chipmate/session/" + saved.id + "/colleague-share"))
    expect(sent.sessions.map((row: { diffs: { patch: string }[] }) => createHash("sha256").update(row.diffs[0]!.patch).digest("hex")))
      .toEqual(Array(2).fill(createHash("sha256").update(patch).digest("hex")))
  } finally {
    await send("drop")
  }
}, 30_000)

test("小图按普通会话的预算估算，自动精简后的重放从原文取回当前问题的证据", async () => {
  const diagnosis = "RING=0x2f18"
  const photo = "iVBORw0KGgoAAAANSUhEUgAAAKAAAABkCAIAAACO1KzYAAABAklEQVR4nO3RUQkAIBTAwBfCGGaz/6cpRBgHF2CwWfsQNt8LeMrgOIPjDI4zOM7gOIPjDI4zOM7gOIPjDI4zOM7gOIPjDI4zOM7gOIPjDI4zOM7gOIPjDI4zOM7gOIPjDI4zOM7gOIPjDI4zOM7gOIPjDI4zOM7gOIPjDI4zOM7gOIPjDI4zOM7gOIPjDI4zOM7gOIPjDI4zOM7gOIPjDI4zOM7gOIPjDI4zOM7gOIPjDI4zOM7gOIPjDI4zOM7gOIPjDI4zOM7gOIPjDI4zOM7gOIPjDI4zOM7gOIPjDI4zOM7gOIPjDI4zOM7gOIPjDI4zOM7gOIPjDI4zOM7gOIPjLuvpfXe+7rZRAAAAAElFTkSuQmCC"
  const wire: string[] = []
  const original = "检查参数 SIGNAL_38169，检查码 CHK_3517 已开始\n" + "abc123456789 ".repeat(6000) +
    "中段 CHK_3517 处理值 " + diagnosis + " xyz34567890 ".repeat(6000)
  using model = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(request) {
      const body = await request.text()
      wire.push(body)
      const chunk = (delta: Record<string, string>, finish_reason: string | null = null) => "data: " + JSON.stringify({
        id: "colleague-replay", object: "chat.completion.chunk", model: "test-model", choices: [{ index: 0, delta, finish_reason }],
      }) + "\n\n"
      return new Response(chunk({ role: "assistant" }) +
        chunk({ content: JSON.stringify(JSON.parse(body).messages.at(-1))?.includes("请输出完整测试日志") ? original : "已完成本轮核对。" }) +
        chunk({}, "stop") + "data: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } })
    },
  })
  const config = (context: number) => {
    const base = testProviderConfig(new URL("/v1", model.url).href)
    return { ...base, permission: { "*": "deny" as const }, provider: { test: { ...base.provider.test,
      models: { "test-model": { ...base.provider.test.models["test-model"], attachment: true,
        limit: { context, output: context > 100_000 ? 64_000 : 2048 },
        modalities: { input: ["text", "image"] as ("text" | "image")[], output: ["text"] as "text"[] },
      } },
    } } }
  }
  await using source = await tmpdir({ git: true, config: config(256_000) })
  await using visual = await tmpdir({ git: true, config: config(16_000) })
  await using target = await tmpdir({ git: true, config: { ...config(24_000), compaction: { threshold_percent: 60 } } })
  const modelID = { providerID: "test", modelID: "test-model" }
  const ask = (directory: string, session: string, text: string, images = 0) => json(call(directory, "/session/" + session + "/message", {
    agent: "build", model: modelID,
    parts: [{ type: "text", text }, ...Array.from({ length: images }, (_, index) => ({
      type: "file", mime: "image/png", filename: index + ".png", url: "data:image/png;base64," + photo,
    }))],
  }))
  const root = (await json(call(source.path, "/session", { title: "原文依据" }))).id
  await ask(source.path, root, "请输出完整测试日志")
  const snapshot = await json(call(source.path, "/chipmate/session/" + root + "/colleague-share"))
  const save = async (directory: string, digit: string) =>
    (await json(call(directory, "/chipmate/session/colleague-import", { key: digit.repeat(64), snapshot }))).id
  await ask(visual.path, await save(visual.path, "1"), "请结合图片复述上一轮检查参数。", 4)
  expect(wire.at(-1)).toContain("SIGNAL_38169")
  expect(wire.at(-1)?.match(/data:image\/png/gu)).toHaveLength(4)

  const shared = await save(target.path, "2")
  await ask(target.path, shared, "请核对另一段执行轨迹。" + "prep:no-hit. ".repeat(1700))
  expect(wire.at(-1)).not.toContain(diagnosis)
  const before = wire.length
  const answer = await ask(target.path, shared, "请参考我的新日志解释 CHK_3517 的具体处理参数。\n" + "round:okay. ".repeat(1750))
  expect(answer.info.error).toBeUndefined()
  expect(wire.slice(before).length).toBeGreaterThanOrEqual(2)
  expect(wire[before]).toContain(diagnosis)
  expect(wire.at(-1)).toContain(diagnosis)
  expect(wire.at(-1)).toContain("分享原文")
  await ask(target.path, shared, "重新开始另一项核对。")
  expect(wire.at(-1)).not.toContain("分享原文")
}, 30_000)

test("分享副本的精简和长输入续问都使用导入原文", async () => {
  const marker = "ORIGINAL_38169"
  const requests: string[] = []
  let incomplete = false
  using model = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const body = await request.text()
      requests.push(body)
      const chunk = (delta: Record<string, string>, finish_reason: string | null = null) =>
        "data: " + JSON.stringify({
          id: "share-context", object: "chat.completion.chunk", model: "test-model",
          choices: [{ index: 0, delta, finish_reason }],
        }) + "\n\n"
      return new Response(
        chunk({ role: "assistant" }) +
          chunk({ content: body.includes(marker) ? "确认原始参数 " + marker : "当前请求缺少原始参数" }) +
          chunk({}, incomplete ? "length" : "stop") + "data: [DONE]\n\n",
        { headers: { "content-type": "text/event-stream" } },
      )
    },
  })
  const config = testProviderConfig(new URL("/v1", model.url).href)
  config.provider.test.models["test-model"].limit = { context: 256_000, output: 2_048 }
  const modelID = { providerID: "test", modelID: "test-model" }
  await using source = await tmpdir({ git: true, config })
  await using target = await tmpdir({ git: true, config: { ...config, permission: { "*": "deny" } } })
  const root = (await json(call(source.path, "/session", { title: "会话证据" }))).id
  const ask = (directory: string, session: string, question: string) =>
    json(call(directory, "/session/" + session + "/message", {
      agent: "build", model: modelID, parts: [{ type: "text", text: question }],
    }))
  for (let index = 0; index < 5; index++) {
    await ask(source.path, root, index === 0 ? "项目最早确认的参数是 " + marker : `请确认第 ${index} 项`)
  }
  const route = "/chipmate/colleague-archive"
  const sender = { owner: "新协议发送方" }
  const receiver = { owner: "新协议接收方" }
  const draft = await json(call(source.path, route, { ...sender, action: "prepare", sessionID: root }))
  const receive = async (digit: string) => {
    const stage = await json(call(target.path, route, {
      ...receiver, action: "receive", key: digit.repeat(64), manifest: draft.manifest,
    }))
    const send = (input: object) => call(target.path, route, { ...receiver, id: stage.id, ...input })
    for (let index = 0; index < draft.manifest.chunks; index++) {
      const { data } = await json(call(source.path, route, { ...sender, id: draft.id, action: "chunk", index }))
      await json(send({ action: "append", index, data }))
    }
    await json(send({ action: "seal" }))
    return send
  }
  const save = async (digit: string) => {
    const send = await receive(digit)
    await json(send({ action: "import-start" }))
    let ready = false
    for (let attempt = 0; attempt < 100 && !ready; attempt++) {
      ready = (await json(send({ action: "import-status" }))).ready
      if (!ready) await Bun.sleep(20)
    }
    expect(ready).toBe(true)
    const saved = await json(send({ action: "import-commit" }))
    await json(send({ action: "drop" }))
    return saved.id as string
  }
  try {
    const cancel = await receive("8")
    await json(cancel({ action: "import-start" }))
    await json(cancel({ action: "import-cancel" }))
    expect((await cancel({ action: "import-commit" })).status).toBe(404)
    expect((await json(call(target.path, "/session"))).length).toBe(0)
    await json(cancel({ action: "drop" }))

    const saved = await save("9")
    const first = requests.length
    for (let turn = 0; turn < 2; turn++) {
      await json(call(target.path, "/session/" + saved + "/summarize", modelID))
      expect(requests.slice(first).at(-1)).toContain(marker)
    }
    const answer = await ask(target.path, saved, "精简后最早确认的参数是什么？")
    expect(JSON.stringify(answer.parts)).toContain(marker)

    const recovered = await save("b")
    incomplete = true
    try {
      await json(call(target.path, "/session/" + recovered + "/summarize", modelID))
    } finally {
      incomplete = false
    }
    await ask(target.path, recovered, "请找回精简失败前的原始依据。")
    expect(requests.findLast((body) => body.includes("请找回精简失败前"))).toContain("项目最早确认的参数是 " + marker)

    const automatic = await save("c")
    const since = requests.length
    await json(call(target.path, "/session/" + automatic + "/summarize", { ...modelID, auto: true }))
    expect(requests.slice(since).some((body) => body.includes("项目最早确认的参数是 " + marker))).toBe(true)

    const fresh = await save("a")
    const question = "请根据日志核对上一轮参数。\n" + "loop complete, runtime gate passed\n".repeat(6_000)
    const long = await ask(target.path, fresh, question)
    expect(requests.findLast((body) => body.includes("runtime gate passed"))).toContain(marker)
    expect(JSON.stringify(long.parts)).toContain(marker)
  } finally {
    await json(call(source.path, route, { ...sender, id: draft.id, action: "drop" }))
  }
}, 30_000)
