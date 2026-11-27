import fs from "node:fs/promises"
import path from "node:path"
import * as vscode from "vscode"
import { LocalImportRegistry } from "../../src/services/marketplace/local-import-registry"
import { LocalSkillImporter } from "../../src/services/marketplace/local-import"

const [root, source, project] = process.argv.slice(2)
const storage = path.join(root, "profile")
Object.assign(vscode.workspace.fs, {
  createDirectory: (uri: vscode.Uri) => fs.mkdir(uri.fsPath, { recursive: true }),
  readFile: (uri: vscode.Uri) => fs.readFile(uri.fsPath),
  writeFile: (uri: vscode.Uri, bytes: Uint8Array) => fs.writeFile(uri.fsPath, bytes),
  rename: (from: vscode.Uri, to: vscode.Uri) => fs.rename(from.fsPath, to.fsPath),
})
const registry = new LocalImportRegistry({ globalStorageUri: vscode.Uri.file(storage) } as vscode.ExtensionContext)
async function pause() {
  process.stdout.write("登记已持久化\n")
  await Bun.sleep(60_000)
}
const commit = registry.cas.bind(registry)
registry.cas = async (...args) => {
  const installed = await commit(...args)
  await pause()
  return installed
}
const put = registry.put.bind(registry)
registry.put = async (item) => {
  await put(item)
  await pause()
}
const importer = new LocalSkillImporter(registry, undefined, undefined, root, path.join(storage, "config"))
const preview = await importer.preview(source, project)
await importer.install(
  { scope: "project", token: preview.token, candidateIds: [preview.candidates[0]!.key], replaceIds: [] },
  project,
)
