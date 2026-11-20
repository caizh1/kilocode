export const ACCEPTED_IMAGE_TYPES = ["image/png", "image/jpeg", "image/gif", "image/webp"]

export const IMAGE_FILE_LIMIT = 4 * 1024 * 1024
export const IMAGE_TOTAL_LIMIT = 8 * 1024 * 1024
export const IMAGE_COUNT_LIMIT = 4
export const IMAGE_PIXEL_LIMIT = 16_000_000
export const IMAGE_DRAFT_LIMIT = 32 * 1024 * 1024

export function imageDataBytes(data: string): number {
  const offset = data.indexOf(",") + 1
  return Math.floor(((data.length - offset) * 3) / 4) - (data.endsWith("==") ? 2 : data.endsWith("=") ? 1 : 0)
}

/** 只读取格式头，不创建图片或触发像素解码；调用方先限制文件字节数。 */
export function imageDimensions(buffer: ArrayBuffer, mime: string): { width: number; height: number } | undefined {
  const bytes = new Uint8Array(buffer)
  const view = new DataView(buffer)
  const match = (offset: number, text: string) =>
    [...text].every((char, index) => bytes[offset + index] === char.charCodeAt(0))
  if (mime === "image/png" && bytes.length >= 24 && match(0, "\x89PNG\r\n\x1a\n") && match(12, "IHDR")) {
    return { width: view.getUint32(16), height: view.getUint32(20) }
  }
  if (mime === "image/gif" && bytes.length >= 10 && (match(0, "GIF87a") || match(0, "GIF89a"))) {
    return { width: view.getUint16(6, true), height: view.getUint16(8, true) }
  }
  if (mime === "image/webp") return webpDimensions(buffer)
  if (mime === "image/jpeg") return jpegDimensions(buffer)
}

function webpDimensions(buffer: ArrayBuffer) {
  const bytes = new Uint8Array(buffer)
  const view = new DataView(buffer)
  const match = (offset: number, text: string) =>
    [...text].every((char, index) => bytes[offset + index] === char.charCodeAt(0))
  if (bytes.length >= 25 && match(0, "RIFF") && match(8, "WEBP")) {
    if (bytes.length >= 30 && match(12, "VP8X")) {
      const uint24 = (offset: number) => bytes[offset] + bytes[offset + 1] * 256 + bytes[offset + 2] * 65536
      return { width: uint24(24) + 1, height: uint24(27) + 1 }
    }
    if (bytes.length >= 30 && match(12, "VP8 ") && match(23, "\x9d\x01\x2a")) {
      return { width: view.getUint16(26, true) & 0x3fff, height: view.getUint16(28, true) & 0x3fff }
    }
    if (match(12, "VP8L") && bytes[20] === 0x2f) {
      const bits = view.getUint32(21, true)
      return { width: (bits & 0x3fff) + 1, height: ((bits >>> 14) & 0x3fff) + 1 }
    }
  }
}

function jpegDimensions(buffer: ArrayBuffer) {
  const bytes = new Uint8Array(buffer)
  const view = new DataView(buffer)
  if (bytes[0] !== 0xff || bytes[1] !== 0xd8) return
  let offset = 2
  while (offset + 3 < bytes.length) {
    if (bytes[offset++] !== 0xff) return
    while (bytes[offset] === 0xff) offset++
    const marker = bytes[offset++]
    if (marker === 0xda || marker === 0xd9 || offset + 2 > bytes.length) return
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue
    const size = view.getUint16(offset)
    if (size < 2 || offset + size > bytes.length) return
    if ([0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf].includes(marker)) {
      if (size < 8) return
      return { width: view.getUint16(offset + 5), height: view.getUint16(offset + 3) }
    }
    offset += size
  }
}

/** Returns true if the given MIME type is an accepted image type. */
export function isAcceptedImageType(mimeType: string): boolean {
  return ACCEPTED_IMAGE_TYPES.includes(mimeType)
}

/**
 * Check if a drag-leave event is leaving the component (not just entering a child).
 * Returns true if dragging has actually left the component boundary.
 */
export function isDragLeavingComponent(relatedTarget: EventTarget | null, currentTarget: HTMLElement): boolean {
  if (!relatedTarget) return true
  return !currentTarget.contains(relatedTarget as Node)
}
