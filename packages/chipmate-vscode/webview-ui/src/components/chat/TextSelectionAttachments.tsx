import { For, Show } from "solid-js"
import { IconButton } from "@chipmate/chipmate-ui/icon-button"
import { useLanguage } from "../../context/language"
import type { TextSelection } from "../../../../src/shared/text-selections"

export function TextSelectionAttachments(props: {
  selections: TextSelection[]
  onNavigate?: (selection: TextSelection) => void
  onRemove?: (id: string) => void
}) {
  const language = useLanguage()
  return (
    <Show when={props.selections.length > 0}>
      <div class="text-selection-attachments" data-component="text-selection-attachments">
        <For each={props.selections}>
          {(selection, index) => (
            <div class="text-selection-attachment">
              <div class="text-selection-attachment-header">
                <span class="codicon codicon-quote" aria-hidden="true" />
                <span>
                  {props.selections.length === 1
                    ? language.t("chat.selection.label")
                    : language.t("chat.selection.numbered", { number: index() + 1 })}
                </span>
                <Show when={props.onRemove}>
                  <IconButton
                    icon="close"
                    size="small"
                    variant="ghost"
                    aria-label={language.t("chat.selection.remove", { number: index() + 1 })}
                    onClick={() => props.onRemove?.(selection.id)}
                  />
                </Show>
              </div>
              <button
                type="button"
                class="text-selection-attachment-preview"
                disabled={!props.onNavigate}
                title={language.t("chat.selection.reveal")}
                aria-label={language.t("chat.selection.reveal")}
                onClick={() => props.onNavigate?.(selection)}
              >
                {selection.text}
              </button>
            </div>
          )}
        </For>
      </div>
    </Show>
  )
}
