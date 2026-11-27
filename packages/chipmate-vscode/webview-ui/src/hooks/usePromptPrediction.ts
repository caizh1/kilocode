import { createEffect, createMemo, createSignal, onCleanup } from "solid-js"
import type { ExtensionMessage, WebviewMessage } from "../types/messages"
import { predictionKey, type PredictionResult, type PredictionTarget } from "../../../src/shared/prompt-prediction"

interface Options {
  target: () => PredictionTarget | undefined
  enabled: () => boolean
  empty: () => boolean
  connected: () => boolean
  postMessage: (message: WebviewMessage) => void
  onMessage: (listener: (message: ExtensionMessage) => void) => () => void
}

// 每个侧边栏实例独立管理预测；缓存仅覆盖每个会话的最新回答。
export function usePromptPrediction(options: Options) {
  const [result, setResult] = createSignal<PredictionResult>()
  const [revision, setRevision] = createSignal(0)
  const [composing, setComposing] = createSignal(false)
  const cache = new Map<
    string,
    { key: string; result?: PredictionResult; consumed?: boolean; started: number; shown?: boolean }
  >()
  const completed = new Map<string, { source: string; at: number }>()
  let active: string | undefined
  let pending: { id: string; key: string; started: number } | undefined
  let frame: number | undefined
  const cancel = () => {
    if (!pending) return
    for (const [session, entry] of cache) if (entry.key === pending.key && !entry.result) cache.delete(session)
    options.postMessage({ type: "cancelPromptPrediction", requestId: pending.id })
    pending = undefined
  }
  const unsubscribe = options.onMessage((message) => {
    if (message.type === "sessionTurnClosed" && message.reason === "completed" && message.sourceMessageID) {
      completed.set(message.sessionID, { source: message.sourceMessageID, at: performance.now() })
    }
    if (message.type !== "promptPredictionResult" || message.requestId !== pending?.id) return
    const target = options.target()
    if (!target || predictionKey(target) !== pending.key || predictionKey(message) !== pending.key) return
    cache.set(target.sessionID, { key: pending.key, result: message, started: pending.started })
    pending = undefined
    setResult(message)
  })
  createEffect(() => {
    revision()
    const target = options.target()
    if (!options.enabled() || !options.connected() || !target) {
      active = undefined
      cancel()
      setResult(undefined)
      return
    }
    const key = predictionKey(target)
    const resumed = active !== key
    active = key
    if (pending?.key === key) return
    cancel()
    setResult(undefined)
    const existing = cache.get(target.sessionID)
    if (existing?.key === key) {
      if (existing.consumed) return
      // 仅在重新进入预测时重试失败结果，避免同一回答持续请求。
      if (!resumed || existing.result?.failure !== "failed") {
        setResult(existing.result)
        return
      }
    }
    const id = `prediction-${crypto.randomUUID()}`
    const completion = existing?.key === key ? undefined : completed.get(target.sessionID)
    pending = { id, key, started: completion?.source === target.sourceMessageID ? completion.at : performance.now() }
    cache.set(target.sessionID, { key, started: pending.started })
    // 模型选择可能来自 Solid store，消息通道只接受可结构化克隆的普通字段。
    options.postMessage({
      type: "requestPromptPrediction",
      requestId: id,
      sessionID: target.sessionID,
      sourceMessageID: target.sourceMessageID,
      model: { providerID: target.model.providerID, modelID: target.model.modelID },
    })
  })
  const text = createMemo(() => {
    const value = result()
    const target = options.target()
    if (!value || !target || !options.enabled() || !options.connected() || !options.empty() || composing()) return ""
    return predictionKey(value) === predictionKey(target) ? (value.text ?? "") : ""
  })
  createEffect(() => {
    const value = text()
    const current = result()
    if (frame) cancelAnimationFrame(frame)
    const entry = current ? cache.get(current.sessionID) : undefined
    if (!value || !current || !entry || entry.shown) return
    frame = requestAnimationFrame(() => {
      const element = document.querySelector<HTMLElement>(`[data-prediction-id="${current.requestId}"]`)
      if (!element || !element.getClientRects().length || getComputedStyle(element).visibility === "hidden" || !text())
        return
      entry.shown = true
      const started = entry.started
      options.postMessage({
        type: "promptPredictionShown",
        requestId: current.requestId,
        elapsedMs: performance.now() - (started ?? performance.now()),
      })
    })
  })
  const dismiss = () => {
    const target = options.target()
    if (target)
      cache.set(target.sessionID, {
        key: predictionKey(target),
        result: result(),
        consumed: true,
        started: cache.get(target.sessionID)?.started ?? performance.now(),
        shown: true,
      })
    cancel()
    setResult(undefined)
    setRevision((value) => value + 1)
  }
  const accept = () => {
    const value = text()
    if (!value) return undefined
    dismiss()
    return value
  }
  onCleanup(() => {
    cancel()
    unsubscribe()
    if (frame) cancelAnimationFrame(frame)
  })
  return { text, accept, dismiss, setComposing, requestId: () => result()?.requestId }
}
