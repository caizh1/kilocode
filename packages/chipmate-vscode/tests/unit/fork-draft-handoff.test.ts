import { afterEach, describe, expect, it } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Session } from "@chipmate/sdk/v2/client"
import { ChipMateProvider } from "../../src/ChipMateProvider"
import { SessionForkCoordinator } from "../../src/services/session-fork/coordinator"
import { SessionSurfaceCoordinator } from "../../src/services/session-surface/coordinator"

const temporary: string[] = []
const cleanup: Array<() => void> = []
afterEach(async () => {
  cleanup
    .splice(0)
    .reverse()
    .forEach((dispose) => dispose())
  await Promise.all(temporary.splice(0).map((directory) => rm(directory, { recursive: true, force: true })))
})

function session(id: string): Session {
  return {
    id,
    slug: id,
    title: "分支草稿交接验收",
    projectID: "project",
    directory: "/repo",
    version: "1",
    time: { created: 1, updated: 1 },
  } as Session
}

describe("分支会话草稿交接", () => {
  for (const coordinated of [true, false]) {
    for (const kind of ["sidebar", "main-editor"] as const) {
      it(`${coordinated ? "协调器" : "兼容路径"}从${kind}分支时保留原会话写入权`, async () => {
        const directory = await mkdtemp(join(tmpdir(), "chipmate-fork-draft-"))
        temporary.push(directory)
        const pending = new Map<string, unknown>()
        const context = {
          globalStorageUri: { fsPath: directory },
          workspaceState: {
            get: (key: string, fallback: unknown) => pending.get(key) ?? fallback,
            update: async (key: string, value: unknown) => void pending.set(key, value),
          },
        }
        const source = session("source")
        const fork = session("fork")
        const sourceKey = { kind: "session" as const, id: source.id }
        const forkKey = { kind: "session" as const, id: fork.id }
        const surfaces = new SessionSurfaceCoordinator(context as never)
        cleanup.push(() => surfaces.dispose())
        const client = {
          backgroundProcess: { stopSession: async () => ({}) },
          session: {
            status: async () => ({ data: {} }),
            fork: async () => ({ data: fork }),
            messages: async () => ({ data: [] }),
            promptAsync: async () => ({}),
          },
        }
        const connection = {
          getClient: () => client,
          unregisterVisible: () => {},
          unregisterAttached: () => {},
        }
        const forks = coordinated ? new SessionForkCoordinator(context as never, connection as never) : undefined
        if (forks) cleanup.push(() => forks.dispose())
        if (kind === "main-editor") {
          surfaces.registerSurface({ id: "sidebar", kind: "sidebar", post: () => {} })
        }
        const id = kind === "sidebar" ? "sidebar" : "main:source"
        const provider = new ChipMateProvider({} as never, connection as never, undefined, {
          surface: { id, kind, coordinator: surfaces, ...(kind === "main-editor" ? { pinnedKey: sourceKey } : {}) },
          sessionForks: forks,
        })
        cleanup.push(() => provider.dispose())
        const messages: Array<Record<string, unknown>> = []
        let receive!: (message: Record<string, unknown>) => Promise<void>
        let delivered!: () => void
        const delivery = new Promise<void>((resolve) => (delivered = resolve))
        const internal = provider as unknown as {
          webview: { postMessage: (message: Record<string, unknown>) => Promise<boolean> }
          setupWebviewMessageHandler: (webview: never) => void
          currentSession: Session | null
          contextSessionID: string | undefined
        }
        const webview = {
          postMessage: async (message: Record<string, unknown>) => {
            messages.push(message)
            if (message.type === "sessionForked") delivered()
            return true
          },
          onDidReceiveMessage: (listener: typeof receive) => {
            receive = listener
            return { dispose: () => {} }
          },
        }
        internal.webview = webview
        internal.setupWebviewMessageHandler(webview as never)
        provider.registerSession(source, true)
        if (kind === "main-editor") surfaces.claimMain(sourceKey, id)
        const owner = surfaces.stateForSurface(id)?.token
        expect(owner).toBeDefined()
        messages.length = 0

        await receive({
          type: "forkSession",
          sessionId: source.id,
          afterMessageId: "answer-1",
          sessionSurfaceToken: owner,
        })
        await delivery

        expect(messages.filter((message) => message.type === "sessionForked")).toEqual([
          { type: "sessionForked", sessionID: fork.id, forkedFromID: source.id },
        ])
        expect(messages).toContainEqual(
          expect.objectContaining({ type: "sessionCreated", session: expect.objectContaining({ id: fork.id }) }),
        )
        // 对应 LocalTabs.switchActive 的真实宿主契约：先保存旧草稿，再切换。
        const content = {
          boxId: "prompt:source",
          text: "原会话未发送草稿",
          reviewComments: [],
          images: [],
          references: ["@src/main.ts"],
          inputScrollTop: 36,
        }
        await receive({
          type: "sessionSurface.draft.update",
          key: sourceKey,
          clientSeq: 1,
          token: owner!,
          content,
        })
        await receive({
          type: "sessionSurface.draft.flush",
          key: sourceKey,
          clientSeq: 1,
          token: owner!,
        })
        expect(messages.some((message) => message.type === "sessionSurface.draft.rejected")).toBeFalse()
        expect((await surfaces.draftSnapshot(sourceKey)).content).toEqual(content)
        expect(internal.currentSession?.id).toBe(source.id)
        expect(internal.contextSessionID).toBe(source.id)
        expect(surfaces.stateForSurface(id)?.token).toEqual(owner)

        if (kind === "sidebar") {
          await receive({ type: "sessionSurface.active", key: forkKey })
          const next = surfaces.stateForSurface(id)?.token
          expect(next).toBeDefined()
          await receive({
            type: "sessionSurface.draft.update",
            key: forkKey,
            clientSeq: 2,
            token: next!,
            content: { ...content, boxId: "prompt:fork", text: "在分支中继续" },
          })
          expect((await surfaces.draftSnapshot(forkKey)).content.text).toBe("在分支中继续")
          expect(
            surfaces.authorize(id, { type: "sendMessage", sessionID: fork.id, sessionSurfaceToken: next }),
          ).toBeTrue()
          expect(
            surfaces.authorize(id, { type: "sendMessage", sessionID: source.id, sessionSurfaceToken: owner }),
          ).toBeFalse()
        }
        expect(messages.filter((message) => message.type === "sessionSurface.draft.ack").length).toBeGreaterThanOrEqual(
          2,
        )
      })
    }
  }
})
