import type { Meta, StoryObj } from "storybook-solidjs-vite"
import { createSignal, onCleanup, onMount } from "solid-js"
import { StoryProviders, defaultMockData, mockSessionValue } from "./StoryProviders"
import { ChatView } from "../components/chat/ChatView"
import { SessionContext, useSession } from "../context/session"
import { ServerContext, useServer } from "../context/server"
import { getVSCodeAPI } from "../context/vscode"
import { ProviderContext, useProvider } from "../context/provider"
import { LocalTabsProvider } from "../context/local-tabs"
import { ManualCompactionProvider } from "../context/manual-compaction"
import type { Message, Part, SessionModelUsage, TodoItem } from "../types/messages"

const sessionID = "header-design-session"
const now = new Date(2026, 10, 16, 9, 26).getTime()
const todos: TodoItem[] = [
  { id: "1", content: "确认 TRIM 编译开关", status: "completed" },
  { id: "2", content: "补充 trim 单元测试", status: "in_progress" },
  { id: "3", content: "覆盖 cp 分支条件", status: "pending" },
  { id: "4", content: "验证边界输入", status: "pending" },
  { id: "5", content: "运行相关测试", status: "pending" },
  { id: "6", content: "整理修改说明", status: "pending" },
]
const inputs = ["定位 ftl/ 下 cp 与 trim 的调用关系", "检查 cp 路径的条件分支", "补充 trim 单元测试，覆盖边界场景"]
const messages: Message[] = inputs.flatMap((_, index) => [
  {
    id: `user-${index}`,
    sessionID,
    role: "user",
    createdAt: new Date(now - (2 - index) * 480_000).toISOString(),
    time: { created: now - (2 - index) * 480_000 },
  },
  {
    id: `assistant-${index}`,
    sessionID,
    role: "assistant",
    createdAt: new Date(now - (2 - index) * 480_000 + 1000).toISOString(),
    parentID: `user-${index}`,
    time: { created: now - (2 - index) * 480_000 + 1000, completed: now - (2 - index) * 480_000 + 2000 },
    providerID: "example",
    modelID: "model",
    agent: "code",
    path: { cwd: "/project", root: "/project" },
  },
])
const parts: Record<string, Part[]> = Object.fromEntries(
  inputs.flatMap((text, index) => [
    [`user-${index}`, [{ id: `input-${index}`, sessionID, messageID: `user-${index}`, type: "text", text }]],
    [
      `assistant-${index}`,
      [
        {
          id: `reply-${index}`,
          sessionID,
          messageID: `assistant-${index}`,
          type: "text",
          text:
            index === 2
              ? "已确认 TRIM 编译开关开启。\n\n接下来补充单元测试，覆盖分支与边界情况。"
              : "已完成当前步骤的检查。",
        },
      ],
    ],
  ]),
)
parts["assistant-2"]!.unshift({
  id: "todo-checkpoint",
  sessionID,
  messageID: "assistant-2",
  type: "tool",
  tool: "todowrite",
  callID: "todos",
  state: {
    status: "completed",
    input: { todos },
    output: "已更新待办",
    title: "更新待办",
    metadata: { todos },
  },
})
parts["assistant-2"]!.unshift({
  id: "shell-check",
  sessionID,
  messageID: "assistant-2",
  type: "tool",
  tool: "bash",
  callID: "shell",
  state: {
    status: "completed",
    input: { command: "rg TRIM config.h", description: "查看 trim 相关编译开关" },
    output: "TRIM_ENABLED=1",
    title: "查看 trim 相关编译开关",
  },
})
const tokens = { input: 184200, output: 23216, reasoning: 8400, cache: { read: 96000, write: 0 } }
const billing = { amountCNY: 0, settledSteps: 0, pendingSteps: 0, unavailableSteps: 12, otherCostUSD: 0, groups: [] }
const usage: SessionModelUsage = {
  sessionIDs: [sessionID],
  totals: { steps: 12, cost: 0, tokens, billing },
  models: [{ providerID: "example", modelID: "model", steps: 12, cost: 0, tokens, billing }],
}

