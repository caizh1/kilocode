import * as vscode from "vscode"

type Post = (msg: unknown) => void

const CONFIG = "chipmate.v2.chat"

export function buildChatSettingsMessage() {
  const config = vscode.workspace.getConfiguration(CONFIG)
  return {
    type: "chatSettingsLoaded" as const,
    settings: {
      shiftTabCyclesVariant: config.get<boolean>("shiftTabCyclesVariant", true),
      promptPredictionEnabled: config.get<boolean>("promptPredictionEnabled", true),
    },
  }
}

export function watchChatConfig(post: Post): vscode.Disposable {
  return vscode.workspace.onDidChangeConfiguration((event) => {
    if (event.affectsConfiguration(CONFIG)) {
      post(buildChatSettingsMessage())
    }
  })
}

export function validChatSetting(key: string, value: unknown) {
  return ["shiftTabCyclesVariant", "promptPredictionEnabled"].includes(key) && typeof value === "boolean"
}
