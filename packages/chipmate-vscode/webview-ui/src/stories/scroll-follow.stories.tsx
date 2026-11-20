import type { Meta, StoryObj } from "storybook-solidjs-vite"
import { createSignal, onCleanup } from "solid-js"
import { createStore } from "solid-js/store"
import { ChatView } from "../components/chat/ChatView"
import type { Message, Part } from "../types/messages"
import { StoryProviders, defaultMockData } from "./StoryProviders"

const meta = { title: "Chat/Auto Scroll", parameters: { layout: "fullscreen" } } satisfies Meta
export default meta
type Story = StoryObj<typeof meta>

function ScrollFollowStory() {
  const id = "scroll-follow-session"
  const user = "scroll-follow-user"
  const assistant = "scroll-follow-assistant"
  const messages: Message[] = [
    { id: user, sessionID: id, role: "user", createdAt: "2026-01-01T00:00:00Z", time: { created: 1000 } },
    {
      id: assistant,
      sessionID: id,
      role: "assistant",
      parentID: user,
      createdAt: "2026-01-01T00:00:01Z",
      time: { created: 2000 },
      agent: "code",
      model: { providerID: "chipmate", modelID: "anthropic/claude-sonnet-4-6" },
    },
  ]
  const initial: Part[] = Array.from({ length: 12 }, (_, index) => ({
    id: `history-${index}`,
    messageID: assistant,
    sessionID: id,
    type: "tool",
    tool: "bash",
    callID: `history-call-${index}`,
    state: {
      status: "completed",
      input: { command: `printf '${index}'`, description: `已有工具结果 ${index + 1}` },
      title: `已有工具结果 ${index + 1}`,
      output: "工具执行完成。",
    },
  }))
  initial.push({ id: "output-0", messageID: assistant, sessionID: id, type: "text", text: "继续输出验收结果。\n\n" })
  const [parts, setParts] = createStore(initial)
  const [phase, setPhase] = createSignal("待机")
  let timer: ReturnType<typeof setInterval> | undefined
  let count = 0
  const append = () => {
    count++
    if (count % 5 === 0) {
      setParts(parts.length, {
        id: `tool-${count}`,
        messageID: assistant,
        sessionID: id,
        type: "tool",
        tool: "bash",
        callID: `call-${count}`,
        state: {
          status: "completed",
          input: { command: `printf '${count}'`, description: `新增工具结果 ${count}` },
          title: `新增工具结果 ${count}`,
          output: "工具执行完成。",
        },
      })
      setParts(parts.length, { id: `output-${count}`, messageID: assistant, sessionID: id, type: "text", text: "" })
    }
    const last = parts[parts.length - 1]
    if (last.type === "text")
      setParts(parts.length - 1, {
        ...last,
        text: `${last.text}第 ${count} 批模型输出，检查工具和正文交替增长时的自动跟随。\n\n`,
      })
  }
  const start = () => {
    if (timer) return
    setPhase("输出中")
    let remaining = 100
    timer = setInterval(() => {
      append()
      if (--remaining > 0) return
      clearInterval(timer)
      timer = undefined
      setPhase("完成")
    }, 4)
  }
  onCleanup(() => clearInterval(timer))
  const request: Part[] = [
    { id: "request", messageID: user, sessionID: id, type: "text", text: "请连续检查工具调用结果。" },
  ]
  const session = {
    queue: () => ({ active: user, queued: [], revision: 1 }),
    messages: () => messages,
    visibleMessages: () => messages,
    userMessages: () => [messages[0]],
    getParts: (message: string) => (message === assistant ? parts : request),
  }
  return (
    <StoryProviders
      noPadding
      locale="zh"
      sessionID={id}
      status="busy"
      session={session}
      data={{ ...defaultMockData, message: { [id]: messages }, part: { [user]: request, [assistant]: parts } }}
    >
      <div style={{ height: "100vh", display: "flex", "flex-direction": "column", "min-height": "0" }}>
        <div style={{ display: "flex", gap: "8px", "flex-shrink": "0" }}>
          <button onClick={start}>快速追加工具与正文</button>
          <span data-testid="scroll-phase">{phase()}</span>
        </div>
        <div style={{ flex: "1", "min-height": "0", display: "flex", "flex-direction": "column" }}>
          <ChatView />
        </div>
      </div>
    </StoryProviders>
  )
}

export const Streaming: Story = { name: "工具与正文快速输出", render: () => <ScrollFollowStory /> }
