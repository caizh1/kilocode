import { createReadStream } from "node:fs"
import { readFile, stat } from "node:fs/promises"
import { createInterface } from "node:readline"

/** 索引分片以原子改名发布后不再追加；小文件按实际大小读取，避免每个文件分配 64 KiB 流缓冲。 */
export async function* postingLines(file: string) {
  if ((await stat(file)).size <= 64 * 1024) {
    for (const line of (await readFile(file, "utf8")).split(/\r?\n/)) yield line
    return
  }
  const input = createReadStream(file, { highWaterMark: 16 * 1024 })
  const lines = createInterface({ input, crlfDelay: Infinity })
  try {
    for await (const line of lines) yield line
  } finally {
    lines.close()
    input.destroy()
  }
}
