import { createHash } from "node:crypto"
import { open, type FileHandle } from "node:fs/promises"
import path from "node:path"
import { record, text, type RecordData } from "./colleague-content"
import type { ColleagueSnapshot } from "./colleague-share"

export const chunkBytes = 512 * 1024
const pageBytes = 96 * 1024
const headerLimit = 8192
const legacyBudget = 6 * 1024 * 1024
const kinds = ["sessions", "messages", "parts", "todos"] as const
export type RowKind = (typeof kinds)[number]
export type ShareManifest = { title: string; bytes: number; chunks: number; digest: string }
export type Cursor = { offset: number; skip: number }
type Header = { kind: RowKind; session: string; id?: string; message?: string; title?: string; bytes: number }
type Frame = Header & { offset: number; body: number; next: number }

export function releaseLargeRecord(bytes: number) {
  // 大 JSON 的字符串和 SQLite 字节缓冲不一定会立即触发 JS 回收。
  if (bytes >= 8 * 1024 * 1024 && typeof Bun !== "undefined") Bun.gc(true)
}

export function manifest(title: string, bytes: number, digest: string): ShareManifest {
  return { title: title.trim().slice(0, 480) || "AI 会话", bytes, chunks: Math.ceil(bytes / chunkBytes), digest }
}

export async function readBytes(file: FileHandle, offset: number, size: number) {
  const buffer = Buffer.allocUnsafe(size)
  let total = 0
  while (total < size) {
    const { bytesRead } = await file.read(buffer, total, size - total, offset + total)
    if (!bytesRead) throw new Error("分享数据不完整")
    total += bytesRead
  }
  return buffer
}

export async function writeBytes(file: FileHandle, bytes: Uint8Array, position: number) {
  let offset = 0
  while (offset < bytes.length) {
    const { bytesWritten } = await file.write(bytes, offset, bytes.length - offset, position + offset)
    if (!bytesWritten) throw new Error("无法写入分享数据")
    offset += bytesWritten
  }
}

function containsLargeString(value: unknown): boolean {
  if (typeof value === "string") return value.length >= 1024 * 1024
  return !!value && typeof value === "object" && Object.values(value).some(containsLargeString)
}

function* jsonPieces(value: unknown): Generator<string> {
  if (typeof value === "string" && value.length > 128 * 1024) {
    yield '"'
    let offset = 0
    while (offset < value.length) {
      let end = Math.min(offset + 128 * 1024, value.length)
      if (end < value.length && value.charCodeAt(end) >= 0xdc00 && value.charCodeAt(end) <= 0xdfff) end--
      yield JSON.stringify(value.slice(offset, end)).slice(1, -1)
      offset = end
    }
    yield '"'
  } else if (Array.isArray(value)) {
    yield "["
    for (const [index, item] of value.entries()) {
      if (index) yield ","
      yield* jsonPieces(item)
    }
    yield "]"
  } else if (value && typeof value === "object") {
    yield "{"
    let first = true
    for (const [key, item] of Object.entries(value)) {
      if (item === undefined) continue
      if (!first) yield ","
      first = false
      yield JSON.stringify(key) + ":"
      yield* jsonPieces(item)
    }
    yield "}"
  } else yield JSON.stringify(value) ?? "null"
}

export function* encodeRow(kind: RowKind, row: RecordData) {
  const large = containsLargeString(row)
  const body = large ? undefined : Buffer.from(JSON.stringify(row))
  let bytes = body?.length ?? 0
  if (large) for (const piece of jsonPieces(row)) bytes += Buffer.byteLength(piece)
  const header = Buffer.from(
    JSON.stringify({
      kind,
      session: kind === "sessions" ? row.id : row.session,
      id: row.id,
      message: row.message,
      bytes,
      ...(kind === "sessions" && typeof row.title === "string" ? { title: row.title.slice(0, 250) } : {}),
    }),
  )
  if (header.length > headerLimit) throw new Error("分享记录编号无效")
  const size = Buffer.alloc(4)
  size.writeUInt32LE(header.length)
  yield size
  yield header
  if (body) yield body
  else for (const piece of jsonPieces(row)) yield Buffer.from(piece)
}

export async function readFrame(file: FileHandle, offset: number, size: number): Promise<Frame> {
  const length = (await readBytes(file, offset, 4)).readUInt32LE()
  if (length < 2 || length > headerLimit) throw new Error("分享记录格式无效")
  return decodeFrame(await readBytes(file, offset + 4, length), offset, size)
}

