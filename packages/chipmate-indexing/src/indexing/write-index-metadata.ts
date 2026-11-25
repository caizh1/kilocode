import { readFile, rename, rm, writeFile } from "node:fs/promises"
import { Log } from "../util/log"

const log = Log.create({ service: "index-metadata" })

export async function writeIndexMetadata(file: string, metadata: object): Promise<void> {
  const temporary = `${file}.${globalThis.crypto.randomUUID()}.tmp`
  const serialized = JSON.stringify(metadata)
  try {
    await writeFile(temporary, serialized, { encoding: "utf8", flush: true })
    if (await readFile(temporary, "utf8") !== serialized) throw new Error("索引元数据写入校验失败")
    await rename(temporary, file)
  } catch (error) {
    await rm(temporary, { force: true }).catch((cleanup) => log.warn("清理索引元数据临时文件失败", { cleanup }))
    throw error
  }
}
