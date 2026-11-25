import * as vscode from "vscode"
import { truncateTerminalOutput, type TerminalLimitOptions, type TerminalOutput } from "./truncate"

function trimPrompt(content: string) {
  const lines = content.split("\n")
  const last = lines.pop()?.trim()
  if (!last) return content

  const idx = lines.reduce((found, line, index) => (line.trim().startsWith(last) ? index : found), -1)
  return idx >= 0 ? lines.slice(idx).join("\n") : content
}

async function selectPrevious(count: number): Promise<void> {
  if (count <= 0) return
  await vscode.commands.executeCommand("workbench.action.terminal.selectToPreviousCommand")
  await selectPrevious(count - 1)
}

// 所有使用系统剪贴板的入口共享队列，原生操作清理结束后才允许下一次采集。
let busy = false
const waiting = new Set<() => void>()

function acquire(signal: AbortSignal) {
  signal.throwIfAborted()
  if (!busy) {
    busy = true
    return Promise.resolve()
  }
  return new Promise<void>((resolve, reject) => {
    const cancel = () => {
      waiting.delete(resume)
      reject(signal.reason)
    }
    const resume = () => {
      waiting.delete(resume)
      signal.removeEventListener("abort", cancel)
      resolve()
    }
    waiting.add(resume)
    signal.addEventListener("abort", cancel, { once: true })
  })
}

function release() {
  const next = waiting.values().next().value
  if (next) next()
  else busy = false
}

export async function getTerminalContents(commands = -1, opts?: TerminalLimitOptions, cancel?: AbortSignal, prepare?: (signal: AbortSignal) => Promise<() => boolean>): Promise<TerminalOutput> {
  if (waiting.size >= 31) throw new Error("终端采集队列已满，请重试")
  let target = vscode.window.activeTerminal
  const controller = new AbortController()
  const abort = () => controller.abort(new Error("终端采集已取消或超时"))
  const timer = setTimeout(abort, 10_000)
  cancel?.addEventListener("abort", abort, { once: true })
  if (cancel?.aborted) abort()
  const check = () => {
    controller.signal.throwIfAborted()
    if (!target || vscode.window.activeTerminal !== target || target.exitStatus) throw new Error("终端已切换或关闭")
  }
  const capture = async () => {
    check()
    const saved = await vscode.env.clipboard.readText()
    let selected = false
    let copied: string | undefined
    try {
      check()
      if (commands < 0) await vscode.commands.executeCommand("workbench.action.terminal.selectAll")
      else await selectPrevious(commands)
      selected = true
      check()
      await vscode.commands.executeCommand("workbench.action.terminal.copySelection")
      copied = await vscode.env.clipboard.readText()
      check()
      if (copied === saved) return { content: "", truncated: false }
      return truncateTerminalOutput(trimPrompt(copied.trim()), opts)
    } finally {
      try {
        if (selected && target === vscode.window.activeTerminal) await vscode.commands.executeCommand("workbench.action.terminal.clearSelection")
      } finally {
        if (copied !== undefined && copied !== saved) {
          if (await vscode.env.clipboard.readText() !== copied) throw new Error("采集期间剪贴板已改变，请重试")
          await vscode.env.clipboard.writeText(saved)
        }
      }
    }
  }
  const work = (async () => {
    await acquire(controller.signal)
    let subscription: vscode.Disposable | undefined
    try {
      if (prepare) {
        const matches = await prepare(controller.signal)
        if (!matches()) throw new Error("目标终端已切换或关闭")
        target = vscode.window.activeTerminal
      }
      subscription = vscode.window.onDidChangeActiveTerminal?.(terminal => {
        if (terminal !== target) abort()
      })
      const result = await capture()
      check()
      return result
    } finally {
      subscription?.dispose()
      release()
    }
  })()
  const cancelled = new Promise<never>((_, reject) => {
    if (controller.signal.aborted) reject(controller.signal.reason)
    else controller.signal.addEventListener("abort", () => reject(controller.signal.reason), { once: true })
  })
  try {
    return await Promise.race([work, cancelled])
  } finally {
    clearTimeout(timer)
    cancel?.removeEventListener("abort", abort)
  }
}
