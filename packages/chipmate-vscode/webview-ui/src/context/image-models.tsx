import { createContext, createSignal, onCleanup, useContext, type Accessor, type ParentComponent } from "solid-js"
import { useVSCode } from "./vscode"
import type { ExtensionMessage } from "../types/messages"

export type ImageModel = {
  id: string
  name: string
  description?: string
}

type ImageModelsContextValue = {
  load?: () => void
  models: Accessor<ImageModel[]>
}

export const ImageModelsContext = createContext<ImageModelsContextValue>()

export const ImageModelsProvider: ParentComponent<{ onDemand?: boolean }> = (props) => {
  const vscode = useVSCode()
  const [models, setModels] = createSignal<ImageModel[]>([])

  const request = () => vscode.postMessage({ type: "requestImageModels" })

  const unsubscribe = vscode.onMessage((message: ExtensionMessage) => {
    if (message.type !== "imageModelsLoaded") return
    setModels(message.models)
  })

  let retry: ReturnType<typeof setTimeout> | undefined
  const load = () => {
    if (retry !== undefined) return
    request()
    retry = setTimeout(request, 3000)
  }
  if (!props.onDemand) load()
  onCleanup(() => clearTimeout(retry))

  onCleanup(unsubscribe)

  return <ImageModelsContext.Provider value={{ models, load }}>{props.children}</ImageModelsContext.Provider>
}

export function useImageModels(): ImageModelsContextValue {
  const context = useContext(ImageModelsContext)
  if (!context) {
    throw new Error("useImageModels must be used within an ImageModelsProvider")
  }
  context.load?.()
  return context
}
