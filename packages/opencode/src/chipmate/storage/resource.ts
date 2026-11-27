import path from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import type { Part } from "@opencode-ai/core/v1/session"
import { relocatedPath } from "@opencode-ai/core/chipmate/storage-migration/location"

export function resolveStoredPath(value: string) {
  const source = process.env.CHIPMATE_STORAGE_SOURCE
  const target = process.env.CHIPMATE_STORAGE_ROOT
  if (!source || !target || !path.isAbsolute(value)) return value
  const current = relocatedPath(value, source, target)
  if (current !== value || path.basename(source) !== "v2" || path.basename(target) !== "v2") return current
  return relocatedPath(value, path.dirname(source), path.dirname(target))
}

export function resolveStoredUrl(value: string) {
  if (!value.startsWith("file:")) return value
  const input = new URL(value)
  const original = fileURLToPath(input)
  const current = resolveStoredPath(original)
  if (current === original) return value
  const result = pathToFileURL(current)
  result.search = input.search
  result.hash = input.hash
  return result.href
}

/** 只转换明确的文件引用。历史文本、工具输入与数据库原始行保持原样。 */
export function resolveStoredPart(part: Part): Part {
  if (part.type === "file") return { ...part, url: resolveStoredUrl(part.url) }
  if (part.type !== "tool" || part.state.status !== "completed" || !part.state.attachments) return part
  return {
    ...part,
    state: {
      ...part.state,
      attachments: part.state.attachments.map((file) => ({ ...file, url: resolveStoredUrl(file.url) })),
    },
  }
}
