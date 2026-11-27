import { posix } from "node:path"

/** 从面板入口逐层校验静态和动态模块，防止离线包缺少懒加载资源。 */
export async function verifyWebviewModules(read: (file: string) => Promise<string>, entries = ["extension/dist/webview.js"]) {
  const visited = new Set<string>()
  const pending = [...entries]
  const scanner = new Bun.Transpiler({ loader: "js" })
  while (pending.length) {
    const file = pending.pop()!
    if (visited.has(file)) continue
    visited.add(file)
    const code = await read(file)
    for (const dependency of scanner.scanImports(code)) {
      if (!dependency.path.startsWith(".")) throw new Error(`聊天模块不能依赖包外脚本：${file} -> ${dependency.path}`)
      const next = posix.normalize(posix.join(posix.dirname(file), dependency.path))
      if (!next.startsWith("extension/dist/")) throw new Error(`聊天模块路径越界：${next}`)
      if (!visited.has(next)) pending.push(next)
    }
  }
  return [...visited]
}

// 这些跨界面协议名在压缩构建中保持不变。旧发行包也有侧聊按钮，但没有先开面板的入口。
export function verifySideChatHost(bundle: string): void {
  for (const message of ["chipmate.v2.openPendingSideChat", "sideChat.composerReady", "sideChat.composerSend"]) {
    if (!bundle.includes(message)) throw new Error(`VSIX 缺少侧聊面板协议 ${message}，请检查发布基线。`)
  }
}
