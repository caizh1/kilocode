import { render } from "solid-js/web"
import { EnterpriseLogin } from "../../webview-ui/src/components/EnterpriseLogin"
import { VSCodeProvider } from "../../webview-ui/src/context/vscode"
import "@chipmate/chipmate-ui/styles"
import "@vscode/codicons/dist/codicon.css"

render(
  () => (
    <VSCodeProvider>
      <EnterpriseLogin>
        <p>登录后的工作界面</p>
      </EnterpriseLogin>
    </VSCodeProvider>
  ),
  document.getElementById("root")!,
)
