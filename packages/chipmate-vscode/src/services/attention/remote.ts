import { randomUUID } from "node:crypto"
import * as vscode from "vscode"
import type { TuiAttentionSoundName } from "@chipmate/plugin/tui"
import { selectedLocale, translate } from "../i18n"
import type { CustomSoundID } from "./sound"

type Owner = vscode.WebviewView | vscode.WebviewPanel
type Result = "played" | "unavailable" | "unknown"
type Receiver = { priority(): number; play(file: CustomSoundID): Promise<Result> }
const receivers = new Set<Receiver>()

export function bindRemoteSound(owner: Owner, extensionUri: vscode.Uri) {
  if (!vscode.env.remoteName) return
  const webview = owner.webview
  const pending = new Map<string, (result: Result) => void>()
  async function post(id: string, file?: CustomSoundID) {
    try {
      if (!file) return await webview.postMessage({ type: "attentionCancel", id })
      const uri = webview.asWebviewUri(vscode.Uri.joinPath(extensionUri, "audio-wav", file + ".wav")).toString()
      return await webview.postMessage({ type: "attentionPlay", id, uri })
    } catch (error) {
      console.debug("[ChipMate] 提示音消息未送达客户端页面", error)
      return false
    }
  }
  const receiver: Receiver = {
    priority: () => ("active" in owner && owner.active ? 2 : Number(owner.visible)),
    play(file) {
      const id = randomUUID()
      return new Promise<Result>((resolve) => {
        const finish = (result: Result) => {
          clearTimeout(timer)
          pending.delete(id)
          resolve(result)
        }
        const timer = setTimeout(() => {
          finish("unknown")
          // 挂起的页面恢复后，应丢弃已经用文字提醒过的声音。
          void post(id)
        }, 5000)
        pending.set(id, finish)
        void post(id, file).then((sent) => {
          if (!sent) finish("unavailable")
        })
      })
    },
  }
  const messages = webview.onDidReceiveMessage((message) => {
    if (message?.type === "attentionReady") receivers.add(receiver)
    if (message?.type === "attentionResult" && (message.result === "played" || message.result === "unavailable")) {
      pending.get(message.id)?.(message.result)
    }
  })
  const closed = owner.onDidDispose(() => {
    receivers.delete(receiver)
    for (const finish of pending.values()) finish("unknown")
    messages.dispose()
    closed.dispose()
  })
}

export async function playRemoteSound(name: TuiAttentionSoundName, file: CustomSoundID) {
  const candidates = [...receivers].sort((a, b) => b.priority() - a.priority())
  for (const receiver of candidates) {
    if (!receivers.has(receiver)) continue
    const result = await receiver.play(file)
    if (result === "played") return true
    // 投递后失去回执时，另一页面重播可能导致重复响铃。
    if (result === "unknown") break
  }
  notifyWithoutSound(name)
  return false
}

export function notifyWithoutSound(name: TuiAttentionSoundName) {
  void vscode.window.showInformationMessage(translate(selectedLocale(vscode), "attention." + name))
}
