import * as vscode from "vscode"
import { ChipMateProvider } from "../ChipMateProvider"

type MenuContext = { webview?: string; chipmateSideChatSurfaceID?: string; chipmateSideChatRequestID?: string }
type Surface = Pick<ChipMateProvider, "getSurfaceId" | "postMessage">

export function registerSideChatMenu(sidebar: Surface, panels: ReadonlyMap<vscode.WebviewPanel, Surface>) {
  function forward(type: "sideChat.openSelection" | "sideChat.addSelection", menu?: MenuContext) {
    const requestID = menu?.chipmateSideChatRequestID
    const surfaceID = menu?.chipmateSideChatSurfaceID
    if (typeof requestID !== "string" || !requestID || typeof surfaceID !== "string" || !surfaceID) return

    const message = { type, requestID }
    if (menu?.webview === ChipMateProvider.viewType && sidebar.getSurfaceId() === surfaceID) {
      return sidebar.postMessage(message)
    }
    if (menu?.webview === "chipmate.v2.TabPanel") {
      for (const panel of panels.values()) {
        if (panel.getSurfaceId() === surfaceID) return panel.postMessage(message)
      }
    }
  }
  return vscode.Disposable.from(
    vscode.commands.registerCommand("chipmate.v2.askInSideChat", (menu?: MenuContext) => forward("sideChat.openSelection", menu)),
    vscode.commands.registerCommand("chipmate.v2.addSelectedAnswerToChat", (menu?: MenuContext) => forward("sideChat.addSelection", menu)),
  )
}
