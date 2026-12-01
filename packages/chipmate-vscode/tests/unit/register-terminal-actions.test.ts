import { afterEach, describe, expect, it } from "bun:test"
import { clearChatSurface, focusChatSurface } from "../../src/services/code-actions/focused-surface"
import * as vscode from "vscode"
import { getTerminalContents } from "../../src/services/terminal/context"
import { registerTerminalActions } from "../../src/services/code-actions/register-terminal-actions"

type Command = (...args: unknown[]) => unknown

type Api = typeof vscode & {
  commands: {
    registerCommand: (command: string, callback: Command) => { dispose(): void }
    executeCommand: (...args: unknown[]) => Promise<void>
  }
}

const api = vscode as Api
const original = {
  register: api.commands.registerCommand,
  execute: api.commands.executeCommand,
}

function setup(active = false) {
  const commands = new Map<string, Command>()
  const executed: unknown[][] = []
  const events: string[] = []
  const posts: unknown[] = []
  const waits: string[] = []
  const context = { subscriptions: [] as Array<{ dispose(): void }> } as vscode.ExtensionContext
  const provider = {
    postMessage: (msg: unknown) => {
      events.push("post")
      posts.push(msg)
    },
    waitForReady: async () => {
      events.push("wait")
      waits.push("provider")
    },
  }
  const agent = {
    isActive: () => active,
    waitForReady: async () => true,
    postMessage: (msg: unknown) => {
      events.push("post")
      posts.push(msg)
    },
  }

  api.commands.registerCommand = (command, callback) => {
    commands.set(command, callback)
    return { dispose: () => undefined }
  }
  api.commands.executeCommand = async (...args) => {
    events.push("focus")
    executed.push(args)
  }

  if (active) focusChatSurface(agent as never)
  registerTerminalActions(context, provider as never)

  return { commands, events, executed, posts, waits }
}

afterEach(() => {
  clearChatSurface()
  api.commands.registerCommand = original.register
  api.commands.executeCommand = original.execute
})

describe("registerTerminalActions", () => {
  it("reveals the sidebar before adding terminal output to context", async () => {
    const state = setup()

    await state.commands.get("chipmate.v2.terminalAddToContext")?.({ selection: "bun test" })

    expect(state.events).toEqual(["focus", "wait", "post", "post"])
    expect(state.executed).toEqual([["chipmate.v2.SidebarProvider.focus"]])
    expect(state.waits).toEqual(["provider"])
    expect(state.posts).toEqual([
      {
        type: "appendChatBoxMessage",
        text: "\nTerminal output:\n```\nbun test\n```",
      },
      { type: "action", action: "focusInput" },
    ])
  })

  it("adds terminal output to the active Agent Manager without revealing the sidebar", async () => {
    const state = setup(true)

    await state.commands.get("chipmate.v2.terminalAddToContext")?.({ selection: "bun test" })

    expect(state.events).toEqual(["post", "post"])
    expect(state.executed).toEqual([])
    expect(state.waits).toEqual([])
    expect(state.posts).toEqual([
      {
        type: "appendChatBoxMessage",
        text: "\nTerminal output:\n```\nbun test\n```",
      },
      { type: "action", action: "focusInput" },
    ])
  })
})

it("终端菜单与聊天并发采集时原剪贴板只在清理结束后移交", async () => {
  const state = setup(true)
  const original = vscode.window.activeTerminal
  const clipboard = vscode.env.clipboard
  const copied = Promise.withResolvers<void>()
  const resume = Promise.withResolvers<void>()
  let value = "原始剪贴板"
  let count = 0
  Object.assign(vscode.window, { activeTerminal: {} })
  Object.assign(vscode.env, { clipboard: { readText: async () => value, writeText: async (text: string) => { value = text } } })
  api.commands.executeCommand = async (command: string) => {
    if (!command.endsWith(".copySelection")) return
    value = ++count === 1 ? "聊天样本\n" : "菜单样本\n"
    if (count === 1) { copied.resolve(); await resume.promise }
  }
  try {
    const chat = getTerminalContents()
    await copied.promise
    const menu = state.commands.get("chipmate.v2.terminalAddToContext")!({})
    await Bun.sleep(0)
    expect(count).toBe(1)
    resume.resolve()
    expect((await chat).content).toBe("聊天样本")
    await menu
    expect(JSON.stringify(state.posts)).toContain("菜单样本")
    expect(JSON.stringify(state.posts)).not.toContain("原始剪贴板")
    expect(value).toBe("原始剪贴板")
  } finally {
    resume.resolve()
    Object.assign(vscode.window, { activeTerminal: original })
    Object.assign(vscode.env, { clipboard })
  }
})

it("从终端引用内容时，保留最近操作的编辑器聊天", async () => {
  const state = setup()
  const received: unknown[] = []
  const editor = {
    getCurrentSessionId: () => "侧聊",
    waitForReady: async () => true,
    postMessage: (message: unknown) => received.push(message),
  }
  focusChatSurface(editor as never)
  await state.commands.get("chipmate.v2.terminalAddToContext")?.({ selection: "侧聊的终端内容" })
  expect(state.posts).toHaveLength(0)
  expect(state.executed).toHaveLength(0)
  expect(received).toHaveLength(2)
  expect(received[0]).toMatchObject({ type: "appendChatBoxMessage" })
})
