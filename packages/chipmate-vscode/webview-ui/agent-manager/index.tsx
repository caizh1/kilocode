import "../appearance"
import "../attention"
// Agent Manager SolidJS entry point
// Shares components and providers with the sidebar webview
// webviewReady is sent by ServerProvider inside the component tree

import { render } from "solid-js/web"
import "@chipmate/chipmate-ui/styles"
import "../src/styles/chat.css"
import { AgentManagerApp } from "./AgentManagerProviders"

const root = document.getElementById("root")
if (root) {
  render(() => <AgentManagerApp />, root)
}
