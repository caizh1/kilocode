import { expect, spyOn, test } from "bun:test"
import * as vscode from "vscode"
import { registerSideChatMenu } from "../../src/chipmate-provider/side-chat-menu"

test("原生选区命令只回到发起操作的侧栏或编辑器面板", () => {
  const handlers = new Map<string, (context?: unknown) => void>()
  const registration = spyOn(vscode.commands, "registerCommand").mockImplementation((id, run) => {
    handlers.set(id, run)
    return new vscode.Disposable(() => handlers.delete(id))
  })
  const received: Array<{ id: string; message: unknown }> = []
  const surface = (id: string) => ({ getSurfaceId: () => id, postMessage: (message: unknown) => { received.push({ id, message }) } })
  const panels = new Map([
    [{} as vscode.WebviewPanel, surface("main:first")],
    [{} as vscode.WebviewPanel, surface("main:second")],
  ])
  const menus = registerSideChatMenu(surface("sidebar"), panels)
  try {
    const ask = handlers.get("chipmate.v2.askInSideChat")!
    const add = handlers.get("chipmate.v2.addSelectedAnswerToChat")!
    const context = (webview: string, id: string) => ({ webview, chipmateSideChatSurfaceID: id, chipmateSideChatRequestID: "request" })
    ask(context("chipmate.v2.TabPanel", "main:second"))
    add(context("chipmate.v2.SidebarProvider", "sidebar"))
    ask(context("chipmate.v2.SidebarProvider", "main:second"))
    ask(context("chipmate.v2.TabPanel", "sidebar"))
    ask(context("chipmate.v2.TabPanel", "main:closed"))
    ask()
    expect(received).toEqual([
      { id: "main:second", message: { type: "sideChat.openSelection", requestID: "request" } },
      { id: "sidebar", message: { type: "sideChat.addSelection", requestID: "request" } },
    ])
  } finally {
    menus.dispose()
    registration.mockRestore()
  }
})
