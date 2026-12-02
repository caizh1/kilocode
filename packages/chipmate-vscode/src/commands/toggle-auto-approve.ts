import { registerEnterpriseCommand } from "../services/enterprise-login"
import * as vscode from "vscode"
import type { Event, ChipMateClient } from "@chipmate/sdk/v2/client"
import type { ChipMateConnectionService } from "../services/cli-backend/connection-service"

/**
 * Callback that resolves the correct working directory for a session.
 * For worktree sessions this returns the worktree path; otherwise the workspace root.
 */
export type DirectoryResolver = (sessionId?: string) => string

/**
 * Returns every unique directory the extension tracks
 * (workspace root + all registered worktree paths).
 */
export type AllDirectories = () => string[]
type Asked = Extract<Event, { type: "permission.asked" }>

export interface AutoApproveController {
  active(): boolean
  approve(event: Asked, directory?: string): Promise<boolean>
  toggle(desired?: boolean): Promise<boolean>
  onChange(listener: (active: boolean) => void): { dispose(): void }
}

const CONFIG = "chipmate.v2.autoApprove"
const KEY = "enabled"

/**
 * Runtime auto-accept toggle for permissions.
 *
 * Instead of writing to the CLI config, the attention coordinator delegates
 * `permission.asked` events here and auto-replies "once". This avoids config-layer
 * issues (merged vs global, sparse defaults) and works even when the sidebar is closed.
 */
export function registerToggleAutoApprove(
  context: vscode.ExtensionContext,
  connectionService: ChipMateConnectionService,
  resolve: DirectoryResolver,
  directories: AllDirectories,
): AutoApproveController {
  let active = readActive()
  // Bumped on disable to invalidate in-flight enable drains
  let generation = 0
  const listeners = new Set<(active: boolean) => void>()

  const notify = () => {
    for (const listener of listeners) listener(active)
  }

  const toggle = async (desired?: boolean) => {
    const next = desired ?? !active
    if (next === active) return active
    const snapshot = ++generation
    active = next
    notify()
    try {
      await vscode.workspace.getConfiguration(CONFIG).update(KEY, next, target())
    } catch (err) {
      if (snapshot === generation) {
        active = readActive()
        generation++
        notify()
      }
      throw err
    }
    if (snapshot !== generation) return active

    // 主输入框直接显示宿主确认的策略，命令面板仍使用原生通知。
    if (desired === undefined) vscode.window.showInformationMessage(active ? "Auto-approve enabled" : "Auto-approve disabled")
    if (!active) return active
    // Drain any already-pending permission requests across all tracked directories
    const client = tryGetClient(connectionService)
    if (!client) return active
    for (const dir of directories()) {
      if (generation !== snapshot) break
      try {
        const { data: pending } = await client.permission.list({ directory: dir }, { throwOnError: true })
        for (const req of pending) {
          if (generation !== snapshot) break
          await client.permission
            .reply({ requestID: req.id, directory: dir, reply: "once" }, { throwOnError: true })
            .catch((err) => {
              console.error("[ChipMate New] toggleAutoApprove: failed to drain pending:", err)
            })
        }
      } catch (err) {
        console.error("[ChipMate New] toggleAutoApprove: failed to list pending permissions:", err)
      }
    }

    return active
  }

  const approve = async (event: Asked, directory?: string) => {
    if (!active) return false
    const client = tryGetClient(connectionService)
    if (!client) return false
    const dir =
      directory ?? connectionService.getPermissionDirectory(event.properties.id) ?? resolve(event.properties.sessionID)
    return client.permission
      .reply({ requestID: event.properties.id, directory: dir, reply: "once" }, { throwOnError: true })
      .then(
        () => true,
        (err) => {
          console.error("[ChipMate New] toggleAutoApprove: failed to auto-reply:", err)
          return false
        },
      )
  }

  context.subscriptions.push(
    vscode.workspace.onDidChangeConfiguration((event) => {
      if (!event.affectsConfiguration(`${CONFIG}.${KEY}`)) return
      const next = readActive()
      if (next === active) return
      active = next
      generation++
      notify()
    }),
  )

  context.subscriptions.push(registerEnterpriseCommand("chipmate.v2.toggleAutoApprove", () => toggle()))

  return {
    active: () => active,
    approve,
    toggle,
    onChange(listener) {
      listeners.add(listener)
      let disposed = false
      return {
        dispose() {
          if (disposed) return
          disposed = true
          listeners.delete(listener)
        },
      }
    },
  }
}

function readActive(): boolean {
  return vscode.workspace.getConfiguration(CONFIG).get(KEY, false)
}

function target(): vscode.ConfigurationTarget {
  const info = vscode.workspace.getConfiguration(CONFIG).inspect<boolean>(KEY)
  if (info?.workspaceFolderValue !== undefined) return vscode.ConfigurationTarget.WorkspaceFolder
  if (info?.workspaceValue !== undefined) return vscode.ConfigurationTarget.Workspace
  return vscode.ConfigurationTarget.Global
}

function tryGetClient(connectionService: ChipMateConnectionService): ChipMateClient | undefined {
  try {
    return connectionService.getClient()
  } catch {
    return undefined
  }
}
