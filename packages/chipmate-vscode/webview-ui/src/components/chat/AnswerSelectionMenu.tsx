import { createEffect, createSignal, on, onCleanup, Show, type ParentProps } from "solid-js"
import { ContextMenu } from "@chipmate/chipmate-ui/context-menu"
import { showToast } from "@chipmate/chipmate-ui/toast"
import { useLanguage } from "../../context/language"
import type { TextSelection } from "../../../../src/shared/text-selections"
import { selectedAnswer } from "./text-selection-dom"
import type { PrepareSelectionMenu } from "./side-chat-selection"

export function AnswerSelectionMenu(
  props: ParentProps<{
    sessionID?: string
    onSelect?: (selection: TextSelection) => void
    prepareNative?: PrepareSelectionMenu
    created: (messageID: string) => number | undefined
  }>,
) {
  const language = useLanguage()
  const [selection, setSelection] = createSignal<TextSelection>()
  const [native, setNative] = createSignal(false)
  let pending: TextSelection | undefined
  createEffect(
    on(
      () => [props.sessionID, props.onSelect],
      () => {
        setSelection(undefined)
        pending = undefined
      },
    ),
  )
  const capture = (element: HTMLElement) => {
    const handler = (event: MouseEvent) => {
      const next = props.onSelect ? selectedAnswer(element, event.target) : undefined
      const answer = next && next.sessionID === props.sessionID ? { ...next, created: props.created(next.messageID) } : undefined
      const useNative = props.prepareNative?.(element, event, answer) ?? false
      setNative(useNative)
      if (useNative) {
        setSelection(undefined)
        return
      }
      if (!answer) {
        setSelection(undefined)
        event.stopPropagation()
        return
      }
      setSelection(answer)
    }
    element.addEventListener("contextmenu", handler, true)
    onCleanup(() => element.removeEventListener("contextmenu", handler, true))
  }
  return (
    <ContextMenu>
      <ContextMenu.Trigger as="div" class="message-list-container" ref={capture} disabled={native()} onPointerDown={() => setNative(false)}>
        {props.children}
      </ContextMenu.Trigger>
      <ContextMenu.Portal>
        <Show when={selection()?.sessionID === props.sessionID && props.onSelect}>
          <ContextMenu.Content
            class="answer-selection-menu"
            onCloseAutoFocus={(event) => {
              const value = pending
              pending = undefined
              if (!value || value.sessionID !== props.sessionID) return
              event.preventDefault()
              props.onSelect?.(value)
            }}
          >
            <ContextMenu.Item
              onSelect={() => {
                const value = selection()
                if (value && value.sessionID === props.sessionID) pending = value
              }}
            >
              <span class="codicon codicon-comment" aria-hidden="true" />
              <ContextMenu.ItemLabel>{language.t("chat.selection.add")}</ContextMenu.ItemLabel>
            </ContextMenu.Item>
            <ContextMenu.Item
              onSelect={async () => {
                const value = selection()
                if (!value) return
                try {
                  await navigator.clipboard.writeText(value.text)
                } catch {
                  showToast({ title: language.t("chat.selection.copyFailed") })
                }
              }}
            >
              <span class="codicon codicon-copy" aria-hidden="true" />
              <ContextMenu.ItemLabel>{language.t("chat.selection.copy")}</ContextMenu.ItemLabel>
            </ContextMenu.Item>
          </ContextMenu.Content>
        </Show>
      </ContextMenu.Portal>
    </ContextMenu>
  )
}
