import { Show } from "solid-js"
import { Tooltip } from "@chipmate/chipmate-ui/tooltip"
import { Button } from "@chipmate/chipmate-ui/button"
import { useLanguage } from "../../context/language"

export function PromptSubmit(props: {
  stop: boolean
  label: string
  disabled: boolean
  busy: boolean
  submitting: boolean
  description?: string
  onSend: (event: MouseEvent) => void
  onStop: () => void
}) {
  const language = useLanguage()
  return (
    <Show
      when={props.stop}
      fallback={
        <Tooltip value={props.label} placement="top">
          <Button
            variant="ghost"
            size="small"
            onClick={props.onSend}
            aria-disabled={props.disabled}
            aria-busy={props.busy}
            aria-describedby={props.description}
            aria-label={props.label}
            class="prompt-send-button"
            data-ui="qa-action-submit"
          >
            <Show
              when={props.submitting}
              fallback={
                <>
                  <span class="codicon codicon-send prompt-action-codicon" aria-hidden="true" />
                  <span class="codicon codicon-arrow-up night-city-send-icon" aria-hidden="true" />
                </>
              }
            >
              <span class="codicon codicon-loading codicon-modifier-spin" aria-hidden="true" />
            </Show>
          </Button>
        </Tooltip>
      }
    >
      <Tooltip value={language.t("prompt.action.stop")} placement="top">
        <Button
          variant="ghost"
          size="small"
          onClick={props.onStop}
          aria-label={language.t("prompt.action.stop")}
          class="prompt-stop-button"
          data-ui="qa-action-submit"
        >
          <span class="codicon codicon-debug-stop prompt-action-codicon" aria-hidden="true" />
        </Button>
      </Tooltip>
    </Show>
  )
}
