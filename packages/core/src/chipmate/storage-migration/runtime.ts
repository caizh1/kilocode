import { readFileSync, existsSync } from "node:fs"
import path from "node:path"
import { createHash } from "node:crypto"
import { sameStoragePath, storageLocator, type StorageLocation } from "./location"
import { durable } from "./files"
import { StorageStartupError } from "./startup-error"

let active: StorageLocation | undefined

export function assertStorageRuntime(root: string, source?: string, generation?: string) {
  active = undefined
  if (!source || path.basename(source) !== "v2") return
  let record: { value: StorageLocation; sha256: string }
  try {
    record = JSON.parse(readFileSync(path.join(path.dirname(source), ".chipmate-storage.json"), "utf8"))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT" && sameStoragePath(root, source)) return
    throw new StorageStartupError(error instanceof SyntaxError ? "locator_invalid" : "locator_unreadable", { cause: error })
  }
  const location = record?.value
  if (
    !location ||
    location.schema !== 1 ||
    record.sha256 !== storageLocator(location).sha256 ||
    typeof location.directory !== "string" ||
    !path.isAbsolute(location.directory)
  ) {
    throw new StorageStartupError("locator_invalid")
  }
  if (!sameStoragePath(root, path.join(location.directory, "v2")))
    throw new StorageStartupError("directory_mismatch")
  if (generation !== String(location.generation))
    throw new StorageStartupError("generation_mismatch")
  active = location
}

function databaseMarker(filename: string) {
  if (!active || !path.isAbsolute(filename)) return
  const relative = path.relative(active.directory, filename)
  if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) return
  const id = createHash("sha256").update(relative).digest("hex")
  return { file: path.join(active.control, "databases", `${id}.json`), relative }
}

export function assertStorageDatabase(filename: string) {
  const marker = databaseMarker(filename)
  if (!marker || !existsSync(marker.file)) return
  const record = JSON.parse(readFileSync(marker.file, "utf8"))
  if (record.schema !== 1 || record.relative !== marker.relative || !existsSync(filename)) {
    throw new Error("已使用的数据库文件或登记记录缺失，已停止创建空数据库；请保留当前数据目录进行恢复")
  }
}

export async function recordStorageDatabase(filename: string) {
  const marker = databaseMarker(filename)
  if (!marker || existsSync(marker.file)) return
  if (!existsSync(filename)) throw new Error("数据库初始化后文件未落盘，已停止启动")
  await durable(marker.file, { schema: 1, relative: marker.relative })
}
