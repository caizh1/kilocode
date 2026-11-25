import { ChipMateProvider } from "../../src/ChipMateProvider"
import type { PromptPredictions } from "../../src/chipmate-provider/prompt-prediction"
import type { ChipMateClient } from "@chipmate/sdk/v2/client"
import type { PredictionRequest } from "../../src/shared/prompt-prediction"

// 保留生产消息分发器，替代无关的 VS Code 宿主能力。
export function predictionDispatch(
  service: PromptPredictions,
  client: ChipMateClient,
  directory: string,
  post: (value: unknown) => void,
) {
  let receive: (message: PredictionRequest) => Promise<void> = async () => {
    throw new Error("宿主尚未注册消息处理器")
  }
  const host = {
    opts: {},
    client,
    connectionService: {},
    terminalCaptures: new Map(),
    promptPredictions: service,
    postMessage: post,
    getWorkspaceDirectory: () => directory,
    handleEditorOpenMessage: () => false,
    handleModelSelectorExpandedMessage: async () => false,
    visibleTaskStreams: { handle() {} },
    handleMemoryMessage: async () => false,
    handleChipmateUpdateMessage: async () => {},
    handleIndexingMessage: async () => false,
  }
  const prototype = ChipMateProvider.prototype as unknown as { setupWebviewMessageHandler(webview: unknown): void }
  prototype.setupWebviewMessageHandler.call(host, {
    onDidReceiveMessage(callback: typeof receive) {
      receive = callback
      return { dispose() {} }
    },
  })
  return (message: PredictionRequest) => receive(message)
}
