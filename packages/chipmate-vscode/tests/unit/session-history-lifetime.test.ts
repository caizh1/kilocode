import { expect, test } from "bun:test"
import { ChipMateProvider } from "../../src/ChipMateProvider"
import type { ExtensionMessage } from "../../webview-ui/src/types/messages"

type Page = { data: []; response: Response }
type History = {
  handleLoadMessages(id: string, options: { mode: "prepend" | "reconcile" }): Promise<void>
  releaseHistory(id: string, generation: number): void
  historyLoads: Map<string, Set<AbortController>>
}

function fixture() {
  const requests: { signal?: AbortSignal; resolve(page: Page): void }[] = []
  const sent: ExtensionMessage[] = []
  const state = {
    historyGenerations: new Map(),
    historyLoads: new Map(),
    syncedChildSessions: new Set(),
    trackedSessionIds: new Set(["ses_a", "ses_b"]),
    lastReconciledAt: new Map(),
    streams: { drop() {} },
    client: {
      session: {
        messages: (_input: unknown, options: { signal?: AbortSignal }) =>
          new Promise<Page>((resolve) => requests.push({ signal: options.signal, resolve })),
      },
    },
    getWorkspaceDirectory: () => "/测试项目",
    postMessage: (message: ExtensionMessage) => sent.push(message),
    resetMessageCosts() {},
    recoverPendingPrompts() {},
    connectionService: { recordMessageSessionId() {} },
  }
  const provider = Object.create(ChipMateProvider.prototype) as History
  for (const [key, value] of Object.entries(state)) Object.defineProperty(provider, key, { value, writable: true })
  const page = () => ({ data: [] as [], response: new Response(null) })
  return { provider, requests, sent, page }
}

test("关闭只取消所属会话，迟到的历史不能复活，新一代仍可读取", async () => {
  const { provider, requests, sent, page } = fixture()
  const old = provider.handleLoadMessages("ses_a", { mode: "prepend" })
  const other = provider.handleLoadMessages("ses_b", { mode: "reconcile" })
  provider.releaseHistory("ses_a", 1)
  expect(requests[0].signal?.aborted).toBe(true)
  expect(requests[1].signal?.aborted).toBe(false)
  const reopened = provider.handleLoadMessages("ses_a", { mode: "prepend" })
  requests[0].resolve(page())
  await old
  expect(sent).toHaveLength(0)
  expect(provider.historyLoads.has("ses_a")).toBe(true)
  requests[2].resolve(page())
  requests[1].resolve(page())
  await Promise.all([reopened, other])
  expect(
    sent
      .filter((message) => message.type === "messagesLoaded")
      .map((message) => [message.sessionID, message.generation]),
  ).toEqual([
    ["ses_a", 1],
    ["ses_b", 0],
  ])
  expect(provider.historyLoads.size).toBe(0)
})