function Fixture() {
  const server = useServer()
  const provider = useProvider()
  const [current, setCurrent] = createSignal(sessionID)
  const [status, setStatus] = createSignal<"idle" | "busy">("idle")
  const [readonly, setReadonly] = createSignal(false)
  const [active, setActive] = createSignal(true)
  const [empty, setEmpty] = createSignal(false)
  const [longTodos, setLongTodos] = createSignal(false)
  const [predict, setPredict] = createSignal(false)
  const [longModel, setLongModel] = createSignal(false)
  const [variant, setVariant] = createSignal("high")
  const [agent, setAgent] = createSignal("code")
  const [selected, setSelected] = createSignal({ providerID: "example", modelID: "model" })
  const [sent, setSent] = createSignal("")
  const [sendCount, setSendCount] = createSignal(0)
  const [abortCount, setAbortCount] = createSignal(0)
  const [completed, setCompleted] = createSignal(false)
  const [compactCount, setCompactCount] = createSignal(0)
  const [revertCount, setRevertCount] = createSignal(0)
  const [title, setTitle] = createSignal("定位 ftl/ 下 cp 与 trim 模块的调用关系")
  const session = {
    ...mockSessionValue({ id: sessionID }),
    currentSessionID: current,
    currentSession: () => ({
      id: current(),
      title: title(),
      createdAt: new Date(now).toISOString(),
      updatedAt: new Date(now).toISOString(),
    }),
    sessions: () => [
      { id: sessionID, title: title(), createdAt: new Date(now).toISOString(), updatedAt: new Date(now).toISOString() },
      {
        id: "header-other",
        title: "NFI backend DFX LLT 用例生成与异常恢复验证",
        createdAt: new Date(now).toISOString(),
        updatedAt: new Date(now).toISOString(),
      },
    ],
    messages: () => messages,
    completedSource: () => (predict() ? "assistant-2" : undefined),
    sendMessage: (text: string) => {
      setSent(text)
      setSendCount((value) => value + 1)
      return "submitted-test"
    },
    abort: () => {
      setAbortCount((value) => value + 1)
      setStatus("idle")
    },
    agents: () => [
      { name: "code", mode: "primary" },
      { name: "ask", mode: "primary" },
    ],
    selectedAgent: agent,
    selectAgent: setAgent,
    variantList: () => ["low", "medium", "high"],
    currentVariant: variant,
    selectVariant: setVariant,
    selectModel: (providerID: string, modelID: string) => setSelected({ providerID, modelID }),
    visibleMessages: () => messages,
    userMessages: () => messages.filter((message) => message.role === "user"),
    getParts: (id: string) => parts[id] ?? [],
    allParts: () => parts,
    allMessages: () => ({ [current()]: messages }),
    todos: () =>
      empty()
        ? []
        : longTodos()
          ? Array.from({ length: 128 }, (_, index) => ({
              id: String(index),
              content: `${index + 1}. 核对 MP_CP_TransactionRecoveryManager_trim_range_validation_and_boundary_alignment 的恢复入口、跨模块调用关系以及异常返回值`,
              status: index < 36 ? "completed" : index === 36 ? "in_progress" : "pending",
            }))
          : completed()
            ? todos.map((todo) => ({ ...todo, status: "completed" as const }))
            : todos,
    status,
    statusInfo: () => ({ type: status() }),
    contextUsage: () => ({ tokens: 207416, percentage: 81 }),
    modelUsage: () => usage,
    selected,
    renameSession: (_id: string, value: string) => setTitle(value),
    compact: () => setCompactCount((value) => value + 1),
    revertSession: () => setRevertCount((value) => value + 1),
  } as unknown as ReturnType<typeof useSession>
  const host = (event: Event) => {
    const data = (event as CustomEvent).detail
    if (typeof data.title === "string") setTitle(data.title)
    if (typeof data.longTodos === "boolean") setLongTodos(data.longTodos)
    if (typeof data.predict === "boolean") setPredict(data.predict)
    if (typeof data.longModel === "boolean") setLongModel(data.longModel)
    if (data.sessionID) setCurrent(data.sessionID)
    if (data.status) setStatus(data.status)
    if (typeof data.readonly === "boolean") setReadonly(data.readonly)
    if (typeof data.active === "boolean") setActive(data.active)
    if (typeof data.empty === "boolean") setEmpty(data.empty)
    if (typeof data.completed === "boolean") setCompleted(data.completed)
  }
  const api = getVSCodeAPI()
  const savedGetState = api.getState
  const savedState = api.getState() as Record<string, unknown> | undefined
  api.getState = () => ({
    ...savedState,
    sidebarSessionTabIDs: [sessionID, "header-other"],
    sidebarActiveSessionTabID: sessionID,
  })
  const post = api.postMessage
  onMount(() => {
    window.addEventListener("headerDesignState", host)
    window.dispatchEvent(new MessageEvent("message", { data: { type: "modelSelectorExpandedLoaded", value: false } }))
  })
  api.postMessage = (request) => {
    window.dispatchEvent(new CustomEvent("headerHostRequest", { detail: request }))
    if (request.type === "requestPromptPrediction") {
      queueMicrotask(() =>
        window.dispatchEvent(
          new MessageEvent("message", {
            data: { ...request, type: "promptPredictionResult", text: "请继续补充边界条件测试，并运行相关用例验证。" },
          }),
        ),
      )
      return
    }
    if (request.type !== "historySearchPage") return post(request)
    queueMicrotask(() =>
      window.dispatchEvent(
        new MessageEvent("message", {
          data: {
            type: "historySearchPage",
            requestId: request.requestId,
            messages: messages.map((message) => ({ ...message, parts: parts[message.id] })),
          },
        }),
      ),
    )
  }
  onCleanup(() => {
    window.removeEventListener("headerDesignState", host)
    api.postMessage = post
    api.getState = savedGetState
  })
  const model = () => ({
    id: "model",
    name: longModel() ? "Qwen3-Coder-480B-A35B-Instruct-Enterprise-LongContext" : "当前模型",
    limit: { context: 256000, output: 16000 },
    providerID: "example",
    providerName: "研发模型服务",
  })
  const other = {
    id: "second",
    name: "DeepSeek-V4-Flash-Reasoning-Enterprise-LongContext",
    limit: { context: 256000, output: 16000 },
    providerID: "example",
    providerName: "研发模型服务",
  }
  return (
    <ServerContext.Provider value={{ ...server, isConnected: () => true, connectionState: () => "connected" }}>
      <ProviderContext.Provider
        value={
          {
            ...provider,
            findModel: (value: { modelID: string }) => (value?.modelID === "second" ? other : model()),
            models: () => [model(), other],
            connected: () => ["example"],
            providers: () => ({
              example: { id: "example", name: "研发模型服务", models: { model: model(), second: other } },
            }),
          } as unknown as ReturnType<typeof useProvider>
        }
      >
        <SessionContext.Provider value={session}>
          <LocalTabsProvider>
            <ManualCompactionProvider>
              <div
                data-testid="header-design"
                data-sent={sent()}
                data-send-count={sendCount()}
                data-abort-count={abortCount()}
                data-model={selected().modelID}
                data-variant={variant()}
                data-compact-count={compactCount()}
                data-revert-count={revertCount()}
                hidden={!active()}
                style={{ height: "100vh", display: active() ? "flex" : "none", "flex-direction": "column" }}
              >
                <ChatView readonly={readonly()} active={active()} />
              </div>
            </ManualCompactionProvider>
          </LocalTabsProvider>
        </SessionContext.Provider>
      </ProviderContext.Provider>
    </ServerContext.Provider>
  )
}
const meta = { title: "Chat/Header Redesign", component: Fixture } satisfies Meta<typeof Fixture>
export default meta
type Story = StoryObj<typeof meta>
export const Default: Story = {
  name: "紧凑标题与输入工具栏设计对照",
  render: () => (
    <StoryProviders
      sessionID={sessionID}
      status="idle"
      locale="zh"
      features={{ indexing: true }}
      config={{ provider: { example: { npm: "@ai-sdk/openai-compatible" } } }}
      noPadding
      data={{ ...defaultMockData, message: { [sessionID]: messages }, part: parts }}
    >
      <Fixture />
    </StoryProviders>
  ),
}
