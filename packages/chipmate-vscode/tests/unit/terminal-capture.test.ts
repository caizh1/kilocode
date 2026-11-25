import { expect, test } from "bun:test"
import * as vscode from "vscode"
import { getTerminalContents } from "../../src/services/terminal/context"

test("重叠采集排队并恢复原始剪贴板，空复制不产生附件", async () => {
  const original = "普通文本\n"
  const active = vscode.window.activeTerminal
  Object.assign(vscode.window, { activeTerminal: {} })
  let value = original
  let copies = 0
  const copied = Promise.withResolvers<void>()
  const resume = Promise.withResolvers<void>()
  const clipboard = vscode.env.clipboard
  const execute = vscode.commands.executeCommand
  Object.assign(vscode.env, { clipboard: {
    readText: async () => value,
    writeText: async (text: string) => { value = text },
  } })
  Object.assign(vscode.commands, { executeCommand: async (command: string) => {
    if (command.endsWith(".copySelection")) {
      copies++
      if (copies <= 2) value = "输出" + copies + "\n"
      if (copies === 1) { copied.resolve(); await resume.promise }
    }
  } })
  try {
    const first = getTerminalContents()
    await copied.promise
    const second = getTerminalContents()
    await Bun.sleep(0)
    const overlapping = copies
    resume.resolve()
    const results = await Promise.all([first, second])
    expect(overlapping).toBe(1)
    expect(results.map(item => item.content)).toEqual(["输出1", "输出2"])
    expect(value).toBe(original)
    expect((await getTerminalContents()).content).toBe("")
  } finally {
    resume.resolve()
    Object.assign(vscode.window, { activeTerminal: active })
    Object.assign(vscode.commands, { executeCommand: execute })
    Object.assign(vscode.env, { clipboard })
  }
})

test("已取消的排队请求不复制，关闭目标终端后丢弃结果并恢复剪贴板", async () => {
  const clipboard = vscode.env.clipboard
  const execute = vscode.commands.executeCommand
  const original = vscode.window.activeTerminal
  const terminal = { exitStatus: undefined as { code: number } | undefined }
  let value = "普通文本"
  let count = 0
  const copied = Promise.withResolvers<void>()
  const resume = Promise.withResolvers<void>()
  Object.assign(vscode.window, { activeTerminal: terminal })
  Object.assign(vscode.env, { clipboard: {
    readText: async () => value, writeText: async (text: string) => { value = text },
  } })
  Object.assign(vscode.commands, { executeCommand: async (command: string) => {
    if (!command.endsWith(".copySelection")) return
    count++
    value = "终端样本"
    copied.resolve()
    await resume.promise
  } })
  try {
    const first = getTerminalContents()
    await copied.promise
    const stop = new AbortController()
    const cancelled = getTerminalContents(1, undefined, stop.signal)
    stop.abort()
    await expect(cancelled).rejects.toThrow("已取消")
    terminal.exitStatus = { code: 0 }
    resume.resolve()
    await expect(first).rejects.toThrow("关闭")
    expect(count).toBe(1)
    expect(value).toBe("普通文本")
  } finally {
    resume.resolve()
    Object.assign(vscode.window, { activeTerminal: original })
    Object.assign(vscode.commands, { executeCommand: execute })
    Object.assign(vscode.env, { clipboard })
  }
})

test("原生命令超时时调用方结束等待，下一次采集等前一次恢复剪贴板", async () => {
  const original = vscode.window.activeTerminal
  const clipboard = vscode.env.clipboard
  const execute = vscode.commands.executeCommand
  const release = Promise.withResolvers<void>()
  const copied = Promise.withResolvers<void>()
  let count = 0
  let text = "初始剪贴板"
  Object.assign(vscode.window, { activeTerminal: {} })
  Object.assign(vscode.env, { clipboard: { readText: async () => text, writeText: async (value: string) => { text = value } } })
  Object.assign(vscode.commands, { executeCommand: async (command: string) => {
    if (!command.endsWith(".copySelection")) return
    text = "终端" + ++count + "\n"
    if (count === 1) { copied.resolve(); await release.promise }
  } })
  try {
    const first = getTerminalContents()
    await copied.promise
    await expect(first).rejects.toThrow("超时")
    const next = getTerminalContents()
    await Bun.sleep(0)
    expect(count).toBe(1)
    release.resolve()
    expect((await next).content).toBe("终端2")
    expect(text).toBe("初始剪贴板")
  } finally {
    release.resolve()
    Object.assign(vscode.window, { activeTerminal: original })
    Object.assign(vscode.env, { clipboard })
    Object.assign(vscode.commands, { executeCommand: execute })
  }
}, 15_000)
