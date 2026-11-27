import { createHash } from "node:crypto"
import { constants } from "node:fs"
import { open, type FileHandle } from "node:fs/promises"
import { MAX_FILE_SIZE_BYTES } from "../constants"
import { isBinary } from "./is-binary"

export type IndexableSource = { content: string; hash: string }

export function missingIndexablePath(error: unknown): boolean {
  return !!error && typeof error === "object" && "code" in error &&
    (error.code === "ENOENT" || error.code === "ENOTDIR")
}

// 文件大小可能在 stat 之后变化。多读一个字节即可识别超限。
export async function readIndexableBytes(file: FileHandle, size: number): Promise<Buffer | undefined> {
  if (size > MAX_FILE_SIZE_BYTES) return
  const limit = MAX_FILE_SIZE_BYTES + 1
  let buffer = Buffer.allocUnsafe(Math.min(size + 1, limit))
  let offset = 0
  while (offset < limit) {
    const { bytesRead } = await file.read(buffer, offset, buffer.length - offset, offset)
    if (bytesRead === 0) return buffer.subarray(0, offset)
    offset += bytesRead
    if (offset === buffer.length && offset < limit) {
      const grown = Buffer.allocUnsafe(limit)
      buffer.copy(grown)
      buffer = grown
    }
  }
}

export async function readIndexableSource(filePath: string): Promise<IndexableSource | { reason: string }> {
  const file = await open(filePath, constants.O_RDONLY | constants.O_NONBLOCK)
  try {
    const stat = await file.stat()
    if (!stat.isFile()) return { reason: "File is not a regular file" }
    const bytes = await readIndexableBytes(file, stat.size)
    if (!bytes) return { reason: "File is too large" }
    const after = await file.stat()
    if (after.size !== bytes.length || after.mtimeMs !== stat.mtimeMs || after.ctimeMs !== stat.ctimeMs)
      throw new Error(`File changed while reading: ${filePath}`)
    if (isBinary(bytes)) return { reason: "File is binary" }
    const content = bytes.toString("utf-8")
    return { content, hash: createHash("sha256").update(content).digest("hex") }
  } finally {
    await file.close()
  }
}
