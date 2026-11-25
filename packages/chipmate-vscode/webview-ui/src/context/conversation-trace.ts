import {
  conversationTracePendingLimit,
  type ConversationTrace,
  type WebviewConversationTrace,
  type WebviewTraceAck,
  type WebviewTraceBatch,
} from "../../../src/shared/conversation-trace"

type TraceState = {
  runId: string
  sequence: number
  pending: WebviewConversationTrace[]
  lostThrough?: number
}

export function createConversationRecorder(api: {
  getState: () => unknown
  setState: (state: unknown) => void
  postMessage: (message: WebviewTraceBatch) => void
}) {
  const saved = () => (api.getState() ?? {}) as { conversationTrace?: TraceState }
  const state = saved().conversationTrace ?? { runId: crypto.randomUUID(), sequence: 0, pending: [] }
  const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone
  let timer: ReturnType<typeof setTimeout> | undefined
  const schedule = (delay = 40) => {
    if (timer || !state.pending.length) return
    timer = setTimeout(flush, delay)
  }
  const flush = (limit = 64) => {
    clearTimeout(timer)
    timer = undefined
    api.setState({ ...saved(), conversationTrace: state })
    api.postMessage({
      type: "diagnostics.conversation", runId: state.runId, records: state.pending.slice(0, limit),
      lostThrough: state.lostThrough, timeZone,
    })
    schedule(2000)
  }
  schedule()
  return {
    record(record: ConversationTrace) {
      state.pending.push({ ...record, time: new Date().toISOString(), sequence: ++state.sequence })
      if (state.pending.length > conversationTracePendingLimit) state.lostThrough = state.pending.shift()?.sequence
      // 面板可能在点击停止后立即销毁，先交付点击记录并保留此前未确认的证据。
      if (record.stage === "cancel-request") flush(conversationTracePendingLimit)
      else schedule()
    },
    acknowledge(message: WebviewTraceAck) {
      if (message.runId !== state.runId) return
      state.pending = state.pending.filter((record) => record.sequence > message.sequence)
      if (state.lostThrough && message.sequence >= state.lostThrough) state.lostThrough = undefined
      clearTimeout(timer)
      timer = undefined
      api.setState({ ...saved(), conversationTrace: state })
      schedule()
    },
    dispose() {
      clearTimeout(timer)
      if (state.pending.length) api.setState({ ...saved(), conversationTrace: state })
    },
  }
}

export function inputEventStart(event: Pick<Event, "isTrusted" | "timeStamp"> | undefined, handled: number) {
  if (!event?.isTrusted || !Number.isFinite(event.timeStamp) || event.timeStamp <= 0) return
  const stamp = event.timeStamp >= performance.timeOrigin ? event.timeStamp - performance.timeOrigin : event.timeStamp
  if (stamp >= 0 && stamp <= handled) return stamp
}

export function measureWebviewStall(report: (elapsed: number) => void) {
  let previous = performance.now()
  let longest = 0
  const tick = () => {
    const now = performance.now()
    if (!document.hidden) longest = Math.max(longest, now - previous - 100)
    previous = now
  }
  const timer = setInterval(tick, 100)
  const visibility = () => {
    previous = performance.now()
  }
  document.addEventListener("visibilitychange", visibility)
  return () => {
    tick()
    clearInterval(timer)
    document.removeEventListener("visibilitychange", visibility)
    if (longest >= 50) report(longest)
  }
}
