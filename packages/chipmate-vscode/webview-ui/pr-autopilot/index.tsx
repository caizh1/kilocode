import "../appearance"
import "@chipmate/chipmate-ui/styles"
import "../src/styles/titanium-studio.css"
import "./pr-autopilot.css"
import { render } from "solid-js/web"
import { PrApp } from "./PrApp"

const root = document.getElementById("root")
if (!root) throw new Error("找不到我的 PR 页面")
render(() => <PrApp />, root)
