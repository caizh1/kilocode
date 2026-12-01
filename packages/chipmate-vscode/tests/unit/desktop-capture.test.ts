import { afterEach, beforeEach, expect, test } from "bun:test"
import * as vscode from "vscode"
import { version as captureVersion } from "../../capture/package.json"
import { handleEditorAction } from "../../src/chipmate-provider/editor-actions"

const execute = vscode.commands.executeCommand
const extension = vscode.extensions.getExtension
const error = vscode.window.showErrorMessage
const uri = vscode.Uri.file("/chipmate")
const commands: string[] = []
const errors: string[] = []
let version: string | undefined
let install: () => void

beforeEach(() => {
  version = undefined
  install = () => { version = captureVersion }
  commands.length = errors.length = 0
  vscode.extensions.getExtension = ((id: string) =>
    id === "chipmate.chipmate" ? { extensionUri: uri } : undefined) as typeof extension
  vscode.window.showErrorMessage = ((message: string) => {
    errors.push(message)
    return Promise.resolve(undefined)
  }) as typeof error
  vscode.commands.executeCommand = (async (command: string, ...args: unknown[]) => {
    commands.push(command)
    switch (command) {
      case "chipmate.desktop.captureVersion":
        if (!version) throw new Error("旧版组件没有版本查询命令")
        return version
      case "workbench.extensions.installExtension":
        expect(args).toEqual([vscode.Uri.joinPath(uri, "dist", "desktop-capture.vsix")])
        return install()
      case "chipmate.desktop.capture":
        return "截图数据"
      default:
        throw new Error(`意外命令：${command}`)
    }
  }) as typeof execute
})

afterEach(() => {
  vscode.commands.executeCommand = execute
  vscode.extensions.getExtension = extension
  vscode.window.showErrorMessage = error
})

function capture() {
  return new Promise((resolve) => {
    expect(handleEditorAction({ type: "captureDesktop", id: "请求" }, { dir: () => "/项目", post: resolve })).toBe(true)
  })
}

test.each([undefined, "1.0.1"])("先升级旧截图组件 %s，再把截图送回同一个草稿请求", async (previous) => {
  version = previous
  expect(await capture()).toEqual({ type: "captureResult", id: "请求", image: "截图数据" })
  expect(commands).toEqual([
    "chipmate.desktop.captureVersion",
    "workbench.extensions.installExtension",
    "chipmate.desktop.captureVersion",
    "chipmate.desktop.capture",
  ])
  expect(errors).toEqual([])
})

test("与内置版本相同的组件直接响应截图", async () => {
  version = captureVersion
  expect(await capture()).toEqual({ type: "captureResult", id: "请求", image: "截图数据" })
  expect(commands).toEqual(["chipmate.desktop.captureVersion", "chipmate.desktop.capture"])
})

test("旧版组件在更新后仍运行时，回收截图请求并提示重新加载", async () => {
  install = () => { version = "1.0.1" }
  expect(await capture()).toEqual({ type: "captureResult", id: "请求" })
  expect(commands).not.toContain("chipmate.desktop.capture")
  expect(errors).toEqual(["请重新加载 VS Code，以启用新版截图组件。"])
})
