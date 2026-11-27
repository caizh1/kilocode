import { Popper } from "@kobalte/core/popper"
import { createSignal, type Accessor, type ParentProps } from "solid-js"
import { Portal } from "solid-js/web"

export function PromptSuggestions(
  props: ParentProps<{
    anchor: Accessor<HTMLElement | undefined>
    class: string
    ref: (element: HTMLDivElement) => void
  }>,
) {
  const [content, setContent] = createSignal<HTMLDivElement>()

  return (
    <Popper
      anchorRef={props.anchor}
      contentRef={content}
      getAnchorRect={(anchor) => {
        const rect = anchor?.getBoundingClientRect()
        if (!rect) return
        const scale = Number.parseFloat(getComputedStyle(document.body).zoom) || 1
        // Portal 继承正文缩放，定位坐标需转换回正文的 CSS 像素。
        return { x: rect.x / scale, y: rect.y / scale, width: rect.width / scale, height: rect.height / scale }
      }}
      placement="top-start"
      gutter={4}
      sameWidth
      fitViewport
      flip={false}
    >
      <Portal>
        <Popper.Positioner style={{ "min-width": "0", "pointer-events": "auto" }}>
          <div
            class={props.class}
            ref={(element) => {
              setContent(element)
              props.ref(element)
            }}
          >
            {props.children}
          </div>
        </Popper.Positioner>
      </Portal>
    </Popper>
  )
}
