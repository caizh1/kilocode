const { execFile } = require("node:child_process")
const path = require("node:path")
const vscode = require("vscode")

let active = false
function capture() {
  if (active) throw new Error("已有截图正在进行")
  if (process.platform !== "win32") throw new Error("请在 Windows 客户端安装 ChipMate 本机截图组件")
  active = true
  const command =
    "$ErrorActionPreference='Stop'; Add-Type -Path $env:CHIPMATE_CAPTURE_SOURCE -ReferencedAssemblies System.Windows.Forms,System.Drawing,Microsoft.VisualBasic; [ChipMateCapture]::Run()"
  return new Promise((resolve, reject) => {
    execFile(
      path.join(process.env.SystemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
      ["-NoProfile", "-NonInteractive", "-STA", "-Command", command],
      {
        windowsHide: true,
        timeout: 300000,
        maxBuffer: 6 * 1024 * 1024,
        env: { ...process.env, CHIPMATE_CAPTURE_SOURCE: path.join(__dirname, "Capture.cs") },
      },
      (error, stdout) => {
        active = false
        if (error) return reject(new Error("截图失败，请检查 Windows 桌面和 PowerShell 权限"))
        resolve(stdout.trim())
      },
    )
  })
}
exports.activate = (context) => {
  context.subscriptions.push(vscode.commands.registerCommand("chipmate.desktop.capture", capture))
  context.subscriptions.push(
    vscode.commands.registerCommand("chipmate.desktop.captureVersion", () => require("./package.json").version),
  )
}
