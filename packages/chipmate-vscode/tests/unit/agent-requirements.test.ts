import { describe, expect, it } from "bun:test"
import type { ChipMateClient } from "@chipmate/sdk/v2/client"
import {
  applyVSCodeExtensionRequirements,
  requirementDirectory,
  requirementKey,
  type BackendAgentRequirementResult,
  type HostAgentRequirementResult,
} from "../../src/chipmate-provider/agent-requirements"
import { AgentRequirementsController } from "../../src/chipmate-provider/agent-requirements-controller"
import { keepAgentRequirementsResult } from "../../webview-ui/src/context/agent-requirements-state"

const root = "/repo"

function result(input: Partial<BackendAgentRequirementResult> = {}): BackendAgentRequirementResult {
  return {
    agent: "demo",
    directory: root,
    enabled: true,
    state: "ready",
    skills: [],
    mcps: [],
    vscode_extensions: [],
    ...input,
  }
}

function client(value: BackendAgentRequirementResult | (() => BackendAgentRequirementResult)) {
  const calls: Array<{ agent: string; directory: string }> = []
  const api = {
    chipmate: {
      agentRequirements: async (parameters: { agent: string; directory: string }) => {
        calls.push(parameters)
        return { data: typeof value === "function" ? value() : value }
      },
    },
  } as unknown as ChipMateClient
  return { calls, api }
}

function controller(
  input: {
    api?: ChipMateClient | null
    posts?: unknown[]
    sessions?: ReadonlyMap<string, string>
    worktrees?: () => readonly string[]
    extensions?: ReadonlySet<string>
    subscribe?: (listener: () => void) => { dispose(): void }
  } = {},
) {
  const posts = input.posts ?? []
  return new AgentRequirementsController({
    post: (message) => posts.push(message),
    client: () => input.api ?? null,
    connected: () => true,
    generation: () => 1,
    root: () => root,
    folders: () => [root, "/workspace"],
    project: () => root,
    sessions: () => input.sessions ?? new Map(),
    worktrees: input.worktrees,
    extension: (id) => input.extensions?.has(id),
    subscribe: input.subscribe,
    error: (error) => (error instanceof Error ? error.message : String(error)),
  })
}

describe("agent requirement helpers", () => {
  it("builds stable cache keys from normalized directories", () => {
    expect(requirementKey("demo", "/repo/./subdir")).toBe(requirementKey("demo", "/repo/subdir"))
    expect(requirementKey("other", "/repo/subdir")).not.toBe(requirementKey("demo", "/repo/subdir"))
  })

  it("scopes requests to active workspace, session, and worktree directories", () => {
    const sessions = new Map([["session-1", "/repo/.chipmate/worktrees/one"]])
    const base = {
      workspaceDirectory: root,
      workspaceDirectories: ["/workspace"],
      projectDirectory: root,
      sessionDirectories: sessions,
      worktreeDirectories: () => ["/repo/.chipmate/worktrees/two"],
    }

    expect(requirementDirectory({ ...base, requested: "/repo" })).toBe(root)
    expect(requirementDirectory({ ...base, requested: "/repo/.chipmate/worktrees/one", sessionID: "session-1" })).toBe(
      "/repo/.chipmate/worktrees/one",
    )
    expect(requirementDirectory({ ...base, requested: "/repo/.chipmate/worktrees/two" })).toBe(
      "/repo/.chipmate/worktrees/two",
    )
    expect(requirementDirectory({ ...base, requested: "/other" })).toBeUndefined()
  })

  it("adds VS Code extension statuses and blocks ready backend results when extensions are missing", () => {
    const checked = applyVSCodeExtensionRequirements(
      result({
        vscode_extensions: [
          { name: "Ready Extension", id: "publisher.ready" },
          { name: "Missing Extension", id: "publisher.missing" },
        ],
      }),
      (id) => id === "publisher.ready",
    )

    expect(checked.state).toBe("blocked")
    expect(checked.vscode_extensions).toEqual([
      { name: "Ready Extension", id: "publisher.ready", status: "ready" },
      { name: "Missing Extension", id: "publisher.missing", status: "missing" },
    ])
  })
})

describe("agent requirement webview state", () => {
  const blocked: HostAgentRequirementResult = {
    ...result({ state: "blocked", skills: [{ name: "skill", status: "missing" }] }),
    vscode_extensions: [],
  }

  it("preserves ready, blocked, and error results only for the same agent and directory", () => {
    expect(keepAgentRequirementsResult(blocked, "demo", root)).toBe(true)
    expect(keepAgentRequirementsResult({ ...blocked, state: "error" }, "demo", root)).toBe(true)
    expect(keepAgentRequirementsResult({ ...blocked, state: "ready" }, "demo", root)).toBe(true)
    expect(keepAgentRequirementsResult({ ...blocked, state: "disabled" }, "demo", root)).toBe(false)
    expect(keepAgentRequirementsResult(blocked, "other", root)).toBe(false)
    expect(keepAgentRequirementsResult(blocked, "demo", "/other")).toBe(false)
  })
})

