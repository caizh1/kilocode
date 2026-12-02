import { createEffect, createSignal, createUniqueId, For, onCleanup, Show } from "solid-js"
import { Button } from "@chipmate/chipmate-ui/button"
import { useLanguage } from "../../context/language"

export function ComposerApproval(props: { active: boolean; select: (active: boolean) => void }) {
  const language = useLanguage()
  const id = createUniqueId()
  const [open, setOpen] = createSignal(false)
  let root!: HTMLDivElement
  let trigger!: HTMLButtonElement
  const label = (active: boolean) => language.t(active ? "prompt.approval.auto" : "prompt.approval.ask")
  const close = () => {
    setOpen(false)
    trigger.focus({ preventScroll: true })
  }
  createEffect(() => {
    if (!open()) return
    root.querySelector<HTMLButtonElement>('[aria-selected="true"]')?.focus({ preventScroll: true })
    const outside = (event: Event) => {
      if (event.target instanceof Node && !root.contains(event.target)) setOpen(false)
    }
    document.addEventListener("pointerdown", outside, true)
    document.addEventListener("focusin", outside)
    onCleanup(() => {
      document.removeEventListener("pointerdown", outside, true)
      document.removeEventListener("focusin", outside)
    })
  })
  return (
    <div ref={root} class="composer-approval">
      <Show when={open()}>
        <div
          id={id}
          class="composer-approval-menu"
          role="listbox"
          aria-labelledby={id + "-trigger"}
          onKeyDown={(event) => {
            if (event.key === "Escape") {
              event.preventDefault()
              close()
              return
            }
            const options = [...event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="option"]')]
            const current = options.indexOf(document.activeElement as HTMLButtonElement)
            const next =
              event.key === "Home"
                ? 0
                : event.key === "End"
                  ? 1
                  : ["ArrowUp", "ArrowDown"].includes(event.key)
                    ? 1 - current
                    : undefined
            if (next !== undefined) {
              event.preventDefault()
              options[next]?.focus()
            }
          }}
        >
          <For each={[false, true]}>
            {(active) => (
              <Button
                variant="ghost"
                size="small"
                role="option"
                aria-selected={active === props.active}
                onClick={() => {
                  props.select(active)
                  close()
                }}
              >
                {label(active)}
                <Show when={active === props.active}>
                  <span class="codicon codicon-check" aria-hidden="true" />
                </Show>
              </Button>
            )}
          </For>
        </div>
      </Show>
      <Button
        ref={trigger}
        id={id + "-trigger"}
        variant="ghost"
        size="small"
        class="composer-approval-trigger"
        data-ui="qa-action-auto-approve"
        data-auto={props.active}
        aria-expanded={open()}
        aria-haspopup="listbox"
        aria-controls={open() ? id : undefined}
        onClick={() => setOpen(!open())}
      >
        {label(props.active)}
      </Button>
    </div>
  )
}
