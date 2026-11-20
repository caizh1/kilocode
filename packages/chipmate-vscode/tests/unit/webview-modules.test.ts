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