describe("AgentRequirementsController", () => {
  it("在侧聊发送与面板载入同时检查时复用同一个请求", async () => {
    const backend = client(result())
    const requirements = controller({ api: backend.api })

    await Promise.all([
      requirements.assertAgentRequirements("demo", root),
      requirements.fetch({ agent: "demo", directory: root, force: true }),
    ])

    expect(backend.calls).toEqual([{ agent: "demo", directory: root }])
  })

  it("面板绑定期间检查失效时用最新要求确认侧聊能否发送", async () => {
    let checked = 0
    const backend = client(() => checked++ === 0 ? result() : result({ state: "blocked" }))
    const requirements = controller({ api: backend.api })

    const sending = requirements.assertAgentRequirements("demo", root)
    requirements.clear()

    await expect(sending).rejects.toThrow("Agent requirements are not met")
    expect(backend.calls).toHaveLength(2)
  })

  it("caches fetched results until invalidated", async () => {
    const posts: unknown[] = []
    const backend = client(result())
    const requirements = controller({ api: backend.api, posts })

    await requirements.fetch({ agent: "demo", directory: root })
    await requirements.fetch({ agent: "demo", directory: root })
    requirements.clear()
    await requirements.fetch({ agent: "demo", directory: root })

    expect(backend.calls).toEqual([
      { agent: "demo", directory: root },
      { agent: "demo", directory: root },
    ])
    expect(
      posts.filter((message) => (message as { type?: string }).type === "agentRequirementsInvalidated"),
    ).toHaveLength(1)
  })

  it("手动补齐 Skill 后原会话发送时重新核对缺失项", async () => {
    const posts: unknown[] = []
    let installed = false
    const backend = client(() =>
      result({
        state: installed ? "ready" : "blocked",
        skills: [{ name: "openspec-propose", status: installed ? "ready" : "missing" }],
      }),
    )
    const requirements = controller({ api: backend.api, posts })
    await requirements.fetch({ agent: "demo", directory: root })
    expect(posts.at(-1)).toMatchObject({ result: { state: "blocked" } })
    installed = true
    await expect(requirements.assertAgentRequirements("demo", root)).resolves.toBeUndefined()
    await requirements.fetch({ agent: "demo", directory: root })
    expect(posts.at(-1)).toMatchObject({ result: { state: "ready" } })
    expect(backend.calls).toHaveLength(2)
  })

  it("posts scope mismatch errors for inactive directories", async () => {
    const posts: unknown[] = []
    const backend = client(result())
    const requirements = controller({ api: backend.api, posts })

    await requirements.fetch({ agent: "demo", directory: "/other" })

    expect(backend.calls).toEqual([])
    expect(posts.at(-1)).toMatchObject({
      type: "agentRequirementsLoaded",
      result: { state: "error", error: { code: "scope_mismatch" } },
    })
  })

  it("clears requirements when the extension subscription fires", async () => {
    const posts: unknown[] = []
    let listener: (() => void) | undefined
    let disposed = false
    const backend = client(result())
    const requirements = controller({
      api: backend.api,
      posts,
      subscribe: (fn) => {
        listener = fn
        return { dispose: () => void (disposed = true) }
      },
    })

    await requirements.fetch({ agent: "demo", directory: root })
    posts.length = 0
    listener?.()
    requirements.dispose()

    expect(posts).toEqual([{ type: "agentRequirementsInvalidated" }])
    expect(disposed).toBe(true)
  })

  it("asserts and reports blocked requirements before host sends", async () => {
    const posts: unknown[] = []
    const backend = client(
      result({
        vscode_extensions: [{ name: "Missing Extension", id: "publisher.missing" }],
      }),
    )
    const requirements = controller({ api: backend.api, posts })

    await expect(requirements.assertAgentRequirements("demo", root)).rejects.toThrow(
      "VS Code extension Missing Extension",
    )
    expect(posts.at(-1)).toMatchObject({
      type: "agentRequirementsLoaded",
      result: { state: "blocked", vscode_extensions: [{ status: "missing" }] },
    })
  })

  it("preserves a document feature-unavailable error from the backend", async () => {
    const posts: unknown[] = []
    const backend = client(
      result({
        agent: "document",
        state: "blocked",
        error: { code: "feature_unavailable", message: "Document RAG 已关闭" },
      }),
    )
    const requirements = controller({ api: backend.api, posts })

    await expect(requirements.assertAgentRequirements("document", root)).rejects.toThrow("Document RAG 已关闭")
    expect(posts.at(-1)).toMatchObject({
      type: "agentRequirementsLoaded",
      result: { state: "blocked", error: { code: "feature_unavailable" } },
    })
  })
})
