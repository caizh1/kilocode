import { gunzipSync, gzipSync } from "node:zlib"
import { pathError, paxPath, tarPath } from "./paths.ts"

export const RAW_ARCHIVE_LIMITS = { entries: 10_000, bytes: 128 * 1024 * 1024 } as const

export interface TarFile { path: string; data: Buffer; mode: number }
export interface TarIssue { code: string; message: string; file?: string }

export function readTar(input: Buffer, fileBytes: number) {
  const compressed = input[0] === 0x1f && input[1] === 0x8b
  if (!compressed) {
    const header = input.subarray(0, 512)
    const checksum = header.reduce((sum, byte, index) => sum + (index >= 148 && index < 156 ? 32 : byte), 0)
    if (header.length !== 512 || (!header.every((byte) => byte === 0) && number(header.subarray(148, 156)) !== checksum))
      throw new Error("无法识别 TAR 归档头。")
  }
  const raw = compressed
    ? gunzipSync(input, { maxOutputLength: RAW_ARCHIVE_LIMITS.bytes })
    : input
  if (raw.length > RAW_ARCHIVE_LIMITS.bytes) throw new Error("归档展开大小超过限制。")
  const entries: TarFile[] = []
  const issues: TarIssue[] = []
  let offset = 0
  let count = 0
  let pending: Record<string, string> = {}
  let global: Record<string, string> = {}
  let ended = false
  while (offset + 512 <= raw.length) {
    const header = raw.subarray(offset, offset + 512)
    if (header.every((byte) => byte === 0)) {
      ended = true
      if (raw.subarray(offset).some((byte) => byte !== 0))
        issues.push({ code: "security-archive-header", message: "归档结束标记后包含额外内容。" })
      break
    }
    if (++count > RAW_ARCHIVE_LIMITS.entries) throw new Error("归档原始条目超过 10000 个，请移除本地依赖和无关文件。")
    const expected = number(header.subarray(148, 156))
    const checksum = header.reduce((sum, byte, index) => sum + (index >= 148 && index < 156 ? 32 : byte), 0)
    if (expected !== checksum) {
      issues.push({ code: "security-archive-header", message: "TAR 头校验失败。" })
      break
    }
    const size = number(header.subarray(124, 136))
    const start = offset + 512
    const next = start + Math.ceil(size / 512) * 512
    if (!Number.isSafeInteger(size) || size < 0 || next > raw.length) {
      issues.push({ code: "security-archive-truncated", message: "归档条目不完整或大小无效。" })
      break
    }
    const data = raw.subarray(start, start + size)
    const type = String.fromCharCode(header[156] ?? 0)
    offset = next
    if (type === "x" || type === "g") {
      const fields = readPax(data)
      if (type === "g") global = { ...global, ...fields }
      else pending = { ...pending, ...fields }
      continue
    }
    if (type === "L") {
      pending.path = text(data).replace(/\n$/, "")
      continue
    }
    const fields = { ...global, ...pending }
    const prefix = fields.path === undefined ? text(header.subarray(345, 500)) : ""
    const name = fields.path === undefined ? text(header.subarray(0, 100)) : ""
    const path = (fields.path ?? (prefix ? `${prefix}/${name}` : name)).replace(/^(?:\.\/)+/, "").replace(/\/+$/, "")
    pending = {}
    if (type === "5" && !path) continue
    const error = pathError(path, 1089)
    if (error) issues.push({ code: "security-path", message: error, file: path })
    else if (type === "1" || type === "2" || type === "K" || fields.linkpath)
      issues.push({ code: "security-link", message: "不允许软链接或硬链接。", file: path })
    else if (fields.size !== undefined && (!/^\d+$/.test(fields.size) || Number(fields.size) !== size))
      issues.push({ code: "security-archive-header", message: "PAX 与 TAR 文件大小不一致。", file: path })
    else if (type === "0" || type === "\0") {
      if (size > fileBytes) issues.push({ code: "security-file-size", message: "单文件超过 10 MiB。", file: path })
      else entries.push({ path, data: Buffer.from(data), mode: number(header.subarray(100, 108)) & 0o777 })
    } else if (type !== "5") issues.push({ code: "security-entry-type", message: "不支持的归档条目类型。", file: path })
  }
  if (!ended || Object.keys(pending).length)
    issues.push({ code: "security-archive-truncated", message: "归档结束标记或扩展记录不完整。" })
  return { entries, issues }
}

export function writeTar(id: string, files: TarFile[]) {
  const chunks: Buffer[] = []
  for (const file of files.toSorted((a, b) => a.path.localeCompare(b.path))) {
    const path = `${id}/${file.path}`
    const target = tarPath(path)
    if (target.extended) {
      const data = Buffer.from(paxPath(path))
      chunks.push(header("PaxHeaders/resource", "", data.length, 0o644, "x"), data, padding(data.length))
    }
    chunks.push(header(target.name, target.prefix, file.data.length, file.mode, "0"), file.data, padding(file.data.length))
  }
  chunks.push(Buffer.alloc(1024))
  return gzipSync(Buffer.concat(chunks), { level: 9 })
}

function header(name: string, prefix: string, size: number, mode: number, type: string) {
  const data = Buffer.alloc(512)
  write(data, 0, 100, name)
  write(data, 100, 8, oct(mode & 0o777, 7))
  write(data, 108, 8, oct(0, 7))
  write(data, 116, 8, oct(0, 7))
  write(data, 124, 12, oct(size, 11))
  write(data, 136, 12, oct(0, 11))
  data.fill(32, 148, 156)
  data[156] = type.charCodeAt(0)
  write(data, 257, 6, "ustar")
  write(data, 263, 2, "00")
  write(data, 345, 155, prefix)
  write(data, 148, 8, `${oct(data.reduce((sum, byte) => sum + byte, 0), 6)}\0 `)
  return data
}

function readPax(data: Buffer) {
  const fields: Record<string, string> = {}
  for (let offset = 0; offset < data.length;) {
    const space = data.indexOf(32, offset)
    const length = Number(data.subarray(offset, space).toString("ascii"))
    const end = offset + length
    if (space <= offset || !Number.isSafeInteger(length) || length <= space - offset + 2 || end > data.length || data[end - 1] !== 10)
      throw new Error("PAX 扩展记录长度无效，请重新生成归档。")
    const record = text(data.subarray(space + 1, end - 1))
    const equal = record.indexOf("=")
    if (equal < 1) throw new Error("PAX 扩展记录缺少字段名。")
    fields[record.slice(0, equal)] = record.slice(equal + 1)
    offset = end
  }
  return fields
}

function text(data: Buffer) { return new TextDecoder("utf-8", { fatal: true }).decode(data.subarray(0, data.indexOf(0) < 0 ? data.length : data.indexOf(0))) }
function number(data: Buffer) {
  const value = text(data).trim()
  return /^[0-7]*$/.test(value) ? Number.parseInt(value || "0", 8) : Number.NaN
}
function oct(value: number, width: number) { return value.toString(8).padStart(width, "0") }
function padding(size: number) { return Buffer.alloc((512 - size % 512) % 512) }
function write(data: Buffer, offset: number, length: number, value: string) {
  if (Buffer.byteLength(value) > length) throw new Error("归档字段超过可表示长度，已停止打包。")
  data.write(value, offset, length, "utf8")
}
