import { createSignal, onCleanup, onMount, Show } from "solid-js"
import type { ColleagueClient } from "./colleague-client"

export function ChatImage(props: { client: ColleagueClient; id: number }) {
  let preview!: HTMLDialogElement
  const [image, setImage] = createSignal("")
  const [label, setLabel] = createSignal("载入截图")
  let button!: HTMLButtonElement
  let request: AbortController | undefined
  function release() {
    request?.abort()
    request = undefined
    setImage("")
  }
  async function load() {
    if (request || image()) return
    const current = new AbortController()
    request = current
    try {
      const result = await props.client.request<{ image: string }>(
        { action: "image", messageID: props.id },
        current.signal,
      )
      if (current.signal.aborted) return
      setImage("data:image/png;base64," + result.image)
    } catch {
      if (!current.signal.aborted) setLabel("重新载入截图")
    } finally {
      if (request === current) request = undefined
    }
  }
  onMount(() => {
    const observer = new IntersectionObserver((entries) => {
      if (entries.some((entry) => entry.isIntersecting)) {
        void load()
      } else if (!preview.open) release()
    })
    observer.observe(button)
    onCleanup(() => {
      observer.disconnect()
      release()
    })
  })
  return (
    <>
      <button ref={button} aria-label="查看截图" onClick={() => (image() ? preview.showModal() : void load())}>
        <Show when={image()} fallback={label()}>
          {(url) => <img src={url()} alt="聊天截图" style={{ "max-width": "100%", "max-height": "160px" }} />}
        </Show>
      </button>
      <dialog
        ref={preview}
        aria-label="截图原图"
        style={{ "max-width": "95vw", "max-height": "92vh", overflow: "auto" }}
      >
        <button onClick={() => preview.close()}>关闭原图</button>
        <Show when={image()}>
          {(url) => <img alt="截图原图" src={url()} style={{ display: "block", "max-width": "none" }} />}
        </Show>
      </dialog>
    </>
  )
}
