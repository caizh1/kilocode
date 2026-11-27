import { expect, test } from "bun:test"
import { resolveStoredPart, resolveStoredPath, resolveStoredUrl } from "../../../src/chipmate/storage/resource"
import type { Part } from "@opencode-ai/core/v1/session"

test("历史文件引用映射到新位置，正文、外部引用和 URL 定位参数保持完整", () => {
  const source = process.env.CHIPMATE_STORAGE_SOURCE
  const target = process.env.CHIPMATE_STORAGE_ROOT
  process.env.CHIPMATE_STORAGE_SOURCE = "/old/chipmate/v2"
  process.env.CHIPMATE_STORAGE_ROOT = "/new/chipmate/data/v2"
  try {
    expect(resolveStoredPath("/old/chipmate/v2/images/a.png")).toBe("/new/chipmate/data/v2/images/a.png")
    expect(resolveStoredPath("/old/chipmate/legacy/a.png")).toBe("/new/chipmate/data/legacy/a.png")
    expect(resolveStoredPath("/project/a.png")).toBe("/project/a.png")
    expect(resolveStoredUrl("file:///old/chipmate/v2/a.png?line=4#L4")).toBe("file:///new/chipmate/data/v2/a.png?line=4#L4")
    const original = { type: "file", url: "file:///old/chipmate/v2/a.png", filename: "a.png" } as Part
    expect(resolveStoredPart(original)).toMatchObject({ url: "file:///new/chipmate/data/v2/a.png" })
    expect(original).toMatchObject({ url: "file:///old/chipmate/v2/a.png" })
    const text = { type: "text", text: "file:///old/chipmate/v2/a.png" } as Part
    expect(resolveStoredPart(text)).toBe(text)
    expect(resolveStoredUrl("data:image/png;base64,YQ==")).toBe("data:image/png;base64,YQ==")
  } finally {
    if (source === undefined) delete process.env.CHIPMATE_STORAGE_SOURCE
    else process.env.CHIPMATE_STORAGE_SOURCE = source
    if (target === undefined) delete process.env.CHIPMATE_STORAGE_ROOT
    else process.env.CHIPMATE_STORAGE_ROOT = target
  }
})
