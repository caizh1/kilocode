import { createSignal, onCleanup, Show } from "solid-js"
import { useVSCode } from "../../context/vscode"

export function CaptureButton(props: { scope: string; disabled?: boolean; onImage: (image: string) => void }) {
  const api = useVSCode()
  const [pending, setPending] = createSignal(false)
  let request: { id: string; scope: string } | undefined
  let button: HTMLButtonElement | undefined
  function start() {
    if (request || props.disabled || !button?.getClientRects().length) return
    request = { id: crypto.randomUUID(), scope: props.scope }
    setPending(true)
    api.postMessage({ type: "captureDesktop", id: request.id })
  }
  const unsubscribe = api.onMessage((message) => {
    if (message.type === "captureShortcut") {
      const visible = [...document.querySelectorAll<HTMLButtonElement>("[data-chipmate-capture]")].filter(
        (item) => item.getClientRects().length,
      )
      if (
        visible.length === 1 ||
        button?.closest(".prompt-input-container, .colleague-composer")?.contains(document.activeElement)
      )
        start()
    }
    if (message.type !== "captureResult" || !request || request.id !== message.id) return
    const valid = request.scope === props.scope && !props.disabled
    request = undefined
    setPending(false)
    if (valid && message.image) props.onImage(message.image)
  })
  onCleanup(unsubscribe)
  return (
    <Show when={/Windows/i.test(navigator.userAgent)}>
      <button
        type="button"
        ref={button}
        data-chipmate-capture
        title="截图并标注（Ctrl+Alt+Shift+S）"
        aria-label="截图并标注"
        disabled={pending() || props.disabled}
        onClick={start}
        style={{
          display: "inline-flex",
          "align-items": "center",
          "justify-content": "center",
          flex: "0 0 26px",
          height: "26px",
        }}
      >
        <span class="codicon codicon-device-camera" aria-hidden="true" />
      </button>
    </Show>
  )
}
