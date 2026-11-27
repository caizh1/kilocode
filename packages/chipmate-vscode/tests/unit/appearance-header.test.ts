import { expect, test } from "bun:test"
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { runInNewContext } from "node:vm"
import * as vscode from "vscode"
import { buildWebviewHtml } from "../../src/utils"

test("独立面板在聊天脚本启动前保存宿主的准确草稿键", () => {
  const uri = vscode.Uri.file("/验收/资源")
  const mainEditor = {
    sessionSurfaceVersion: 1,
    key: { kind: "draft", id: "sidebar-pending:原稿" },
    draftRevision: 3,
    enterpriseAccountScope: "账号甲",
  } as const
  const html = buildWebviewHtml({ cspSource: "vscode-webview://验收" } as vscode.Webview, {
    scriptUri: uri, styleUri: uri, iconsBaseUri: uri, motionBaseUri: uri, workerUri: uri, title: "验收", mainEditor,
  })
  const script = [...html.matchAll(/<script nonce="[^"]+">([\s\S]*?)<\/script>/g)]
    .find((match) => match[1].includes("api.setState"))?.[1]
  expect(script).toBeDefined()
  let state: unknown
  const api = {
    getState: () => ({ sidebarActiveSessionTabID: "main-pending:旧占位", preferences: "保留" }),
    setState: (value: unknown) => { state = value },
  }
  const window = {}
  runInNewContext(script!, { window, acquireVsCodeApi: () => api })
  expect(state).toMatchObject({
    ...mainEditor, sidebarActiveSessionTabID: mainEditor.key.id, sidebarSessionTabIDs: [mainEditor.key.id], preferences: "保留",
  })
  expect(window).toMatchObject({ __chipmateWebviewApi: api })
})

test("首屏标记区分原生侧栏导航与独立面板", () => {
  const uri = vscode.Uri.file("/验收/资源")
  const options = {
    scriptUri: uri,
    styleUri: uri,
    iconsBaseUri: uri,
    motionBaseUri: uri,
    workerUri: uri,
    title: "验收",
  }
  const webview = { cspSource: "vscode-webview://验收" } as vscode.Webview
  expect(buildWebviewHtml(webview, { ...options, nativeNavigation: true })).toContain(
    'data-chipmate-native-navigation="true"',
  )
  expect(buildWebviewHtml(webview, options)).toContain('data-chipmate-native-navigation="false"')
})

test("单独打开设置时启动脚本直接收到目标页和栏目", () => {
  const uri = vscode.Uri.file("/验收/资源")
  const script = vscode.Uri.file("/验收/dist/settings.js")
  const initialPanel = { view: "settings", tab: "indexing" } as const
  const html = buildWebviewHtml({ cspSource: "vscode-webview://验收" } as vscode.Webview, {
    scriptUri: script, styleUri: uri, iconsBaseUri: uri, motionBaseUri: uri, workerUri: uri, title: "验收", initialPanel,
  })
  const inline = [...html.matchAll(/<script nonce="[^"]+">([\s\S]*?)<\/script>/g)]
    .find((match) => match[1].includes("CHIPMATE_INITIAL_PANEL"))
  expect(html).toContain('<script type="module" nonce="')
  expect(inline?.index).toBeLessThan(html.indexOf(`src="${script}"`))
  const window = {}
  runInNewContext(inline![1]!, { window })
  expect(window).toEqual({ CHIPMATE_INITIAL_PANEL: initialPanel })
})

test("安装与升级沿用原版默认，页面不由宿主主题启用未来风", async () => {
  const manifest = await Bun.file(new URL("../../package.json", import.meta.url)).json()
  expect(manifest.contributes.configuration.properties["chipmate.v2.appearance.skin"].default).toBe("default")
  const uri = vscode.Uri.file("/验收/资源")
  const html = buildWebviewHtml({ cspSource: "vscode-webview://验收" } as vscode.Webview, {
    scriptUri: uri,
    styleUri: uri,
    iconsBaseUri: uri,
    motionBaseUri: uri,
    workerUri: uri,
    title: "默认验收",
  })
  expect(html).toContain('data-chipmate-skin="default"')
  expect(html).not.toContain('data-color-scheme="dark"')
  for (const name of ["page", "composer", "tab"]) expect(html).toContain(`--future-${name}-frame: url(`)
  // 受控错误默认值会被同一首屏断言拒绝。
  expect(html.replace('data-chipmate-skin="default"', 'data-chipmate-skin="night-city"')).not.toContain(
    'data-chipmate-skin="default"',
  )
})

test("设置首屏提前载入本包分片，聊天窗口保持原加载时序", async () => {
  const root = await mkdtemp(join(tmpdir(), "chipmate-settings-"))
  try {
    await mkdir(join(root, "dist"))
    await writeFile(join(root, "dist", "settings-preload.json"), JSON.stringify(["chunk-A.js", "../outside.js"]))
    const uri = vscode.Uri.file(root)
    const opts = { extensionUri: uri, scriptUri: uri, styleUri: uri, iconsBaseUri: uri, motionBaseUri: uri, workerUri: uri, title: "验收" }
    const webview = { cspSource: "vscode-webview://test", asWebviewUri: (value: vscode.Uri) => ({ ...value, toString: () => value.path }) } as vscode.Webview
    const page = buildWebviewHtml(webview, { ...opts, initialPanel: { view: "settings" } })
    expect(page).toContain('rel="modulepreload" nonce="')
    expect(page).toContain("chunk-A.js")
    expect(page).not.toContain("outside.js")
    expect(buildWebviewHtml(webview, opts)).not.toContain("modulepreload")
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
