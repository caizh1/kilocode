import { afterEach, beforeEach, expect, spyOn, test } from "bun:test"
import * as vscode from "vscode"
import { playSound } from "../../src/services/attention/sound"
import { bindRemoteSound } from "../../src/services/attention/remote"

const remote = Object.getOwnPropertyDescriptor(vscode.env, "remoteName")
const cleanup: Array<() => void> = []
beforeEach(() => {
  Object.defineProperty(vscode.env, "remoteName", { configurable: true, value: "ssh-remote" })
})
afterEach(() => {
  for (const close of cleanup.splice(0)) close()
  if (remote) Object.defineProperty(vscode.env, "remoteName", remote)
  else Reflect.deleteProperty(vscode.env, "remoteName")
})

test("远程会话没有可播放的页面时，仍在用户的 VS Code 显示完成提醒", async () => {
  const notice = spyOn(vscode.window, "showInformationMessage").mockResolvedValue(undefined)
  try {
    await playSound("done", "default", "/missing-server-audio")
    expect(notice).toHaveBeenCalledTimes(1)
  } finally {
    notice.mockRestore()
  }
})

function panel(active: boolean, accepts = true) {
  const files: string[] = []
  let receive: (message: unknown) => void
  bindRemoteSound(
    {
      active,
      visible: active,
      onDidDispose: (close: () => void) => {
        cleanup.push(close)
        return { dispose() {} }
      },
      webview: {
        asWebviewUri: (uri: vscode.Uri) => uri.fsPath,
        onDidReceiveMessage: (callback: typeof receive) => {
          receive = callback
          return { dispose() {} }
        },
        postMessage: async (message: { id: string; uri: string }) => {
          files.push(message.uri)
          receive({ type: "attentionResult", id: message.id, result: accepts ? "played" : "unavailable" })
          return true
        },
      },
    } as unknown as vscode.WebviewPanel,
    vscode.Uri.file("/extension"),
  )
  receive!({ type: "attentionReady" })
  return files
}

test("多个聊天页面只在一个页面播放，并保留选择的音色", async () => {
  const sidebar = panel(false)
  const editor = panel(true)
  expect(await playSound("done", "alert-04")).toBe(true)
  expect(sidebar).toEqual([])
  expect(editor).toEqual(["/extension/audio-wav/alert-04.wav"])
})

test("当前页面拒绝播放时由保留的后台页面接手", async () => {
  const sidebar = panel(false)
  const editor = panel(true, false)
  expect(await playSound("permission")).toBe(true)
  expect(editor).toEqual(["/extension/audio-wav/staplebops-06.wav"])
  expect(sidebar).toEqual(editor)
})
