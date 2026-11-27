/**
 * WorkingIndicator component
 * Shows a spinner, status text, and elapsed time counter while the agent is active.
 * Matches the v1.0.25 working indicator UX.
 */

import { type Component, Show, createSignal, createEffect, onCleanup } from "solid-js"
import { Spinner, cycle } from "@chipmate/chipmate-ui/dynamic-spinner"
import { Button } from "@chipmate/chipmate-ui/button"
import { useSession } from "../../context/session"
import { useLanguage } from "../../context/language"
import { compactionActive } from "../../context/compaction-activity"
import { formatWorkingElapsed, tracksElapsed } from "./working-indicator-utils"

export const WorkingIndicator: Component = () => {
  const session = useSession()
  const language = useLanguage()

  const [elapsed, setElapsed] = createSignal(0)
  const [retryCountdown, setRetryCountdown] = createSignal(0)

  createEffect(() => {
    const since = session.busySince()
    const status = session.status()

    if (!tracksElapsed(status, session.submitting(), since)) {
      setElapsed(0)
      return
    }

    setElapsed(Math.floor((Date.now() - since) / 1000))

    const id = setInterval(() => {
      setElapsed(Math.floor((Date.now() - since) / 1000))
    }, 1000)

    onCleanup(() => clearInterval(id))
  })

  createEffect(() => {
    const info = session.statusInfo()
    if (info.type !== "retry") {
      setRetryCountdown(0)
      return
    }

    const target = info.next
    setRetryCountdown(Math.max(0, Math.ceil((target - Date.now()) / 1000)))

    const id = setInterval(() => {
      const remaining = Math.max(0, Math.ceil((target - Date.now()) / 1000))
      setRetryCountdown(remaining)
      if (remaining <= 0) clearInterval(id)
    }, 1000)

    onCleanup(() => clearInterval(id))
  })

  const statusText = () => {
    const info = session.statusInfo()
    if (info.type === "retry") {
      const countdown = retryCountdown()
      const retryMsg = info.message || language.t("session.status.retry")
      const label = `正在重试（第 ${info.attempt} 次）：${retryMsg}`
      return countdown > 0 ? `${label}（${countdown} 秒后）` : label
    }
    if (info.type === "offline") {
      return info.message || language.t("session.status.offline")
    }
    return session.statusText() ?? language.t("session.status.deepDiving")
  }

  const formatElapsed = () => formatWorkingElapsed(elapsed(), language.t)

  const blocked = () => {
    const id = session.currentSessionID()
    const perms = session
      .permissions()
      .filter((p) => p.sessionID === id && !(p.tool && ["todowrite", "todoread"].includes(p.toolName)))
    const questions = session.questions().filter((q) => q.sessionID === id)
    const suggestions = session.suggestions().filter((s) => s.sessionID === id)
    return perms.length > 0 || questions.length > 0 || suggestions.length > 0
  }

  const retryInfo = () => {
    const info = session.statusInfo()
    return info.type === "retry" ? info : undefined
  }
  const isRetrying = () => Boolean(retryInfo())

  const compaction = () =>
    compactionActive(session.messages(), session.getParts, session.statusInfo(), (id, value) =>
      session.compactionDisplay(id, value, Date.now()),
    )

  const handleCancelRetry = () => {
    session.abort()
  }

  return (
    <Show when={(session.submitting() || session.status() !== "idle") && !blocked() && !compaction()}>
      <div class="working-indicator-slot">
        <div class="working-indicator" classList={{ "working-indicator-retry": isRetrying() }}>
          <Spinner
            variant={cycle(session.busySince(), "working-indicator")}
            class="working-spinner"
            style={{ width: "24px", height: "24px" }}
          />
          <div class="working-text" classList={{ "working-retry": isRetrying() }}>
            <Show when={retryInfo()} fallback={statusText()}>
              {(info) => (
                <>
                  <div class="working-retry-heading">
                    <span class="working-retry-attempt">第 {info().attempt} 次重试</span>
                    <span class="working-retry-countdown">
                      {retryCountdown() > 0 ? `${retryCountdown()} 秒后` : "正在连接"}
                    </span>
                  </div>
                  <div class="working-retry-message" title={statusText()}>
                    {info().message}
                  </div>
                </>
              )}
            </Show>
          </div>
          <Show when={elapsed() > 0 && !isRetrying()}>
            <span class="working-elapsed">{formatElapsed()}</span>
          </Show>
          <Show when={isRetrying()}>
            <Button
              variant="secondary"
              size="small"
              onClick={handleCancelRetry}
              class="working-cancel"
              style={{ "font-weight": "600", color: "var(--vscode-errorForeground, #f85149)" }}
            >
              {language.t("ui.sessionTurn.cancel") || "Cancel"}
            </Button>
          </Show>
        </div>
      </div>
    </Show>
  )
}
