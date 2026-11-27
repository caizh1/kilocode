import assert from "node:assert/strict"
import { Window } from "happy-dom"
import { AgentRequirementsProvider, useAgentRequirements } from "../../webview-ui/src/context/agent-requirements"
import { render } from "solid-js/web"

const window = new Window({ url: "http://localhost" })
Object.assign(globalThis, { window, document: window.document })

const agent = "skill-test"
const directory = "/project"
const scheduled = new Map<number, () => void>()
let sequence = 0
let calls = 0
let ready = false
let receive: (message: unknown) => void
globalThis.setTimeout = ((callback: () => void) => {
  scheduled.set(++sequence, callback)
  return sequence
}) as typeof setTimeout
globalThis.clearTimeout = ((handle: number) => scheduled.delete(handle)) as typeof clearTimeout
Object.assign(globalThis, {
  requirementsHost: {
    useConfig: () => ({ config: () => ({ experimental: { agent_requirements: true } }) }),
    useServer: () => ({ workspaceDirectory: () => directory }),
    useSession: () => ({ selectedAgent: () => agent, currentSessionID: () => "session" }),
    useVSCode: () => ({
      onMessage(listener: typeof receive) {
        receive = listener
        return () => { receive = () => undefined }
      },
      postMessage(message: { type: string; force: boolean }) {
        assert.equal(message.type, "requestAgentRequirements")
        assert.equal(message.force, calls > 0)
        calls++
        queueMicrotask(() => receive({
          type: "agentRequirementsLoaded",
          sessionID: "session",
          result: {
            agent,
            directory,
            enabled: true,
            state: ready ? "ready" : "blocked",
            skills: [{ name: "openspec-propose", ...(ready ? { status: "ready" } : { status: "error", reason: "recovery" }) }],
            mcps: [],
            vscode_extensions: [],
          },
        }))
      },
    }),
  },
})

function Send() {
  const requirements = useAgentRequirements()
  return <button disabled={requirements.blocked()}>发送</button>
}

const dispose = render(() => <AgentRequirementsProvider><Send /></AgentRequirementsProvider>, document.body)
await Promise.resolve()
assert.equal(calls, 1)
assert.equal(document.querySelector("button")?.disabled, true)
ready = true
assert.equal(scheduled.size, 1, "待恢复状态应在同一界面自动复查")
for (const [id, run] of scheduled) {
  scheduled.delete(id)
  run()
}
await Promise.resolve()
assert.equal(calls, 2)
assert.equal(document.querySelector("button")?.disabled, false)
dispose()
assert.equal(scheduled.size, 0)
