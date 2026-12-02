import { ContextMenu } from "@chipmate/chipmate-ui/context-menu"
import { Icon } from "@chipmate/chipmate-ui/icon"
import { Show, type JSX, type ParentComponent } from "solid-js"
import { useLanguage } from "../../context/language"

export const SessionTabMenu: ParentComponent<{
  showFork?: boolean
  onFork?: () => void
  pinned?: boolean
  onPin?: () => void
  onClose: () => void
  onCloseOthers?: () => void
  closeShortcut?: JSX.Element
}> = (props) => {
  const { t } = useLanguage()
  const openWithKeys: JSX.EventHandler<HTMLDivElement, KeyboardEvent> = (event) => {
    if (event.key !== "ContextMenu" && !(event.shiftKey && event.key === "F10")) return
    if (!(event.target instanceof HTMLElement)) return
    const rect = event.target.getBoundingClientRect()
    event.preventDefault()
    event.currentTarget.dispatchEvent(
      new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: rect.left, clientY: rect.bottom }),
    )
  }
  return (
    <ContextMenu>
      <ContextMenu.Trigger as="div" style={{ display: "contents" }} onKeyDown={openWithKeys}>
        {props.children}
      </ContextMenu.Trigger>
      <ContextMenu.Portal>
        <ContextMenu.Content class="session-tab-menu am-ctx-menu">
          <Show when={props.showFork}>
            <ContextMenu.Item disabled={!props.onFork} onSelect={() => props.onFork?.()}>
              <Icon name="fork" size="small" />
              <ContextMenu.ItemLabel>{t("agentManager.tab.forkSession")}</ContextMenu.ItemLabel>
            </ContextMenu.Item>
            <ContextMenu.Separator />
          </Show>
          <Show when={props.onPin}>
            <ContextMenu.Item onSelect={() => props.onPin?.()}>
              <span class={`codicon codicon-${props.pinned ? "pinned" : "pin"}`} aria-hidden="true" />
              <ContextMenu.ItemLabel>
                {t(props.pinned ? "session.tabs.unpin" : "session.tabs.pin")}
              </ContextMenu.ItemLabel>
            </ContextMenu.Item>
          </Show>
          <ContextMenu.Item onSelect={props.onClose}>
            <Icon name="close" size="small" />
            <ContextMenu.ItemLabel>{t("agentManager.tab.close")}</ContextMenu.ItemLabel>
            {props.closeShortcut}
          </ContextMenu.Item>
          <Show when={props.onCloseOthers}>
            <ContextMenu.Item onSelect={() => props.onCloseOthers?.()}>
              <Icon name="close" size="small" />
              <ContextMenu.ItemLabel>{t("agentManager.tab.closeOthers")}</ContextMenu.ItemLabel>
            </ContextMenu.Item>
          </Show>
        </ContextMenu.Content>
      </ContextMenu.Portal>
    </ContextMenu>
  )
}
