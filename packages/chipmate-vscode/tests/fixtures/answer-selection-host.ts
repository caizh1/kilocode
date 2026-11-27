import { mkdtemp } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createChipMateClient } from "@chipmate/sdk/v2/client"
import { ChipMateProvider } from "../../src/ChipMateProvider"
import type { ExtensionMessage, WebviewMessage } from "../../webview-ui/src/types/messages"

// 接入源码后端与真实扩展消息分发，模型端使用固定响应以便重复验证。
const directory = await mkdtemp(join(tmpdir(), "chipmate-selection-project-"))
const client = createChipMateClient({ baseUrl: "http://127.0.0.1:47651", directory })
const response =
  "第一段回答，包含**重点文字**。\n\n第二段回答，保留中文和标点。\n\n```typescript\nconst 名称 = '示例'\n  console.log(名称)\n```\n\n| 项目 | 结果 |\n|---|---|\n| 引用 | 完整保留 |"
const modelInputs: unknown[] = []

type Bridge = {
  setupWebviewMessageHandler(webview: unknown): void
  resolveSession(): Promise<{ sid: string; dir: string }>
  gatherEditorContext(): Promise<undefined>
  getWorkspaceDirectory(): string
  postMessage(message: ExtensionMessage): void
  requirements: { assertAgentRequirements(): Promise<void> }
  checkpoints: { get(): Promise<void> }
}

async function messages(sessionID: string) {
  const result = await client.session.messages({ sessionID, directory }, { throwOnError: true })
  return result.data.map((message) => ({ ...message.info, parts: message.parts }))
}

const server = Bun.serve({
  hostname: "127.0.0.1",
  port: 47652,
  async fetch(request) {
    const url = new URL(request.url)
    const headers = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "content-type" }
    if (request.method === "OPTIONS") return new Response(null, { headers })
    if (url.pathname === "/v1/chat/completions") {
      modelInputs.push(await request.json())
      const chunks = [
        { choices: [{ index: 0, delta: { role: "assistant", content: response }, finish_reason: null }] },
        {
          choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
          usage: { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 },
        },
      ]
      const data = chunks
        .map(
          (chunk) =>
            `data: ${JSON.stringify({ id: "chatcmpl-selection", object: "chat.completion.chunk", created: 1, model: "selection-model", ...chunk })}\n\n`,
        )
        .join("")
      return new Response(`${data}data: [DONE]\n\n`, { headers: { "Content-Type": "text/event-stream" } })
    }
    if (url.pathname === "/received") return Response.json(modelInputs, { headers })
    if (url.pathname === "/bootstrap") {
      const created = await client.session.create({ directory, title: "引用闭环验证" }, { throwOnError: true })
      const session = created.data
      await client.session.prompt(
        {
          sessionID: session.id,
          directory,
          model: { providerID: "selection-test", modelID: "selection-model" },
          agent: "ask",
          parts: [{ type: "text", text: "给出用于引用验证的回答" }],
        },
        { throwOnError: true },
      )
      return Response.json({ session, messages: await messages(session.id) }, { headers })
    }
    if (url.pathname === "/submit") {
      const message = (await request.json()) as Extract<WebviewMessage, { type: "sendMessage" }>
      const replies: ExtensionMessage[] = []
      let handler: ((message: WebviewMessage) => Promise<void>) | undefined
      const provider = new ChipMateProvider(
        { subscriptions: [] } as never,
        {
          getClient: () => client,
          unregisterVisible() {},
          unregisterAttached() {},
          recordMessageSessionId() {},
        } as never,
      )
      const bridge = provider as unknown as Bridge
      bridge.resolveSession = async () => ({ sid: message.sessionID!, dir: directory })
      bridge.gatherEditorContext = async () => undefined
      bridge.getWorkspaceDirectory = () => directory
      bridge.requirements.assertAgentRequirements = async () => {}
      bridge.checkpoints.get = async () => {}
      bridge.postMessage = (message) => replies.push(message)
      bridge.setupWebviewMessageHandler({
        onDidReceiveMessage: (receive: typeof handler) => {
          handler = receive
          return { dispose() {} }
        },
      })
      if (!handler) throw new Error("扩展消息分发器未注册")
      await handler({ ...message, providerID: "selection-test", modelID: "selection-model", agent: "ask" })
      const stored = await messages(message.sessionID!)
      provider.dispose()
      return Response.json({ replies, messages: stored }, { headers })
    }
    return new Response("未找到测试入口", { status: 404, headers })
  },
})
console.log(`引用验证宿主已启动 http://127.0.0.1:${server.port}`)
