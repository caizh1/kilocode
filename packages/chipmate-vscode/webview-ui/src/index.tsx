import "../appearance"
import "../attention"
/* @refresh reload */
import "@chipmate/chipmate-ui/styles"
import "@vscode/codicons/dist/codicon.css"
import { render } from "solid-js/web"
import App from "./App"

const root = document.getElementById("root")

if (!root) {
  throw new Error("Root element not found")
}

const dispose = render(() => <App />, root)
// 关闭宿主页面时同步释放组件、订阅、计时器和 DOM，避免等待整页垃圾回收。
window.addEventListener("pagehide", (event) => { if (!event.persisted) dispose() })
