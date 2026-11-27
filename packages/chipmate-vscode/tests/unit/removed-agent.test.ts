import { describe, expect, it } from "bun:test"

const { ChipMateProvider } = await import("../../src/ChipMateProvider")

describe("已移除的 Agent", () => {
  it("过滤旧入口并继续向界面提供普通 Agent", async () => {
    const messages: unknown[] = []
    const client = {
      app: {
        agents: async () => ({
          data: [
            { name: "deepseek-harness", mode: "primary" },
            { name: "code", mode: "primary" },
            { name: "ask", mode: "primary" },
          ],
        }),
      },
    }
    const provider = new ChipMateProvider({} as never, { getClient: () => client, unregisterVisible: () => {}, unregisterAttached: () => {} } as never)
    const internal = provider as unknown as {
      webview: { postMessage(message: unknown): Promise<unknown> }
      fetchAndSendAgents(): Promise<void>
    }
    internal.webview = { postMessage: async (message) => messages.push(message) }

    await internal.fetchAndSendAgents()

    expect(messages).toContainEqual({
      type: "agentsLoaded",
      agents: [expect.objectContaining({ name: "code" }), expect.objectContaining({ name: "ask" })],
      allAgents: [expect.objectContaining({ name: "code" }), expect.objectContaining({ name: "ask" })],
      defaultAgent: "code",
    })
    provider.dispose()
  })
})
