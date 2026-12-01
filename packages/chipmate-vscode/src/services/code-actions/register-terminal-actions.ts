import { chatCommand, chatKey, focusedChatSurface } from "./focused-surface"
import * as vscode from "vscode"
import type { ChipMateProvider } from "../../ChipMateProvider"
import { createPrompt } from "./support-prompt"
import { getTerminalContents } from "../terminal/context"

export function registerTerminalActions(
  context: vscode.ExtensionContext,
  provider: ChipMateProvider,
): void {
  const target = () => focusedChatSurface() ?? provider
  const register = chatCommand(target)
  const reveal = async () => {
    await vscode.commands.executeCommand("chipmate.v2.SidebarProvider.focus")
    await provider.waitForReady()
  }

  context.subscriptions.push(
    register("chipmate.v2.terminalAddToContext", async (args: any) => {
      const view = target()
      const session = chatKey(view)
      let content = args?.selection as string | undefined
      if (!content) {
        content = (await getTerminalContents(-1)).content
      }
      if (!content) {
        vscode.window.showInformationMessage("No terminal content available. Select text in the terminal first.")
        return
      }
      const prompt = createPrompt("TERMINAL_ADD_TO_CONTEXT", {
        terminalContent: content,
        userInput: "",
      })
      if (target() !== view || chatKey(view) !== session) return
      if (view === provider) await reveal()
      else if ((await view.waitForReady()) === false) return
      if (target() !== view || chatKey(view) !== session) return
      view.postMessage({ type: "appendChatBoxMessage", text: prompt })
      view.postMessage({ type: "action", action: "focusInput" })
    }),

    register("chipmate.v2.terminalFixCommand", async (args: any) => {
      const view = target()
      const session = chatKey(view)
      let content = args?.selection as string | undefined
      if (!content) {
        content = (await getTerminalContents(1)).content
      }
      if (!content) {
        vscode.window.showInformationMessage("No terminal content available. Select text in the terminal first.")
        return
      }
      const prompt = createPrompt("TERMINAL_FIX", {
        terminalContent: content,
        userInput: "",
      })
      if (target() !== view || chatKey(view) !== session) return
      if (view === provider) await reveal()
      else if ((await view.waitForReady()) === false) return
      if (target() !== view || chatKey(view) !== session) return
      view.postMessage({ type: "triggerTask", text: prompt })
    }),

    register("chipmate.v2.terminalExplainCommand", async (args: any) => {
      const view = target()
      const session = chatKey(view)
      let content = args?.selection as string | undefined
      if (!content) {
        content = (await getTerminalContents(1)).content
      }
      if (!content) {
        vscode.window.showInformationMessage("No terminal content available. Select text in the terminal first.")
        return
      }
      const prompt = createPrompt("TERMINAL_EXPLAIN", {
        terminalContent: content,
        userInput: "",
      })
      if (target() !== view || chatKey(view) !== session) return
      if (view === provider) await reveal()
      else if ((await view.waitForReady()) === false) return
      if (target() !== view || chatKey(view) !== session) return
      view.postMessage({ type: "triggerTask", text: prompt })
    }),
  )
}
