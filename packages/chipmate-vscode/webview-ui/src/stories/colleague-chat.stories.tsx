import type { Meta, StoryObj } from "storybook-solidjs-vite"
import App from "../App"
import { ColleagueChat } from "../components/chat/ColleagueChat"
import { createColleagueClient } from "../components/chat/colleague-client"
import { StoryProviders } from "./StoryProviders"

function Fixture() {
  const client = createColleagueClient(() => "私聊测试账号")
  const sessions = ["启动日志排查", "客户端升级", "启动日志排查", "会话四", "会话五", "归档核对"].map((title, index) => ({
    id: `ses_fixture000${index + 1}`,
    title,
    updatedAt: "2026-11-23T10:24:00",
  }))
  return (
    <div class="container" style={{ height: "100vh" }}>
      <ColleagueChat client={client} sessions={() => sessions} onExit={() => undefined} onImport={() => undefined} />
    </div>
  )
}

const meta = { title: "Chat/Colleague", component: Fixture } satisfies Meta<typeof Fixture>
export default meta

export const Default: StoryObj<typeof meta> = {
  render: () => (
    <StoryProviders locale="zh" noPadding>
      <Fixture />
    </StoryProviders>
  ),
}

export const Navigation: StoryObj<typeof meta> = {
  render: () => <App />,
}
