import { SortableProvider } from "@thisbeyond/solid-dnd"
import { For, Show, createMemo, type Accessor, type Component, type JSX } from "solid-js"
import { useTabScroll } from "../../utils/tab-scroll"

type TabGroupProps = {
  ids: Accessor<string[]>
  active: Accessor<string | undefined>
  renderTab: (id: string) => JSX.Element
}

const TabGroup: Component<TabGroupProps & { pinned?: boolean }> = (props) => {
  const scroll = useTabScroll(props.ids, props.active)
  const list = (
    <div
      class="am-tab-list"
      classList={{ "am-tab-pinned-list": props.pinned }}
      ref={scroll.setRef}
      style={{ "--tab-count": props.ids().length }}
    >
      <SortableProvider ids={props.ids()}>
        <For each={props.ids()}>{props.renderTab}</For>
      </SortableProvider>
    </div>
  )
  if (props.pinned) return list
  return (
    <div class="am-tab-regular-wrap">
      <div class={`am-tab-fade am-tab-fade-left ${scroll.showLeft() ? "am-tab-fade-visible" : ""}`} />
      {list}
      <div class={`am-tab-fade am-tab-fade-right ${scroll.showRight() ? "am-tab-fade-visible" : ""}`} />
    </div>
  )
}

export const SessionTabList: Component<
  TabGroupProps & {
    isPinned: (id: string) => boolean
    label?: string
  }
> = (props) => {
  const pinned = createMemo(() => props.ids().filter(props.isPinned))
  const regular = createMemo(() => props.ids().filter((id) => !props.isPinned(id)))

  return (
    <div class="am-tab-scroll-area">
      <div class="am-tab-list-wrap" role="tablist" aria-label={props.label}>
        <Show when={pinned().length > 0}>
          <TabGroup ids={pinned} active={props.active} renderTab={props.renderTab} pinned />
        </Show>
        <Show when={regular().length > 0}>
          <TabGroup ids={regular} active={props.active} renderTab={props.renderTab} />
        </Show>
      </div>
    </div>
  )
}
