import { inflateRawSync } from "node:zlib"
import { pathError } from "./paths.ts"

export interface ZipEntry {
  path: string
  data: Buffer
  mode: number
}

export interface ZipLimits {
  files: number
  fileBytes: number
  totalBytes: number
  pathBytes: number
}

const EOCD = 0x06054b50
const CENTRAL = 0x02014b50
const LOCAL = 0x04034b50

export function parseZip(input: Buffer, limits: ZipLimits): ZipEntry[] {
  const end = eocd(input)
  if (end < 0) throw new Error("ZIP end record is missing or truncated")
  if (input.readUInt16LE(end + 4) !== 0 || input.readUInt16LE(end + 6) !== 0)
    throw new Error("Multi-disk ZIP archives are not supported")

  const count = input.readUInt16LE(end + 10)
  const size = input.readUInt32LE(end + 12)
  const start = input.readUInt32LE(end + 16)
  if (count === 0xffff || size === 0xffffffff || start === 0xffffffff)
    throw new Error("ZIP64 archives are not supported")
  if (count > 10_000 || start + size !== end) throw new Error("ZIP archive exceeds structural limits")
  if (input.readUInt16LE(end + 8) !== count) throw new Error("ZIP 分卷条目数量不一致")

  const files: ZipEntry[] = []
  const seen = new Set<string>()
  let offset = start
  let total = 0
  for (let index = 0; index < count; index++) {
    if (offset + 46 > input.length || input.readUInt32LE(offset) !== CENTRAL)
      throw new Error("ZIP central directory is malformed")
    const flags = input.readUInt16LE(offset + 8)
    const method = input.readUInt16LE(offset + 10)
    const checksum = input.readUInt32LE(offset + 16)
    const compressed = input.readUInt32LE(offset + 20)
    const expanded = input.readUInt32LE(offset + 24)
    const nameBytes = input.readUInt16LE(offset + 28)
    const extraBytes = input.readUInt16LE(offset + 30)
    const commentBytes = input.readUInt16LE(offset + 32)
    const disk = input.readUInt16LE(offset + 34)
    const attrs = input.readUInt32LE(offset + 38)
    const local = input.readUInt32LE(offset + 42)
    const next = offset + 46 + nameBytes + extraBytes + commentBytes
    if (next > input.length || disk !== 0) throw new Error("ZIP central directory entry is malformed")
    if ((flags & 0x41) !== 0) throw new Error("Encrypted ZIP entries are not allowed")
    if (method !== 0 && method !== 8) throw new Error("ZIP compression method is not supported")
    const rawName = input.subarray(offset + 46, offset + 46 + nameBytes)
    const extra = input.subarray(offset + 46 + nameBytes, offset + 46 + nameBytes + extraBytes)
    const name = filename(rawName, extra, flags)
    offset = next
    const path = name.replace(/^(?:\.\/)+/, "").replace(/\/+$/, "")
    const kind = (attrs >>> 16) & 0o170000
    if (kind !== 0 && kind !== 0o100000 && kind !== 0o040000) throw new Error(`ZIP 包含软链接或不支持的文件类型：${name}`)
    if (pathError(path, limits.pathBytes)) throw new Error(`Unsafe ZIP entry path: ${name}`)
    if (name.endsWith("/") || kind === 0o040000) continue
    const key = path.normalize("NFC").toLocaleLowerCase()
    if (seen.has(key)) throw new Error(`Duplicate or case-colliding ZIP path: ${name}`)
    seen.add(key)
    if (expanded > limits.fileBytes) throw new Error(`ZIP entry exceeds file size limit: ${name}`)
    total += expanded
    if (total > limits.totalBytes) throw new Error("ZIP archive exceeds extracted size limit")
    if (compressed === 0 && expanded > 0) throw new Error(`ZIP entry has an invalid compression ratio: ${name}`)
    if (files.length >= limits.files) throw new Error("ZIP 文件数量超过限制")
    if (local + 30 > input.length || input.readUInt32LE(local) !== LOCAL)
      throw new Error(`ZIP local header is malformed: ${name}`)
    const localName = input.readUInt16LE(local + 26)
    const localExtra = input.readUInt16LE(local + 28)
    if (input.readUInt16LE(local + 6) !== flags || input.readUInt16LE(local + 8) !== method ||
      !input.subarray(local + 30, local + 30 + localName).equals(rawName))
      throw new Error(`ZIP 本地头与目录记录不一致：${name}`)
    const begin = local + 30 + localName + localExtra
    const finish = begin + compressed
    if (finish > start) throw new Error(`ZIP entry is truncated: ${name}`)
    const packed = input.subarray(begin, finish)
    const data = method === 0 ? Buffer.from(packed) : inflateRawSync(packed, { maxOutputLength: expanded + 1 })
    if (data.length !== expanded || crc32(data) !== checksum) throw new Error(`ZIP entry checksum mismatch: ${name}`)
    const mode = ((attrs >>> 16) & 0o777) || (name.startsWith("scripts/") ? 0o755 : 0o644)
    files.push({ path, data, mode })
  }
  if (offset !== start + size) throw new Error("ZIP central directory size does not match its entries")
  return files
}

function eocd(input: Buffer) {
  if (input.length < 22) return -1
  const first = Math.max(0, input.length - 65_557)
  for (let offset = input.length - 22; offset >= first; offset--) {
    if (input.readUInt32LE(offset) !== EOCD) continue
    const comment = input.readUInt16LE(offset + 20)
    if (offset + 22 + comment === input.length) return offset
  }
  return -1
}

function filename(raw: Buffer, extra: Buffer, flags: number) {
  const decoder = new TextDecoder("utf-8", { fatal: true })
  if (flags & 0x800) return decoder.decode(raw)
  for (let offset = 0; offset + 4 <= extra.length;) {
    const type = extra.readUInt16LE(offset)
    const size = extra.readUInt16LE(offset + 2)
    const next = offset + 4 + size
    if (next > extra.length) throw new Error("ZIP 扩展记录长度无效")
    if (type === 0x7075 && size >= 5 && extra[offset + 4] === 1 && extra.readUInt32LE(offset + 5) === crc32(raw))
      return decoder.decode(extra.subarray(offset + 9, next))
    offset = next
  }
  const high = [..."ÇüéâäàåçêëèïîìÄÅÉæÆôöòûùÿÖÜ¢£¥₧ƒáíóúñÑªº¿⌐¬½¼¡«»░▒▓│┤╡╢╖╕╣║╗╝╜╛┐└┴┬├─┼╞╟╚╔╩╦╠═╬╧╨╤╥╙╘╒╓╫╪┘┌█▄▌▐▀αßΓπΣσµτΦΘΩδ∞φε∩≡±≥≤⌠⌡÷≈°∙·√ⁿ²■ "]
  return [...raw].map((byte) => byte < 128 ? String.fromCharCode(byte) : high[byte - 128]).join("")
}

function crc32(data: Buffer) {
  let value = 0xffffffff
  for (const byte of data) {
    value ^= byte
    for (let bit = 0; bit < 8; bit++) value = (value >>> 1) ^ (value & 1 ? 0xedb88320 : 0)
  }
  return (value ^ 0xffffffff) >>> 0
}
