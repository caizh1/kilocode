import { expect, test } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import type { Session } from "@chipmate/sdk/v2/client"
import { ChipMateProvider } from "../../src/ChipMateProvider"
import { SessionSurfaceCoordinator } from "../../src/services/session-surface/coordinator"

type Internals = {
  webview: { postMessage: (message: unknown) => Promise<boolean> }
  sendEarlySideChat: (text: string, messageID: string) => Promise<void>
}

test.each([false, true])("侧聊首发等待共享连接并复核写入权限 ownershipChanged=%s", async (changed) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "chipmate-side-send-"))
  const coordinator = new SessionSurfaceCoordinator({ globalStorageUri: { fsPath: directory } } as never)
  try {
    const key = { kind: "draft", id: "side-pending:operation" } as const
    const session = { id: "ses_side", directory } as Session
    const messageID = `msg_${"1".repeat(48)}`
    const prompts: unknown[] = []
    const posts: unknown[] = []
    const client = {
      session: {
        async promptAsync(input: { sessionID: string; messageID: string }) {
          prompts.push({ sessionID: input.sessionID, messageID: input.messageID })
          return {
            response: new Response(null, {
              status: 202,
              headers: { "x-chipmate-prompt-state": "saved", "x-chipmate-prompt-saved": "1" },
            }),
          }
        },
      },
    }
    let connected = false
    const service = {
      getClient: () => {
        if (!connected) throw new Error("连接恢复中")
        return client
      },
      getClientAsync: async (target: string) => {
        expect(target).toBe(directory)
        await Promise.resolve()
        connected = true
        if (changed) coordinator.claimSidebar(key)
        return client
      },
      recordMessageSessionId: () => undefined,
    }
    const pending = {
      parent: "ses_parent", operationID: "operation", directory,
      prepare: async () => session, onBound: () => undefined,
    }
    const provider = new ChipMateProvider({} as never, service as never, undefined, {
      pendingSideChat: pending,
      surface: {
        id: "main-editor", kind: "main-editor", coordinator, pinnedKey: key,
      },
    })
    const internal = provider as unknown as Internals
    internal.webview = {
      postMessage: async (message) => {
        if ((message as { type: string }).type === "sideChat.composerResult") posts.push(message)
        return true
      },
    }
    coordinator.bindSurface("main-editor", key)
    coordinator.claimMain(key, "main-editor")
    provider.setPreparedSideBackend(pending.prepare())

    await internal.sendEarlySideChat("测试侧聊首发", messageID)

    expect(prompts).toEqual(changed ? [] : [{ sessionID: session.id, messageID }])
    expect(posts).toEqual(changed
      ? [{ type: "sideChat.composerResult", error: "会话暂不可写入，请重试。草稿已保留。" }]
      : [{ type: "sideChat.composerResult", ok: true }])
  } finally {
    coordinator.dispose()
    await rm(directory, { recursive: true, force: true })
  }
})