export function decodeFrame(header: Buffer, offset: number, size: number): Frame {
  const length = header.length
  if (length < 2 || length > headerLimit) throw new Error("分享记录格式无效")
  const value = record(JSON.parse(header.toString("utf8")))
  const kind = value.kind as RowKind
  const bytes = value.bytes as number
  const body = offset + 4 + length
  const next = body + bytes
  if (!kinds.includes(kind) || !Number.isSafeInteger(bytes) || bytes < 2 || next > size)
    throw new Error("分享记录长度无效")
  return {
    kind,
    bytes,
    body,
    next,
    offset,
    session: text(value.session),
    id: value.id === undefined ? undefined : text(value.id),
    message: value.message === undefined ? undefined : text(value.message),
    title: typeof value.title === "string" ? value.title : undefined,
  }
}

export async function readRow(file: FileHandle, frame: Frame) {
  return decodeRow(await readBytes(file, frame.body, frame.bytes), frame)
}

export function decodeRow(bytes: Buffer, frame: Frame) {
  const row = record(JSON.parse(bytes.toString("utf8")))
  if (
    (frame.kind === "sessions" ? row.id : row.session) !== frame.session ||
    row.id !== frame.id ||
    row.message !== frame.message
  )
    throw new Error("分享记录关联无效")
  if (frame.kind === "messages" || frame.kind === "parts") record(row.data)
  return row
}

export async function eachFrame(file: FileHandle, size: number, apply: (frame: Frame) => Promise<void>) {
  let offset = 0
  while (offset < size) {
    const frame = await readFrame(file, offset, size)
    await apply(frame)
    offset = frame.next
  }
}

// 在 UTF-8 字符边界分页，末尾不足一个字符的字节留到下一页。
async function textSlice(file: FileHandle, frame: Frame, skip: number, limit: number) {
  const length = Math.min(frame.bytes - skip, limit)
  const bytes = await readBytes(file, frame.body + skip, Math.min(length + 1, frame.bytes - skip))
  let end = length
  while (end < bytes.length && (bytes[end]! & 0xc0) === 0x80) end--
  if (end <= 0) throw new Error("分享文本位置无效")
  return { text: bytes.subarray(0, end).toString("utf8"), next: skip + end }
}

export async function archivePage(filename: string, size: number, cursor: Cursor) {
  const entries: Array<
    { kind: RowKind; row: RecordData } | { kind: "fragment"; section: RowKind; session: string; text: string }
  > = []
  const file = await open(filename, "r")
  let budget = pageBytes
  let { offset, skip } = cursor
  try {
    while (offset < size && budget > 0 && entries.length < 64) {
      const frame = await readFrame(file, offset, size)
      if (skip < 0 || skip >= frame.bytes) throw new Error("分享文本位置无效")
      if (frame.bytes <= budget && !skip) {
        entries.push({ kind: frame.kind, row: await readRow(file, frame) })
        budget -= frame.bytes
      } else {
        if (entries.length) break
        const slice = await textSlice(file, frame, skip, budget)
        entries.push({ kind: "fragment", section: frame.kind, session: frame.session, text: slice.text })
        if (slice.next < frame.bytes) return { entries, next: { offset, skip: slice.next } }
        budget = 0
      }
      offset = frame.next
      skip = 0
    }
    return { entries, next: offset < size ? { offset, skip } : null }
  } finally {
    await file.close()
  }
}

export async function archiveSections(filename: string, size: number, cursor: Cursor) {
  const file = await open(filename, "r")
  const sections: Array<{ offset: number; id: string; title: string }> = []
  let { offset } = cursor
  try {
    while (offset < size && sections.length < 64) {
      const frame = await readFrame(file, offset, size)
      if (frame.kind === "sessions") sections.push({ offset, id: frame.session, title: frame.title || "AI 会话" })
      offset = frame.next
    }
    return { sections, next: offset < size ? { offset, skip: 0 } : null }
  } finally {
    await file.close()
  }
}

export async function archiveTail(filename: string, size: number): Promise<Cursor> {
  const file = await open(filename, "r")
  try {
    let last = await readFrame(file, 0, size)
    let offset = last.next
    while (offset < size) {
      const frame = await readFrame(file, offset, size)
      if (frame.kind === "parts" || frame.kind === "messages") last = frame
      offset = frame.next
    }
    let skip = Math.max(0, last.bytes - pageBytes)
    if (skip) {
      const prefix = await readBytes(file, last.body + skip, 4)
      let index = 0
      while ((prefix[index]! & 0xc0) === 0x80) index++
      skip += index
    }
    return { offset: last.offset, skip }
  } finally {
    await file.close()
  }
}

