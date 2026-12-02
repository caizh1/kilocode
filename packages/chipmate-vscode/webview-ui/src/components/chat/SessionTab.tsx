import { IconButton } from "@chipmate/chipmate-ui/icon-button"
import { Spinner } from "@chipmate/chipmate-ui/dynamic-spinner"
import { TooltipKeybind } from "@chipmate/chipmate-ui/tooltip"
import { Show, type Component, type JSX } from "solid-js"

export const SessionTab: Component<{
  title: string
  active: boolean
  busy: boolean
  selecting?: boolean
  pinnedLabel?: string
  closeTitle: string
  closeLabel: string
  keybind?: string
  closeKeybind?: string
  role?: "tab"
  selected?: boolean
  tabIndex?: number
  closeTabIndex?: number
  keyShortcuts?: string
  onSelect: (event: MouseEvent) => void
  onMiddleClick?: (event: MouseEvent) => void
  onKeyDown?: JSX.EventHandlerUnion<HTMLDivElement, KeyboardEvent>
  onClose: () => void
}> = (props) => (
  <div class={`am-tab ${props.active ? "am-tab-active" : ""}`} data-pinned={props.pinnedLabel ? "true" : undefined}>
    <div
      class="am-tab-target"
      role={props.role}
      aria-selected={props.selected}
      aria-busy={props.selecting || undefined}
      aria-keyshortcuts={props.keyShortcuts ? `Shift+F10 ${props.keyShortcuts}` : "Shift+F10"}
      aria-description={props.pinnedLabel}
      tabIndex={props.tabIndex}
      onClick={props.onSelect}
      onMouseDown={props.onMiddleClick}
      onKeyDown={props.onKeyDown}
    >
      <TooltipKeybind
        title={props.title}
        keybind={props.keybind ?? ""}
        placement="bottom"
        gutter={8}
        class="am-tab-tooltip"
        openDelay={0}
      >
        <span class="am-tab-title">
          <Show when={props.pinnedLabel}>
            <span class="am-tab-icon">
              <span class="codicon codicon-pinned" aria-hidden="true" />
            </span>
          </Show>
          <Show when={!props.pinnedLabel && !props.busy && !props.selecting}>
            <span class="am-tab-icon night-city-tab-icon">
              <span class="codicon codicon-comment" aria-hidden="true" />
            </span>
          </Show>
          <Show when={props.busy || props.selecting}>
            <span class="am-tab-icon">
              <Spinner class="am-worktree-spinner" />
            </span>
          </Show>
          <span class="am-tab-label">{props.title}</span>
        </span>
      </TooltipKeybind>
    </div>
    <Show when={!props.pinnedLabel}>
      <TooltipKeybind
        title={props.closeTitle}
        keybind={props.closeKeybind ?? ""}
        placement="top"
        gutter={8}
        class="am-tab-close-wrap"
        openDelay={0}
      >
        <IconButton
          icon="close-small"
          size="small"
          variant="ghost"
          aria-label={props.closeLabel}
          tabIndex={props.closeTabIndex}
          class="am-tab-close"
          onClick={(event) => {
            event.stopPropagation()
            props.onClose()
          }}
        />
      </TooltipKeybind>
    </Show>
  </div>
)
