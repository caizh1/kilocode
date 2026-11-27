import { acquireAppearanceApi } from "./appearance/api"

// 消息和资源 URI 由扩展提供，音频解码与输出发生在桌面端。
function listen() {
  const api = acquireAppearanceApi()
  const playing = new Map<string, HTMLAudioElement>()
  const receive = ({ data }: MessageEvent) => {
    if (data?.type === "attentionCancel") {
      const audio = playing.get(data.id)
      playing.delete(data.id)
      audio?.pause()
      return
    }
    if (data?.type !== "attentionPlay" || playing.has(data.id)) return
    const { id, uri } = data
    const audio = new Audio(uri)
    playing.set(id, audio)
    const finish = (result: "played" | "unavailable") => {
      if (!playing.delete(id)) return
      api.postMessage({ type: "attentionResult", id, result })
    }
    audio.onended = () => finish("played")
    audio.onerror = () => finish("unavailable")
    void audio.play().catch(() => finish("unavailable"))
  }
  window.addEventListener("message", receive)
  api.postMessage({ type: "attentionReady" })
  window.addEventListener("pagehide", (event) => {
    if (event.persisted) return
    window.removeEventListener("message", receive)
    for (const audio of playing.values()) audio.pause()
    playing.clear()
  })
}

if (typeof acquireVsCodeApi === "function") listen()
