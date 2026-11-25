import "../appearance"
import "../attention"
import { createSignal, onCleanup } from "solid-js"
import { render } from "solid-js/web"
import { ThemeProvider } from "@chipmate/chipmate-ui/theme"
import { DialogProvider } from "@chipmate/chipmate-ui/context/dialog"
import { Toast } from "@chipmate/chipmate-ui/toast"
import { EnterpriseLogin } from "./components/EnterpriseLogin"
import Settings from "./components/settings/Settings"
import { VSCodeProvider, useVSCode } from "./context/vscode"
import { ServerProvider } from "./context/server"
import { LanguageBridge } from "./context/language-bridge"
import { ProviderProvider } from "./context/provider"
import { ConfigProvider } from "./context/config"
import { DisplayProvider } from "./context/display"
import { WorkStyleProvider } from "./context/work-style"
import { IndexingProvider } from "./context/indexing"
import { ChipMateEmbeddingModelsProvider } from "./context/chipmate-embedding-models"
import { ImageModelsProvider } from "./context/image-models"
import { SessionProvider } from "./context/session"
import { MemoryProvider } from "./context/memory"

function SettingsPanel() {
  const vscode = useVSCode()
  const initial = (window as Window & { CHIPMATE_INITIAL_PANEL?: { tab?: string } }).CHIPMATE_INITIAL_PANEL
  const [tab, setTab] = createSignal(initial?.tab)
  onCleanup(vscode.onMessage(message => {
    if (message.type === "navigate" && message.view === "settings" && message.tab) setTab(message.tab)
  }))
  return <div class="container"><Settings tab={tab()} onTabChange={setTab}
    onClose={() => vscode.postMessage({ type: "closePanel" })} /></div>
}

const root = document.getElementById("root")
if (!root) throw new Error("设置面板缺少根节点")
const dispose = render(() => (
  <ThemeProvider defaultTheme="chipmate-vscode">
    <DialogProvider>
      <VSCodeProvider>
        <EnterpriseLogin>
          <ServerProvider>
            <LanguageBridge>
              <ProviderProvider>
                <ConfigProvider>
                  <DisplayProvider>
                    <WorkStyleProvider>
                      <IndexingProvider onDemand>
                        <ChipMateEmbeddingModelsProvider onDemand>
                          <ImageModelsProvider onDemand>
                            <SessionProvider onDemandMcp>
                              <MemoryProvider onDemand><SettingsPanel /></MemoryProvider>
                            </SessionProvider>
                          </ImageModelsProvider>
                        </ChipMateEmbeddingModelsProvider>
                      </IndexingProvider>
                    </WorkStyleProvider>
                  </DisplayProvider>
                </ConfigProvider>
              </ProviderProvider>
            </LanguageBridge>
          </ServerProvider>
        </EnterpriseLogin>
      </VSCodeProvider>
      <Toast.Region />
    </DialogProvider>
  </ThemeProvider>
), root)
window.addEventListener("pagehide", event => { if (!event.persisted) dispose() })