export function volumePath(folder: string, index: number) {
  return path.join(folder, `volume-${index}.json`)
}

async function volumeWriter(folder: string, index: number) {
  const file = await open(volumePath(folder, index), "wx", 0o600)
  let offset = 0
  return {
    async append(bytes: Uint8Array | string) {
      const data = typeof bytes === "string" ? Buffer.from(bytes) : bytes
      await writeBytes(file, data, offset)
      offset += data.length
    },
    close: () => file.close(),
  }
}

export async function structuredSnapshot(file: FileHandle, size: number): Promise<ColleagueSnapshot> {
  const first = await readFrame(file, 0, size)
  const snapshot: ColleagueSnapshot = {
    format: 1,
    root: first.session,
    sessions: [],
    messages: [],
    parts: [],
    todos: [],
  }
  await eachFrame(file, size, async (frame) => {
    const rows = snapshot[frame.kind] as RecordData[]
    rows.push(await readRow(file, frame))
  })
  return snapshot
}

// 小会话继续提供结构化的旧格式，大会话提供可逐卷读完的原始文本记录。
export async function makeLegacyVolumes(folder: string, filename: string, info: ShareManifest, progress = (_bytes: number) => {}) {
  const file = await open(filename, "r")
  let count = 0
  let pinned: Awaited<ReturnType<typeof volumeWriter>> | undefined
  try {
    if (info.bytes <= 32 * 1024 * 1024) {
      const { append, close } = await volumeWriter(folder, 0)
      try {
        const root = (await readFrame(file, 0, info.bytes)).session
        await append(`{"format":1,"root":${JSON.stringify(root)}`)
        for (const kind of kinds) {
          await append(`,"${kind}":[`)
          let first = true
          await eachFrame(file, info.bytes, async (frame) => {
            progress(kinds.indexOf(kind) * info.bytes + frame.next)
            if (frame.kind !== kind) return
            if (!first) await append(",")
            first = false
            for (let skip = 0; skip < frame.bytes; skip += chunkBytes)
              await append(await readBytes(file, frame.body + skip, Math.min(chunkBytes, frame.bytes - skip)))
          })
          await append("]")
        }
        await append("}")
        return 1
      } finally {
        await close()
      }
    }

    let lines = 0
    let bytes = 0
    const flush = async () => {
      if (!pinned) return
      await pinned.append('],"todos":[]}')
      await pinned.close()
      pinned = undefined
      count++
      lines = 0
      bytes = 0
    }
    const appendLegacy = async (line: string) => {
      const volume = `volume-${count + 1}`
      if (!pinned) {
        const prefix = JSON.stringify({
          format: 1,
          root: volume,
          sessions: [{ id: volume, parent: null, title: info.title, created: 0 }],
          messages: [
            {
              id: "transcript",
              session: volume,
              created: 0,
              data: { role: "user", agent: "build", time: { created: 0 }, model: { providerID: "", modelID: "" } },
            },
          ],
        })
        pinned = await volumeWriter(folder, count)
        await pinned.append(prefix.slice(0, -1) + ',"parts":[')
      }
      const part = JSON.stringify({
        id: String(lines),
        session: volume,
        message: "transcript",
        created: 0,
        data: { type: "text", text: line },
      })
      await pinned.append((lines ? "," : "") + part)
      lines++
      bytes += Buffer.byteLength(line)
      if (bytes >= legacyBudget) await flush()
    }
    await eachFrame(file, info.bytes, async (frame) => {
      let skip = 0
      while (skip < frame.bytes) {
        const slice = await textSlice(file, frame, skip, pageBytes)
        const line = `${frame.kind} · ${frame.session}${skip ? "（续）" : ""}\n${slice.text}`
        await appendLegacy(line)
        skip = slice.next
        progress(frame.body + skip)
      }
    })
    await flush()
    return count
  } finally {
    await pinned?.close()
    await file.close()
  }
}

export async function volumeManifest(folder: string, index: number) {
  const file = await open(volumePath(folder, index), "r")
  try {
    const { size } = await file.stat()
    const hash = createHash("sha256")
    for (let offset = 0; offset < size; offset += chunkBytes)
      hash.update(await readBytes(file, offset, Math.min(chunkBytes, size - offset)))
    return manifest("", size, hash.digest("hex"))
  } finally {
    await file.close()
  }
}
