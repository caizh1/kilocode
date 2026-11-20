import { onMount } from "solid-js"
import { render } from "solid-js/web"
import { useDialog } from "@chipmate/chipmate-ui/context/dialog"
import "@chipmate/chipmate-ui/styles"
import { applyChipMateTheme, applyVscodeTheme } from "../../../chipmate-ui/src/stories/theme-decorator"
import CustomProviderDialog from "../../webview-ui/src/components/settings/CustomProviderDialog"
import { StoryProviders } from "../../webview-ui/src/stories/StoryProviders"

applyVscodeTheme("dark-modern")
applyChipMateTheme("chipmate-vscode", "dark")

function Setup() {
  const dialog = useDialog()
  onMount(() =>
    dialog.show(() => (
      <CustomProviderDialog
        defaults={{
          providerID: "chipmate",
          name: "ChipMate",
          npm: "@ai-sdk/openai-compatible",
          baseURL: `${location.origin}/v1`,
          modelID: "deepseek-chat",
          autocompleteModelID: "autocomplete-unavailable",
          variant: "low",
        }}
      />
    )),
  )
  return <p>模型配置验证</p>
}

render(
  () => (
    <StoryProviders noPadding locale="zh" providers={{}} connected={[]}>
      <Setup />
    </StoryProviders>
  ),
  document.getElementById("root")!,
)
