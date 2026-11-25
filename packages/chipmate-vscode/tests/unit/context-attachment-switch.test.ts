import { expect, test } from "bun:test"
import { createRoot } from "solid-js"
import { useTerminalContext } from "../../webview-ui/src/hooks/useTerminalContext"
import { useGitChangesContext } from "../../webview-ui/src/hooks/useGitChangesContext"
import type { ExtensionMessage, WebviewMessage } from "../../webview-ui/src/types/messages"

for (const [mention, hook, response] of [
  ["@terminal", useTerminalContext, "terminalContextResult"],
  ["@git-changes", useGitChangesContext, "gitChangesContextResult"],
] as const) {
  test(mention + " 迟到的回包不能作为新输入框的附件", async () => {
    const requests: string[] = []
    const listeners = new Set<(message: ExtensionMessage) => void>()
    const bridge = {
      postMessage(message: WebviewMessage) {
        if (message.type === "requestTerminalContext" || message.type === "requestGitChangesContext")
          requests.push(message.requestId)
      },
      onMessage(listener: (message: ExtensionMessage) => void) {
        listeners.add(listener)
        return () => listeners.delete(listener)
      },
    }
    const mount = () => createRoot(dispose => ({ input: hook(bridge), dispose }))
    const old = mount()
    const pending = old.input.resolveAttachment(mention, "session-a")
    old.dispose()
    await expect(pending).rejects.toThrow()
    const next = mount()
    try {
      const attachment = next.input.resolveAttachment(mention, "session-b")
      for (const [index, content] of ["旧样本", "新样本"].entries())
        for (const listener of listeners)
          listener({ type: response, requestId: requests[index]!, content, truncated: false })
      expect(decodeURIComponent((await attachment)!.url)).toContain("新样本")
      expect(requests[0]).not.toBe(requests[1])
    } finally {
      next.dispose()
    }
  })
}
