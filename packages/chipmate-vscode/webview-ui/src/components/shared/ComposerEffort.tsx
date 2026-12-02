import { createMemo, onCleanup, onMount, Show } from "solid-js"
import type { Accessor } from "solid-js"
import { Button } from "@chipmate/chipmate-ui/button"
import { useLanguage } from "../../context/language"
import { thinkingVariantLabel } from "./ThinkingSelector"

export interface ComposerVariants {
  list: Accessor<string[]>
  current: Accessor<string | undefined>
  select: (value: string) => void
  scope: Accessor<string | undefined>
}

// 服务端的第一个值是默认值，滑条则按从弱到强排列。自定义档位保留服务端顺序。
const order = ["none", "off", "instant", "minimal", "low", "thinking", "medium", "high", "xhigh", "max", "ultra"]
export function orderedEfforts(variants: string[]) {
  if (variants.some((value) => !order.includes(value))) return variants
  return [...variants].sort((a, b) => order.indexOf(a) - order.indexOf(b))
}

export function ComposerEffort(props: { variants: ComposerVariants; model: string; openModels: () => void }) {
  const language = useLanguage()
  let header: HTMLButtonElement | undefined
  let slider: HTMLInputElement | undefined
  onMount(() => {
    const frame = requestAnimationFrame(() => (slider ?? header)?.focus({ preventScroll: true }))
    onCleanup(() => cancelAnimationFrame(frame))
  })
  const levels = createMemo(() => orderedEfforts(props.variants.list()))
  const index = () => Math.max(0, levels().indexOf(props.variants.current() ?? ""))
  const label = () => thinkingVariantLabel(levels()[index()] ?? "", language.t("prompt.thinking.variant.none"))
  const progress = () => index() / Math.max(1, levels().length - 1)
  const reset = () => {
    const fallback = props.variants.list()[0]
    if (fallback) props.variants.select(fallback)
  }
  return (
    <div class="composer-effort" data-ui="qa-composer-effort">
      <div class="composer-effort-header">
        <div class="composer-effort-selection">
          <span class="composer-effort-value">{label()}</span>
          <Button
            ref={header}
            variant="ghost"
            size="small"
            class="composer-effort-model"
            onClick={props.openModels}
            title={language.t("dialog.model.select.title")}
            aria-label={language.t("dialog.model.select.title") + ": " + props.model}
            data-ui="qa-effort-model"
          >
            <span class="composer-effort-model-name">{props.model}</span>
          </Button>
        </div>
        <Show when={levels().length > 1}>
          <Button
            variant="ghost"
            size="small"
            class="composer-effort-reset"
            onClick={reset}
            aria-label={language.t("prompt.thinking.reset")}
            title={language.t("prompt.thinking.reset")}
          >
            <span class="codicon codicon-debug-restart" aria-hidden="true" />
          </Button>
        </Show>
      </div>
      <Show when={levels().length > 1}>
        <div class="composer-range">
          <div class="composer-range-rail" aria-hidden="true">
            <span style={{ width: `calc(${100 * progress()}% + ${13 * (1 - 2 * progress())}px)` }} />
          </div>
          <input
            ref={slider}
            type="range"
            min="0"
            max={levels().length - 1}
            step="1"
            value={index()}
            data-autofocus
            aria-label={language.t("prompt.thinking.tooltip")}
            aria-valuetext={label()}
            onInput={(event) => {
              const value = levels()[event.currentTarget.valueAsNumber]
              if (value !== undefined && value !== props.variants.current()) props.variants.select(value)
            }}
          />
        </div>
      </Show>
    </div>
  )
}
