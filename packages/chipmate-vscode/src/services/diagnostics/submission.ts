import { conversationDiagnostic } from "./conversation"
import type { ConversationStage } from "../../shared/conversation-trace"

type Prompt = { operationId: string; sessionID: string; messageID: string; directory?: string }

export function promptObservations() {
  const pending = new Map<string, { prompt: Prompt; started: number }>()
  return {
    track(prompt: Prompt, started: number) {
      if (pending.size >= 256) {
        const oldest = pending.keys().next().value
        if (oldest !== undefined) pending.delete(oldest)
      }
      pending.set(prompt.messageID, { prompt, started })
    },
    observe(sessionID: string, messageID: string) {
      const entry = pending.get(messageID)
      if (!entry || entry.prompt.sessionID !== sessionID) return
      pending.delete(messageID)
      const elapsed = performance.now() - entry.started
      if (elapsed <= 120_000) conversationDiagnostic({ ...entry.prompt, stage: "prompt-user-observed", elapsed }, entry.prompt.directory)
    },
    clear: () => pending.clear(),
  }
}

export function submissionTiming(operationId: string, messageID?: string, observations?: ReturnType<typeof promptObservations>) {
  const started = performance.now()
  let prepared = false
  const record = (stage: ConversationStage, elapsed: number) =>
    conversationDiagnostic({ stage, operationId, messageID, elapsed })
  return {
    async wait<T>(stage: ConversationStage, task: Promise<T>) {
      const start = performance.now()
      const timer = setTimeout(() => conversationDiagnostic({ stage, operationId, messageID, elapsed: performance.now() - start, result: "仍在等待" }), 1000)
      try {
        return await task
      } finally {
        clearTimeout(timer)
        record(stage, performance.now() - start)
      }
    },
    ready() {
      if (prepared) return
      prepared = true
      record("host-preparation", performance.now() - started)
    },
    async prompt<T extends { response?: Response }>(
      target: { sessionID: string; messageID: string; directory?: string; attempt: number; signal: AbortSignal },
      run: (requestId: string) => Promise<T>,
    ) {
      const { directory, signal, ...ids } = target
      const meta = { ...ids, operationId, requestId: crypto.randomUUID() }
      const started = performance.now()
      if (ids.attempt === 1) observations?.track({ ...ids, operationId, directory }, started)
      conversationDiagnostic({ ...meta, stage: "send-cli-start" }, directory)
      const timer = setTimeout(() => {
        conversationDiagnostic({ ...meta, stage: "prompt-http-wait", elapsed: performance.now() - started }, directory)
      }, 1000)
      const stop = () => clearTimeout(timer)
      signal.addEventListener("abort", stop, { once: true })
      let result = "未收到 HTTP 响应"
      try {
        const response = await run(meta.requestId)
        if (response.response) result = `HTTP ${response.response.status}`
        return response
      } finally {
        stop()
        signal.removeEventListener("abort", stop)
        conversationDiagnostic({ ...meta, stage: "prompt-http-result", elapsed: performance.now() - started, result }, directory)
      }
    },
  }
}

export const unmeasured = <T>(_stage: ConversationStage, task: Promise<T>) => task

export type SubmissionTiming = ReturnType<typeof submissionTiming>
