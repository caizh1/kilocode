import type { Meta, StoryObj } from "storybook-solidjs-vite"
import { onMount } from "solid-js"
import { StoryProviders } from "./StoryProviders"
import { SessionProvider, useSession } from "../context/session"
import { ManualCompactionProvider } from "../context/manual-compaction"
import { ChatView } from "../components/chat/ChatView"

function Chat(props: { enabled?: boolean }) {
  const session = useSession()
  onMount(() =>
    queueMicrotask(() =>
      session.selectSession(
        (window as unknown as { selectionSessionID?: string }).selectionSessionID ?? "selection-session",
      ),
    ),
  )
  return (
    <ManualCompactionProvider>
      <div style={{ display: "flex", gap: "8px" }}>
        <button onClick={() => session.selectSession("selection-other")}>切换到另一个会话</button>
        <button
          onClick={() =>
            session.selectSession(
              (window as unknown as { selectionSessionID?: string }).selectionSessionID ?? "selection-session",
            )
          }
        >
          返回引用会话
        </button>
      </div>
      <ChatView answerSelection={props.enabled !== false} promptBoxId="qa:selection" />
    </ManualCompactionProvider>
  )
}

const providers = {
  "selection-test": {
    id: "selection-test",
    name: "引用验证",
    env: [],
    models: {
      "selection-model": {
        id: "selection-model",
        name: "引用验证模型",
        inputPrice: 0,
        outputPrice: 0,
        limit: { context: 32000, output: 1024 },
      },
    },
  },
}

const meta = {
  title: "Chat/Answer Selection",
  component: Chat,
  decorators: [
    (Story) => (
      <StoryProviders locale="zh" noPadding providers={providers}>
        <SessionProvider>
          <Story />
        </SessionProvider>
      </StoryProviders>
    ),
  ],
} satisfies Meta<typeof Chat>
export default meta
export const Default: StoryObj<typeof meta> = {}
export const Disabled: StoryObj<typeof meta> = { args: { enabled: false } }
