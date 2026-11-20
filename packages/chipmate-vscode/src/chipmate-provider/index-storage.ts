import * as vscode from "vscode"
import type { IndexStorageCatalog, IndexStorageRequest, IndexStorageResponse } from "../shared/index-storage"

type Connection = { baseUrl: string; password: string }

export async function handleIndexStorage(
  request: IndexStorageRequest,
  config: Connection | null,
  directory: string | undefined,
  send: (response: IndexStorageResponse) => void,
) {
  const respond = (result: Omit<IndexStorageResponse, "type" | "id">) =>
    send({ type: "indexStorage.response", id: request.id, ...result })
  if (!config) {
    respond({ error: "ChipMate 后端尚未连接，请稍后重试" })
    return
  }

  const authorization = `Basic ${Buffer.from(`chipmate:${config.password}`).toString("base64")}`
  const fetchStorage = async (workspace: string | undefined, body?: object) => {
    const headers = new Headers({ Authorization: authorization })
    if (workspace) headers.set("x-chipmate-directory", encodeURIComponent(workspace))
    if (body) headers.set("Content-Type", "application/json")
    const response = await fetch(`${config.baseUrl}/indexing/storage`, {
      method: body ? "POST" : "GET",
      headers,
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(25_000),
    })
    if (!response.ok) throw new Error(`索引存储请求失败（HTTP ${response.status}）`)
    return response.json()
  }

  try {
    const catalog = (await fetchStorage(directory)) as IndexStorageCatalog
    if (request.type === "indexStorage.list") {
      respond({ data: catalog })
      return
    }

    const current = new Map(catalog.projects.map((row) => [row.workspace, row]))
    const projects = request.projects.filter((row) => current.get(row.workspace)?.revision === row.revision)
    if (!projects.length || projects.length !== request.projects.length) {
      respond({ data: catalog, error: "索引状态已变化，请刷新后再操作" })
      return
    }
    let location: string | undefined
    if (request.action === "location") {
      const picked = await vscode.window.showOpenDialog({
        canSelectFolders: true,
        canSelectFiles: false,
        canSelectMany: false,
      })
      if (!picked?.length) {
        respond({ data: catalog })
        return
      }
      location = picked[0]!.fsPath
    }
    if (request.action === "delete") {
      const confirm = "删除索引并暂停重建"
      const detail = projects
        .map((row) => {
          const size = ((current.get(row.workspace)!.code + current.get(row.workspace)!.documents) / 1_048_576).toFixed(
            1,
          )
          return `${row.workspace}  ·  ${size} MiB`
        })
        .join("\n")
      const choice = await vscode.window.showWarningMessage(
        `删除 ${projects.length} 个项目的本地索引？`,
        { modal: true, detail },
        confirm,
      )
      if (choice !== confirm) {
        respond({ data: catalog })
        return
      }
    }

    const errors: string[] = []
    for (const row of projects) {
      try {
        const result = await fetchStorage(row.workspace, { action: request.action, revision: row.revision, location })
        if (result.error) errors.push(`${row.workspace} · ${result.error}`)
      } catch (error) {
        errors.push(`${row.workspace} · ${error instanceof Error ? error.message : String(error)}`)
      }
    }
    respond({ data: await fetchStorage(directory), error: errors.length ? errors.join("\n") : undefined })
  } catch (error) {
    respond({ error: error instanceof Error ? error.message : String(error) })
  }
}
