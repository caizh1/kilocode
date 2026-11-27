/** @jsxImportSource solid-js */

import { createContext, createEffect, createMemo, createSignal, onCleanup, useContext } from "solid-js"
import type { Accessor, ParentComponent } from "solid-js"
import { useConfig } from "./config"
import { useServer } from "./server"
import { useSession } from "./session"
import { useVSCode } from "./vscode"
import type { AgentRequirementResult } from "../types/messages"
import { keepAgentRequirementsResult } from "./agent-requirements-state"

export interface AgentRequirementsContextValue {
  result: Accessor<AgentRequirementResult | undefined>
  checking: Accessor<boolean>
  blocked: Accessor<boolean>
  visible: Accessor<boolean>
}

export const AgentRequirementsContext = createContext<AgentRequirementsContextValue>()

function checkOnSend(item: AgentRequirementResult["skills"][number]) {
  return item.status === "missing" || item.reason === "incomplete" || item.reason === "updating"
}

export const AgentRequirementsProvider: ParentComponent = (props) => {
  const vscode = useVSCode()
  const session = useSession()
  const server = useServer()
  const config = useConfig()
  const [result, setResult] = createSignal<AgentRequirementResult>()
  const [revision, setRevision] = createSignal(0)
  const [pending, setPending] = createSignal(false)
  const [requested, setRequested] = createSignal("")
  const [visibleDocument, setVisibleDocument] = createSignal(!document.hidden)
  const visibility = () => setVisibleDocument(!document.hidden)
  document.addEventListener("visibilitychange", visibility)
  onCleanup(() => document.removeEventListener("visibilitychange", visibility))

  const enabled = () => config.config().experimental?.agent_requirements === true
  const agent = () => session.selectedAgent()
  const directory = () => server.workspaceDirectory()
  const key = () => `${directory()}\0${agent()}\0${session.currentSessionID() ?? ""}`
  const active = (value: { agent: string; directory: string }) =>
    value.agent === agent() && value.directory === directory()

  const request = (force = false) => {
    if (!enabled() || !agent() || !directory()) return
    setPending(true)
    vscode.postMessage({
      type: "requestAgentRequirements",
      agent: agent(),
      force,
      directory: directory(),
      sessionID: session.currentSessionID(),
    })
  }

  const unsubscribe = vscode.onMessage((message) => {
    if (message.type === "agentRequirementsLoaded") {
      if (!active(message.result) || (message.sessionID && message.sessionID !== session.currentSessionID())) return
      setPending(false)
      setResult(message.result)
      return
    }

    if (message.type === "agentRequirementsInvalidated") {
      setRequested("")
      setRevision((value) => value + 1)
    }
  })

  createEffect(() => {
    revision()
    if (!enabled()) {
      setRequested("")
      setPending(false)
      setResult(undefined)
      return
    }

    const next = key()
    if (!agent() || !directory() || next === requested()) return
    setRequested(next)
    setPending(true)
    if (!keepAgentRequirementsResult(result(), agent(), directory())) setResult(undefined)
    request()
  })

  createEffect(() => {
    const current = result()
    if (!enabled() || !current || !active(current) || pending() || !visibleDocument()) return
    const updating = current.skills.some((item) => item.reason === "updating")
    if (!current.skills.some((item) => checkOnSend(item) || item.reason === "recovery" || item.reason === "unavailable"))
      return
    const timer = setTimeout(() => request(true), updating ? 1_000 : 5_000)
    onCleanup(() => clearTimeout(timer))
  })

  const checking = createMemo(() => enabled() && pending())
  const blocked = createMemo(() => {
    if (!enabled()) return false
    const current = result()
    if (!current) return true
    if (
      current.state === "blocked" &&
      !current.error &&
      current.skills.some(checkOnSend) &&
      current.skills.every((item) => item.status === "ready" || checkOnSend(item)) &&
      current.mcps.every((item) => item.status === "ready") &&
      current.vscode_extensions.every((item) => item.status === "ready")
    )
      return false
    return current.state === "blocked" || current.state === "error"
  })
  const visible = createMemo(() => {
    const current = result()
    return current?.state === "blocked" || current?.state === "error"
  })

  onCleanup(unsubscribe)

  return (
    <AgentRequirementsContext.Provider value={{ result, checking, blocked, visible }}>
      {props.children}
    </AgentRequirementsContext.Provider>
  )
}

export function useAgentRequirements(): AgentRequirementsContextValue {
  const value = useContext(AgentRequirementsContext)
  if (!value) throw new Error("useAgentRequirements must be used within an AgentRequirementsProvider")
  return value
}
