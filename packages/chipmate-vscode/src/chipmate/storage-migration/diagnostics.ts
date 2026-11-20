import * as vscode from "vscode"
import path from "node:path"
import { resolveStorageLocation } from "@opencode-ai/core/chipmate/storage-migration/location"
import { readState } from "@opencode-ai/core/chipmate/storage-migration/transaction"
import { durable } from "@opencode-ai/core/chipmate/storage-migration/files"
import { originalStorage } from "../storage"
import { exec } from "../../util/process"
import { resolveCliPath, resolveManagedServerEnv } from "../../services/cli-backend/server-manager"
import { resolveLanceDBEnv } from "../../services/cli-backend/cli-resources"
import { requestStorageRetry } from "./retry"

export function registerStorageDiagnostics(context: vscode.ExtensionContext) {
  context.subscriptions.push(
    vscode.commands.registerCommand("chipmate.v2.retryStorageMigration", async () => {
      const source = originalStorage(context)
      const location = await resolveStorageLocation(source.fsPath)
      if ((await readState(location))?.phase === "complete") {
        await vscode.window.showInformationMessage("本地数据迁移已完成")
        return
      }
      await requestStorageRetry(source, context.extensionPath)
    }),
    vscode.commands.registerCommand("chipmate.v2.storageStatus", async () => {
      const location = await resolveStorageLocation(originalStorage(context).fsPath)
      const result = await exec(resolveCliPath(context.extensionPath), ["storage-status", location.source, "--json"], {
        timeout: 5000,
        env: resolveManagedServerEnv(process.env, path.join(location.control, "verifier")),
      })
      const status = JSON.parse(result.stdout)
      const document = await vscode.workspace.openTextDocument({
        language: "json",
        content: JSON.stringify(
          {
            数据目录: status.location,
            迁移阶段: status.phase,
          原因: status.reason,
            协调请求: status.request,
            相关进程: status.participants,
            阻塞原因: status.blockers,
          },
          null,
          2,
        ),
      })
      await vscode.window.showTextDocument(document)
    }),
    vscode.commands.registerCommand("chipmate.v2.verifyStorageMigration", async () => {
      const location = await resolveStorageLocation(originalStorage(context).fsPath)
      const state = await readState(location)
      if (state?.phase !== "complete") {
        await vscode.window.showWarningMessage("数据迁移尚未完成，请先处理数据优化提示中的原因。")
        return
      }
      await vscode.window.withProgress(
        { location: vscode.ProgressLocation.Notification, title: "正在检查迁移后的本地数据" },
        async () => {
          try {
            const result = await exec(resolveCliPath(context.extensionPath), ["storage-audit", location.source], {
              timeout: 10 * 60 * 1000,
              maxBuffer: 1024 * 1024,
              env: {
                ...resolveManagedServerEnv(process.env, path.join(location.control, "verifier")),
                ...resolveLanceDBEnv(context.extensionPath),
              },
            })
            const verification = JSON.parse(result.stdout.trim())
            const report = path.join(location.control, "acceptance.json")
            await durable(report, {
              说明: "此报告覆盖迁移状态和原生数据读取，界面交互及窗口内存仍需现场验收。",
              扩展版本: context.extension.packageJSON.version,
              编辑器版本: vscode.version,
              系统: process.platform,
              迁移阶段: state.phase,
              文件数量: verification.files,
              原始字节数: verification.bytes,
              原始备份校验: "通过",
              数据库数量: verification.current.databases,
              当前读取摘要: verification.current.digest,
              完整交互验收: "待验收",
              详情页内存验收: "待验收",
            })
            const document = await vscode.workspace.openTextDocument(vscode.Uri.file(report))
            await vscode.window.showTextDocument(document)
          } catch (error) {
            await vscode.window.showErrorMessage(
              `迁移数据检查失败：${error instanceof Error ? error.message : "未知错误"}`,
            )
          }
        },
      )
    }),
  )
}
