/** @jsxImportSource solid-js */
import type { Meta, StoryObj } from "storybook-solidjs-vite"
import { onMount } from "solid-js"
import { EnterpriseLogin } from "../components/EnterpriseLogin"
import { VSCodeProvider } from "../context/vscode"
import { TaskHeader } from "../components/chat/TaskHeader"
import { StoryProviders } from "./StoryProviders"
import { SessionContext, useSession } from "../context/session"
import type { Message } from "../types/messages"

const meta: Meta = {
  title: "ChipMate/Enterprise Login",
  parameters: { layout: "fullscreen" },
}

export default meta
type Story = StoryObj

export const Default: Story = {
  render: () => {
    onMount(() => window.postMessage({ type: "enterpriseAuthState", state: { authenticated: false, phase: "required" } }, "*"))
    return (
      <VSCodeProvider>
        <div style={{ height: "100vh" }}>
          <EnterpriseLogin>
            <p>登录成功</p>
          </EnterpriseLogin>
        </div>
      </VSCodeProvider>
    )
  },
}

function AccountConversation() {
  const base = useSession()
  const messages: Message[] = [
    {
      id: "account-message",
      sessionID: "story-session-001",
      role: "user",
      createdAt: "2026-11-09T00:00:00Z",
      time: { created: 0 },
    },
  ]
  const session = {
    ...base,
    currentSession: () => ({ ...base.currentSession()!, title: "新建Perf性能测试CI流水线" }),
    messages: () => messages,
    visibleMessages: () => messages,
    contextUsage: () => ({ tokens: 42479, percentage: null }),
  }
  return (
    <SessionContext.Provider value={session}>
      <div class="chat-view" data-ui="qa-shell" style={{ height: "100%", "font-size": "14px", "line-height": "1.7" }}>
        <TaskHeader />
        <div class="message-list" style={{ flex: "1", padding: "20px" }}>
          <p>1. 编译：manifest 里引用的所有 defconfig 逐个编译，每个产物落到各自唯一的 elf 路径。</p>
          <p>2. 执行：run_tests.py 按条目里的 elf 字段值把 case 归组，同组的测试按 JSON 顺序运行。</p>
          <p>一个补充：刷板只发生在组间切换时，组内不刷；每个 elf 从刷板到全组跑完只刷这一次。</p>
          <p>已完成 · 本轮耗时 13秒 · 44.7 t/s</p>
        </div>
        <label style={{ padding: "16px", display: "grid", gap: "8px" }}>
          <span>输入消息</span>
          <textarea aria-label="输入消息" rows={4} />
        </label>
      </div>
    </SessionContext.Provider>
  )
}

function renderAccount(native: boolean) {
  document.documentElement.dataset.chipmateNativeNavigation = String(native)
  return (
    <VSCodeProvider>
      <div style={{ height: "100vh" }}>
        <EnterpriseLogin>
          <StoryProviders noPadding locale="zh">
            <AccountConversation />
          </StoryProviders>
        </EnterpriseLogin>
      </div>
    </VSCodeProvider>
  )
}

export const Account: Story = {
  name: "企业账户与顶层标题栏",
  render: () => renderAccount(false),
}

export const NativeAccount: Story = {
  name: "原生标题栏账户菜单",
  parameters: { nativeNavigation: true },
  render: () => renderAccount(true),
}
