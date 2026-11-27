/**
 * ContextProgress — three-segment progress bar showing context window usage.
 *
 * Segments:
 *   1. Used tokens (foreground color, turns red when >= 50%)
 *   2. Reserved for output (medium gray)
 *   3. Available (transparent / background)
 *
 * Token counts flanking the bar: used on left, total on right.
 */

import { Component, createMemo, Show } from "solid-js"
import { Tooltip } from "@chipmate/chipmate-ui/tooltip"
import { useSession } from "../../context/session"
import { useLanguage } from "../../context/language"
import { useProvider } from "../../context/provider"
import { formatCompactCount as fmt } from "../../utils/format"

export const ContextProgress: Component<{ detailed?: boolean }> = (props) => {
  const language = useLanguage()
  const session = useSession()
  const provider = useProvider()

  const data = createMemo(() => {
    const usage = session.contextUsage()
    if (!usage || usage.tokens === 0) return undefined

    const sel = session.selected()
    const model = sel ? provider.findModel(sel) : undefined
    const limit = model?.limit?.context ?? model?.contextLength ?? 0
    const output = model?.limit?.output ?? 0

    if (limit === 0) return undefined

    const used = Math.min(usage.tokens, limit)
    const reserved = Math.min(output, limit - used)
    const available = Math.max(0, limit - used - reserved)

    const pctUsed = (used / limit) * 100
    const pctReserved = (reserved / limit) * 100
    const pctAvail = (available / limit) * 100

    return { used, reserved, available, limit, pctUsed, pctReserved, pctAvail, output }
  })

  const tip = createMemo(() => {
    const d = data()
    if (!d) return ""
    const lines = [`${fmt(d.used)} / ${fmt(d.limit)} tokens used`]
    if (d.output > 0) lines.push(`${fmt(d.output)} reserved for output`)
    if (d.available > 0) lines.push(`${fmt(d.available)} available`)
    return lines.join("\n")
  })

  return (
    <Show
      when={data()}
      fallback={
        props.detailed ? <p data-slot="task-header-empty">{language.t("task.header.unknownContext")}</p> : undefined
      }
    >
      {(d) => (
        <div class="context-progress" data-detailed={props.detailed ? "" : undefined}>
          <Show when={props.detailed}>
            <div class="context-progress-heading">
              <h4>{language.t("task.header.context")}</h4>
              <span>
                {fmt(d().used)} / {fmt(d().limit)}
              </span>
            </div>
          </Show>
          <Show when={!props.detailed}>
            <span class="context-progress-count">{fmt(d().used)}</span>
          </Show>
          <Tooltip value={tip()} placement="top">
            <div class="context-progress-bar">
              <div
                class="context-progress-used"
                classList={{ "context-progress-used--hot": d().pctUsed >= (props.detailed ? 90 : 50) }}
                style={{ width: `${d().pctUsed}%` }}
              />
              <div class="context-progress-reserved" style={{ width: `${d().pctReserved}%` }} />
              <Show when={d().pctAvail > 0}>
                <div class="context-progress-available" style={{ width: `${d().pctAvail}%` }} />
              </Show>
            </div>
          </Tooltip>
          <Show when={!props.detailed}>
            <span class="context-progress-count">{fmt(d().limit)}</span>
          </Show>
          <Show when={props.detailed}>
            <span class="context-progress-description">
              {language.t("task.header.contextSummary", {
                percentage: String(Math.round(d().pctUsed)),
                reserved: fmt(d().reserved),
              })}
            </span>
          </Show>
        </div>
      )}
    </Show>
  )
}
