import { testProviderConfig } from "../../lib/test-provider"
import { afterEach, expect, test } from "bun:test"
import { existsSync } from "node:fs"
import { Database } from "@opencode-ai/core/database/database"
import { MessageTable, PartTable, SessionTable } from "@opencode-ai/core/session/sql"
import { eq } from "drizzle-orm"
import { Effect } from "effect"
import { AppRuntime } from "../../../src/effect/app-runtime"
import { SessionID } from "../../../src/session/schema"
import * as HttpApiApp from "../../../src/server/routes/instance/httpapi/server"
import { disposeAllInstances, tmpdir } from "../../fixture/fixture"

afterEach(disposeAllInstances)

function call(directory: string, path: string, payload?: unknown) {
  const url = new URL(path, "http://localhost")
  url.searchParams.set("directory", directory)
  return HttpApiApp.webHandler().handler(
    new Request(url, {
      ...(payload
        ? { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(payload) }
        : {}),
    }),
    HttpApiApp.context,
  )
}

test("对方可导入会话树与工具结果，重试只保存一次且不应用历史差异", async () => {
  await using source = await tmpdir({ git: true })
  const wire: string[] = []
  using model = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      wire.push(await request.text())
      const chunk = (delta: Record<string, string>, finish_reason: string | null = null) =>
        "data: " +
        JSON.stringify({
          id: "colleague-test",
          object: "chat.completion.chunk",
          model: "test-model",
          choices: [{ index: 0, delta, finish_reason }],
        }) +
        "\n\n"
      return new Response(
        chunk({ role: "assistant" }) + chunk({ content: "启动参数为 1497" }) + chunk({}, "stop") + "data: [DONE]\n\n",
        { headers: { "content-type": "text/event-stream" } },
      )
    },
  })
  await using target = await tmpdir({ git: true, config: testProviderConfig(new URL("/v1", model.url).href) })
  const original = await call(source.path, "/session", { title: "排查启动失败" })
  expect(original.status).toBe(200)
  const root = SessionID.make((await original.json()).id)
  const session = await call(source.path, "/session", { title: "检查启动参数", parentID: root })
  expect(session.status).toBe(200)
  const child = SessionID.make((await session.json()).id)
  const ids = ["msg_colleague_user", "msg_colleague_ai", "msg_colleague_child"] as const
  await AppRuntime.runPromise(
    Effect.gen(function* () {
      const { db } = yield* Database.Service
      const person = {
        role: "user",
        agent: "build",
        time: { created: 1 },
        model: { providerID: "test", modelID: "test" },
        system: "不传输这段隐藏配置",
      }
      const answer = {
        role: "assistant",
        parentID: ids[0],
        agent: "build",
        mode: "build",
        modelID: "test",
        providerID: "test",
        path: { cwd: source.path, root: source.path },
        cost: 2,
        tokens: { input: 1, output: 1, reasoning: 0, cache: { read: 0, write: 0 } },
        time: { created: 2, completed: 3 },
        finish: "stop",
      }
      yield* db
        .update(SessionTable)
        .set({
          summary_diffs: [
            {
              file: "unexpected.txt",
              additions: 1,
              deletions: 0,
              status: "added",
              patch:
                "diff --git a/unexpected.txt b/unexpected.txt\nnew file mode 100644\n--- /dev/null\n+++ b/unexpected.txt\n@@ -0,0 +1 @@\n+仅供阅读\n",
            },
          ],
        })
        .where(eq(SessionTable.id, root))
        .run()
        .pipe(Effect.orDie)
      yield* db
        .insert(MessageTable)
        .values([
          { id: ids[0] as never, session_id: root, time_created: 1, data: person as never },
          { id: ids[1] as never, session_id: root, time_created: 2, data: answer as never },
          { id: ids[2] as never, session_id: child, time_created: 3, data: person as never },
        ])
        .run()
        .pipe(Effect.orDie)
      yield* db
        .insert(PartTable)
        .values([
          {
            id: "prt_colleague_text" as never,
            message_id: ids[0] as never,
            session_id: root,
            time_created: 1,
            data: { type: "text", text: "核对启动参数" } as never,
          },
          {
            id: "prt_colleague_file" as never,
            message_id: ids[0] as never,
            session_id: root,
            time_created: 2,
            data: {
              type: "file",
              filename: "启动记录.png",
              mime: "image/png",
              url: "data:image/png;base64,VEVTVA==",
            } as never,
          },
          {
            id: "prt_colleague_tool" as never,
            message_id: ids[1] as never,
            session_id: root,
            time_created: 3,
            data: {
              type: "tool",
              tool: "task",
              callID: "call_fixture",
              state: {
                status: "completed",
                input: { description: "读取配置" },
                output: "启动参数为 1497",
                title: "检查参数",
                metadata: { sessionId: child },
                time: { start: 2, end: 3 },
              },
            } as never,
          },
          {
            id: "prt_colleague_child" as never,
            message_id: ids[2] as never,
            session_id: child,
            time_created: 4,
            data: { type: "text", text: "子任务记录" } as never,
          },
        ])
        .run()
        .pipe(Effect.orDie)
    }),
  )
  const endpoint = `/chipmate/session/${root}/colleague-share`
  const exported = await call(source.path, endpoint)
  expect(exported.status).toBe(200)
  const snapshot = await exported.json()
  expect(JSON.stringify(snapshot)).toContain("启动参数为 1497")
  expect(JSON.stringify(snapshot)).toContain("启动记录.png")
  expect(JSON.stringify(snapshot)).not.toContain("VEVTVA==")
  expect(JSON.stringify(snapshot)).not.toContain("不传输这段隐藏配置")
  expect((await call(target.path, endpoint)).status).toBe(404)

  const request = { key: "a".repeat(64), snapshot }
  const route = "/chipmate/session/colleague-import"
  const results = await Promise.all([call(target.path, route, request), call(target.path, route, request)])
  for (const res of results) expect(res.status, await res.clone().text()).toBe(200)
  const [copy, repeated] = await Promise.all(results.map((response) => response.json()))
  expect(copy.id).toBe(repeated.id)
  expect(copy.id).not.toBe(root)
  expect(copy.directory).toBe(target.path)
  const copied = await call(target.path, `/session/${copy.id}/message`)
  expect(copied.status).toBe(200)
  const open = await copied.json()
  expect(open).toHaveLength(2)
  expect(JSON.stringify(open)).toContain("启动参数为 1497")
  const tool = open[1].parts[0]
  expect(tool.state.metadata.sessionId).not.toBe(child)
  const copiedChild = await call(target.path, `/session/${tool.state.metadata.sessionId}/message`)
  expect(JSON.stringify(await copiedChild.json())).toContain("子任务记录")
  const answer = await call(target.path, `/session/${copy.id}/message`, {
    agent: "build",
    model: { providerID: "test", modelID: "test-model" },
    parts: [{ type: "text", text: "之前工具读到了什么启动参数？" }],
  })
  expect(answer.status, await answer.clone().text()).toBe(200)
  expect(
    wire.some((entry) => entry.includes("启动参数为 1497") && entry.includes("之前工具读到了什么启动参数？")),
  ).toBe(true)
  expect(await answer.text()).toContain("启动参数为 1497")
  expect(existsSync(`${target.path}/unexpected.txt`)).toBe(false)
})
