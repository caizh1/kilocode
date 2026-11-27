import { createSignal, onCleanup, onMount, Show } from "solid-js"
import { render } from "solid-js/web"
import { StoryProviders } from "../../webview-ui/src/stories/StoryProviders"
import { SessionProvider, useSession } from "../../webview-ui/src/context/session"
import { useVSCode } from "../../webview-ui/src/context/vscode"
import { ChatView } from "../../webview-ui/src/components/chat/ChatView"
import { PromptInput } from "../../webview-ui/src/components/chat/PromptInput"
import { MessageList } from "../../webview-ui/src/components/chat/MessageList"
import { TurnChangesProvider } from "../../webview-ui/src/context/turn-changes"
import "../../webview-ui/src/styles/prompt-input.css"
import "../../webview-ui/src/styles/chat-layout.css"
import "@chipmate/chipmate-ui/styles"

function Qa() {
  const session = useSession()
  const vscode = useVSCode()
  const query = new URLSearchParams(location.search)
  const [enabled, setEnabled] = createSignal(query.get("enabled") !== "false" && query.get("benchmark") !== "true")
  const unsubscribe = vscode.onMessage((message) => {
    if (query.get("benchmark") === "true" && message.type === "sessionTurnClosed") setEnabled(true)
    if (message.type === "chatSettingsLoaded") setEnabled(message.settings.promptPredictionEnabled ?? true)
  })
  onCleanup(unsubscribe)
  onMount(() => {
    session.selectModel(query.get("provider") ?? "qa", query.get("model") ?? "qa-model")
    const id = query.get("session") ?? "ses_qa"
    if (query.get("history") === "true") session.selectSession(id)
    else session.setCurrentSessionID(id)
  })
  if (query.has("editor")) return <ChatView />
  return (
    <TurnChangesProvider>
      <Show when={query.get("history") === "true"} fallback={<PromptInput predictionEnabled={enabled()} />}>
        <div class="chat-view" style={{ height: "100vh" }}>
          <div class="chat-messages-wrapper">
            <MessageList />
          </div>
          <div class="chat-input">
            <PromptInput predictionEnabled={enabled()} />
          </div>
        </div>
      </Show>
    </TurnChangesProvider>
  )
}
const query = new URLSearchParams(location.search)
const providerID = query.get("provider") ?? "qa"
const modelID = query.get("model") ?? "qa-model"
render(
  () => (
    <StoryProviders
      noPadding
      locale="zh"
      config={{ model: `${providerID}/${modelID}` }}
      connected={[providerID]}
      providers={{
        [providerID]: {
          id: providerID,
          name: "测试模型",
          models: { [modelID]: { id: modelID, name: "测试模型", limit: { context: 128000, output: 8192 } } },
        },
      }}
    >
      <SessionProvider>
        <Qa />
      </SessionProvider>
    </StoryProviders>
  ),
  document.getElementById("root")!,
)
