/** @jsxImportSource solid-js */
import type { Meta, StoryObj } from "storybook-solidjs-vite"
import { ChatView } from "../components/chat"
import { onMount, onCleanup } from "solid-js"
import { SessionProvider, useSession } from "../context/session"
import { StoryProviders } from "./StoryProviders"

function Fixture() {
  const session = useSession()
  onMount(() => {
    const select = (event: Event) => session.selectSession((event as CustomEvent<string>).detail)
    window.addEventListener("验收选择会话", select)
    onCleanup(() => window.removeEventListener("验收选择会话", select))
    const release = (event: Event) => session.releaseSessionCache((event as CustomEvent<string>).detail)
    window.addEventListener("验收释放缓存", release)
    onCleanup(() => window.removeEventListener("验收释放缓存", release))
    const inspect = (event: Event) => {
      const ids = (event as CustomEvent<string[]>).detail
      window.dispatchEvent(new CustomEvent("验收缓存计数", { detail: {
        messages: Object.values(session.allMessages()).reduce((sum, items) => sum + items.length, 0),
        parts: ids.reduce((sum, id) => sum + session.getParts(id).length, 0),
      } }))
    }
    window.addEventListener("验收检查缓存", inspect)
    onCleanup(() => window.removeEventListener("验收检查缓存", inspect))
  })
  // 复用正式聊天容器的确定高度，让低高度布局回归覆盖实际 flex 收缩。
  return <div class="container" style={{ height: "100dvh" }}><ChatView /></div>
}

const meta = {
  title: "Chat/Spec Execution",
  render: () => (
    <StoryProviders locale="zh" noPadding>
      <SessionProvider>
        <Fixture />
      </SessionProvider>
    </StoryProviders>
  ),
} satisfies Meta
export default meta
export const Terminal: StoryObj<typeof meta> = {}
