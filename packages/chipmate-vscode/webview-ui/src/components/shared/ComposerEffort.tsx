import { createMemo, createSignal, For, onCleanup, onMount, Show } from "solid-js"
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
  let thumb!: HTMLSpanElement
  let press: { id: number; x: number; left: number; travel: number; rtl: boolean } | undefined
  const [drag, setDrag] = createSignal<number>()
  onMount(() => {
    const frame = requestAnimationFrame(() => (slider ?? header)?.focus({ preventScroll: true }))
    onCleanup(() => cancelAnimationFrame(frame))
  })
  const levels = createMemo(() => orderedEfforts(props.variants.list()))
  const index = () => Math.max(0, levels().indexOf(props.variants.current() ?? ""))
  const label = () => thinkingVariantLabel(levels()[index()] ?? "", language.t("prompt.thinking.variant.none"))
  const progress = () => index() / Math.max(1, levels().length - 1)
  function start(event: PointerEvent & { currentTarget: HTMLInputElement }) {
    if (!event.isPrimary || event.button !== 0) return
    const track = event.currentTarget.getBoundingClientRect()
    const knob = thumb.getBoundingClientRect()
    const center = knob.left + knob.width / 2
    const grab = Math.abs(event.clientX - center) <= knob.width / 2 ? event.clientX - center : 0
    press = {
      id: event.pointerId,
      x: event.clientX,
      left: track.left + knob.width / 2 + grab,
      travel: track.width - knob.width,
      rtl: getComputedStyle(event.currentTarget).direction === "rtl",
    }
    event.currentTarget.setPointerCapture(event.pointerId)
  }
  function move(event: PointerEvent) {
    if (!press || press.id !== event.pointerId || press.travel <= 0) return
    if (drag() === undefined && Math.abs(event.clientX - press.x) < 3) return
    const fraction = Math.max(0, Math.min(1, (event.clientX - press.left) / press.travel))
    setDrag(press.rtl ? 1 - fraction : fraction)
  }
  function finish(event: PointerEvent) {
    if (press?.id !== event.pointerId) return
    press = undefined
    setDrag(undefined)
  }
  const reset = () => {
    const fallback = props.variants.list()[0]
    if (fallback) props.variants.select(fallback)
  }
  return (
    <div class="composer-effort" data-ui="qa-composer-effort">
      <div class="composer-effort-header">
        <Button
          ref={header}
          variant="ghost"
          size="small"
          class="composer-effort-model"
          onClick={props.openModels}
          title={language.t("dialog.model.select.title")}
          aria-label={language.t("dialog.model.select.title") + ": " + props.model + " " + label()}
          data-ui="qa-effort-model"
        >
          <span class="composer-effort-value">{label()}</span>
          <span class="composer-effort-model-row">
            <span class="composer-effort-model-name">{props.model}</span>
            <span class="codicon codicon-chevron-right" aria-hidden="true" />
          </span>
        </Button>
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
        <div
          class="composer-range"
          style={{ "--composer-effort-progress": drag() ?? progress() }}
          data-dragging={drag() !== undefined || undefined}
        >
          <div class="composer-range-rail" aria-hidden="true">
            <div class="composer-range-stops">
              <For each={levels()}>{(_, position) => <span data-filled={position() <= index() || undefined} />}</For>
            </div>
            <span class="composer-range-fill" data-flow={index() > 0 || undefined} />
          </div>
          <span ref={thumb} class="composer-range-thumb" aria-hidden="true" />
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
            onPointerDown={start}
            onPointerMove={move}
            onPointerUp={finish}
            onPointerCancel={finish}
            onLostPointerCapture={finish}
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
