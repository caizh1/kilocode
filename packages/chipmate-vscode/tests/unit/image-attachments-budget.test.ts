import { afterAll, expect, test } from "bun:test"
import { createRoot } from "solid-js"
import { useImageAttachments } from "../../webview-ui/src/hooks/useImageAttachments"
import { IMAGE_FILE_LIMIT, imageDataBytes, imageDimensions } from "../../webview-ui/src/hooks/image-attachments-utils"

const original = globalThis.FileReader
const readers: Reader[] = []
class Reader {
  result: ArrayBuffer | string | null = null
  onload?: () => void
  onabort?: () => void
  onerror?: () => void
  reads: string[] = []
  constructor() {
    readers.push(this)
  }
  readAsArrayBuffer() {
    this.reads.push("文件头")
  }
  readAsDataURL() {
    this.reads.push("正文")
  }
  abort() {
    this.reads.push("取消")
    this.onabort?.()
  }
  finish(result: ArrayBuffer | string) {
    this.result = result
    this.onload?.()
  }
}
globalThis.FileReader = Reader as unknown as typeof FileReader
afterAll(() => {
  globalThis.FileReader = original
})

function png(width = 1, height = 1) {
  const bytes = new Uint8Array(24)
  bytes.set([137, 80, 78, 71, 13, 10, 26, 10], 0)
  bytes.set([73, 72, 68, 82], 12)
  const view = new DataView(bytes.buffer)
  view.setUint32(16, width)
  view.setUint32(20, height)
  return bytes.buffer
}
const file = (size: number) => ({ name: "sample.png", type: "image/png", size }) as File
function setup() {
  readers.length = 0
  const errors: string[] = []
  let scope = "会话一"
  return createRoot((dispose) => ({
    value: useImageAttachments(
      () => scope,
      (error) => errors.push(error),
    ),
    switch: () => {
      scope = "会话二"
    },
    errors,
    dispose,
  }))
}

test("先拒绝超限文件，原附件和草稿不被删除", () => {
  const state = setup()
  state.value.replace([
    { id: "原附件", filename: "small.png", mime: "image/png", dataUrl: "data:image/png;base64,YQ==" },
  ])
  state.value.add(file(IMAGE_FILE_LIMIT + 1))
  expect(readers).toHaveLength(0)
  expect(state.errors).toHaveLength(1)
  expect(state.value.images()[0].id).toBe("原附件")
  state.dispose()
})

test("在途读取提前占用数量与字节额度，不允许并发穿透", () => {
  const state = setup()
  for (let i = 0; i < 5; i++) state.value.add(file(10))
  expect(state.value.reading()).toBe(true)
  expect(readers).toHaveLength(4)
  expect(state.errors).toHaveLength(1)
  state.value.clear()
  expect(state.value.reading()).toBe(false)
  expect(readers.every((reader) => reader.reads.includes("取消"))).toBe(true)
  readers.length = 0
  state.value.add(file(IMAGE_FILE_LIMIT))
  state.value.add(file(IMAGE_FILE_LIMIT))
  state.value.add(file(1))
  expect(readers).toHaveLength(2)
  state.dispose()
})

test("尺寸在创建图片和 Base64 前校验；像素超限不解码", () => {
  const state = setup()
  state.value.add(file(100))
  readers[0].finish(png(20_000, 20_000))
  expect(readers[0].reads).toEqual(["文件头"])
  expect(state.value.images()).toHaveLength(0)
  expect(state.errors).toHaveLength(1)
  state.value.add(file(100))
  readers[1].finish(png())
  expect(readers[1].reads).toEqual(["文件头", "正文"])
  readers[1].finish("data:image/png;base64,YQ==")
  expect(state.value.reading()).toBe(false)
  expect(state.value.images()).toHaveLength(1)
  state.dispose()
})

test("切换会话、替换、清空和销毁拒绝迟到读取", () => {
  const state = setup()
  state.value.add(file(100))
  state.switch()
  readers[0].finish(png())
  expect(readers[0].reads).toEqual(["文件头"])
  state.value.add(file(100))
  readers[1].finish(png())
  state.value.replace([])
  readers[1].finish("data:image/png;base64,YQ==")
  expect(state.value.images()).toHaveLength(0)
  expect(readers[1].reads.at(-1)).toBe("取消")
  state.value.add(file(100))
  state.dispose()
  expect(readers[2].reads.at(-1)).toBe("取消")
})

test("已有其他会话图片草稿达到总额度时不读取更多文件", () => {
  readers.length = 0
  createRoot((dispose) => {
    const errors: string[] = []
    const value = useImageAttachments(
      undefined,
      (error) => errors.push(error),
      () => [
        {
          id: "其他草稿",
          filename: "old.png",
          mime: "image/png",
          dataUrl: "x".repeat(16 * 1024 * 1024),
        },
      ],
    )
    value.add(file(1))
    expect(readers).toHaveLength(0)
    expect(errors).toHaveLength(1)
    dispose()
  })
})

test("格式头支持 PNG、GIF、JPEG 和三种 WebP，不信任伪 MIME 或截断数据", () => {
  expect(imageDimensions(png(1920, 1080), "image/png")).toEqual({ width: 1920, height: 1080 })
  expect(imageDimensions(png(), "image/jpeg")).toBeUndefined()
  expect(imageDimensions(new ArrayBuffer(1), "image/png")).toBeUndefined()
  expect(imageDimensions(Uint8Array.from([71, 73, 70, 56, 57, 97, 20, 0, 10, 0]).buffer, "image/gif")).toEqual({
    width: 20,
    height: 10,
  })
  expect(
    imageDimensions(
      Uint8Array.from([255, 216, 255, 224, 0, 4, 0, 0, 255, 194, 0, 8, 8, 0, 10, 0, 20, 0]).buffer,
      "image/jpeg",
    ),
  ).toEqual({ width: 20, height: 10 })
  expect(imageDimensions(Uint8Array.from([255, 216, 255, 224, 0, 255]).buffer, "image/jpeg")).toBeUndefined()
  for (const kind of ["VP8X", "VP8 ", "VP8L"]) {
    const bytes = new Uint8Array(30)
    for (const [offset, value] of [
      [0, "RIFF"],
      [8, "WEBP"],
      [12, kind],
    ] as const)
      bytes.set(new TextEncoder().encode(value), offset)
    if (kind === "VP8X") {
      bytes[24] = 19
      bytes[27] = 9
    }
    if (kind === "VP8 ") {
      bytes.set([157, 1, 42], 23)
      bytes[26] = 20
      bytes[28] = 10
    }
    if (kind === "VP8L") {
      bytes[20] = 47
      new DataView(bytes.buffer).setUint32(21, 19 | (9 << 14), true)
    }
    expect(imageDimensions(bytes.buffer, "image/webp")).toEqual({ width: 20, height: 10 })
  }
  expect(imageDataBytes("data:image/png;base64,YQ==")).toBe(1)
  expect(imageDataBytes("data:image/png;base64,YWI=")).toBe(2)
})
