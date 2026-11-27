import { expect, test } from "bun:test"
import { verifyWebviewModules } from "../../script/webview-modules"

test("离线聊天模块审计覆盖动态导入、循环与缺失文件", async () => {
  const files = new Map([
    ["extension/dist/webview.js", 'import "./chunks/shared.js"; export const load = () => import("./chunks/grammar.js")'],
    ["extension/dist/chunks/shared.js", 'import "./grammar.js"'],
    ["extension/dist/chunks/grammar.js", 'import "./shared.js"'],
  ])
  const read = async (file: string) => { const code = files.get(file); if (code === undefined) throw new Error(`缺失 ${file}`); return code }
  expect(await verifyWebviewModules(read)).toHaveLength(3)
  files.delete("extension/dist/chunks/grammar.js")
  await expect(verifyWebviewModules(read)).rejects.toThrow("缺失")
  files.set("extension/dist/webview.js", 'import("https://invalid.example/code.js")')
  await expect(verifyWebviewModules(read)).rejects.toThrow("包外")
  files.set("extension/dist/webview.js", 'import("../../secret.js")')
  await expect(verifyWebviewModules(read)).rejects.toThrow("越界")
})

test("打包时也校验设置面板独有的依赖", async () => {
  const files = new Map([
    ["extension/dist/webview.js", ""],
    ["extension/dist/settings.js", 'import "./chunks/settings-page.js"'],
  ])
  const read = async (path: string) => {
    const code = files.get(path)
    if (code === undefined) throw new Error("缺失 " + path)
    return code
  }
  await expect(verifyWebviewModules(read, [...files.keys()])).rejects.toThrow("settings-page.js")
})
