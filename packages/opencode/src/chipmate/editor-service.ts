import { mkdir, rename, writeFile } from "node:fs/promises"
import path from "node:path"
import { EditorService } from "@opencode-ai/core/chipmate/editor-service"
import { ChipMateShutdown } from "./cli/shutdown"
import { registerEditorClientService } from "./editor-ownership"

let current: EditorService | undefined
export function editorService() { return current }

/** 只在显式的编辑器共享模式启动，独立 CLI 与 isolated 模式保持原入口。 */
export async function startEditorService() {
  if (process.env.CHIPMATE_SHARED_EDITOR !== "1") return
  const root = process.env.CHIPMATE_SHARED_EDITOR_DIRECTORY
  const scope = process.env.CHIPMATE_SHARED_EDITOR_SCOPE
  const account = process.env.CHIPMATE_SHARED_EDITOR_ACCOUNT
  const password = process.env.CHIPMATE_SERVER_PASSWORD
  const storage = process.env.CHIPMATE_VSCODE_GLOBAL_STORAGE
  if (!root || !scope || !account || !password || !storage) throw new Error("共享编辑器启动参数不完整")
  const service = new EditorService({
    scope, account, password, loginStorage: storage, statistics: path.join(storage, "ai-statistics", "v1"),
    stop: ChipMateShutdown.stopSharedEditor,
  })
  try {
    const started = await service.start()
    Object.assign(process.env, started.environment)
    current = service
    registerEditorClientService(service)
    // 共享进程由所有客户端共同管理，不能继承第一个扩展宿主的单 PID 看门狗。
    delete process.env.CHIPMATE_PARENT_PID
    await mkdir(root, { recursive: true, mode: 0o700 })
    const temporary = path.join(root, `control-${process.pid}.tmp`)
    await writeFile(temporary, JSON.stringify({ url: started.url, pid: process.pid, scope }), { mode: 0o600 })
    await rename(temporary, path.join(root, "control.json"))
    ChipMateShutdown.register(async () => { current = undefined; registerEditorClientService(undefined); await service.dispose() })
  } catch (error) {
    current = undefined
    registerEditorClientService(undefined)
    await service.dispose()
    throw error
  }
}
