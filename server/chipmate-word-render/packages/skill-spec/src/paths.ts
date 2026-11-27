const encoder = new TextEncoder()

export function pathError(path: string, limit = 1024): string | undefined {
  if (!path || encoder.encode(path).byteLength > limit) return "路径为空或超过 UTF-8 字节限制"
  if (path.startsWith("/") || /^[A-Za-z]:/.test(path) || path.includes("\\")) return "不允许绝对路径、盘符或反斜杠"
  for (const part of path.split("/")) {
    if (!part || part === "." || part === "..") return "路径包含空段或目录穿越"
    if (encoder.encode(part).byteLength > 255) return "单个路径组件超过 255 字节"
    if (/[<>:"|?*]/.test(part) || [...part].some((char) => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127) || /[. ]$/.test(part)) return "路径包含不可移植字符或结尾"
    if (/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part)) return "路径包含 Windows 保留名称"
  }
}

export function tarPath(path: string) {
  if (encoder.encode(path).byteLength <= 100) return { name: path, prefix: "", extended: false }
  for (const point of [...path.matchAll(/\//g)].map((match) => match.index).toReversed()) {
    const prefix = path.slice(0, point)
    const name = path.slice(point + 1)
    if (encoder.encode(prefix).byteLength <= 155 && encoder.encode(name).byteLength <= 100)
      return { name, prefix, extended: false }
  }
  return { name: "resource", prefix: "", extended: true }
}

export function paxPath(path: string) {
  const value = `path=${path}\n`
  let length = encoder.encode(value).byteLength + 2
  while (true) {
    const record = `${length} ${value}`
    const bytes = encoder.encode(record)
    if (bytes.byteLength === length) return bytes
    length = bytes.byteLength
  }
}
