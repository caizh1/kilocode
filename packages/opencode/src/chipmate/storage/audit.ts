import path from "node:path"
import { readFile } from "node:fs/promises"
import { resolveStorageLocation } from "@opencode-ai/core/chipmate/storage-migration/location"
import { readState } from "@opencode-ai/core/chipmate/storage-migration/transaction"
import { hash, verifyInventory } from "@opencode-ai/core/chipmate/storage-migration/files"
import { verifyStorage } from "./verify"

export async function auditStorage(source: string) {
  const location = await resolveStorageLocation(source)
  const state = await readState(location)
  if (state?.phase !== "complete") throw new Error("数据迁移尚未完成")
  const receipt = JSON.parse(await readFile(path.join(location.control, "receipt.json"), "utf8"))
  const manifest = path.join(location.control, `${state.transaction}.jsonl`)
  if (receipt.transaction !== state.transaction || receipt.inventory !== (await hash(manifest)))
    throw new Error("原始备份的迁移收据不一致")
  const backup = path.join(path.dirname(location.control), "backups", state.transaction)
  await verifyInventory(backup, manifest)
  // 备份保持迁移前的绝对 Git 引用，恢复演练需在临时副本中重定位。此处由全文件清单核验其原样完整性。
  const original = await verifyStorage(backup, location.source, { snapshots: false })
  if (original.digest !== receipt.validation) throw new Error("原始备份的数据库或索引读取校验不一致")
  const current = await verifyStorage(location.directory, location.directory, { live: true, snapshots: false })
  return { files: receipt.count, bytes: receipt.bytes, backup: original, current }
}
