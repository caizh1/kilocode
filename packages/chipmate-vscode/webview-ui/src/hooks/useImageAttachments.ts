import { createSignal, onCleanup } from "solid-js"
import {
  ACCEPTED_IMAGE_TYPES,
  IMAGE_COUNT_LIMIT,
  IMAGE_DRAFT_LIMIT,
  IMAGE_FILE_LIMIT,
  IMAGE_PIXEL_LIMIT,
  IMAGE_TOTAL_LIMIT,
  imageDataBytes,
  imageDimensions,
  isAcceptedImageType,
  isDragLeavingComponent,
} from "./image-attachments-utils"
import { extractDropPaths, CHIPMATE_FILE_PATH_MIME } from "../utils/path-mentions"

export interface ImageAttachment {
  id: string
  filename: string
  mime: string
  dataUrl: string
}

/** Callback for handling text/URI file path drops. */
export type FilePathDropHandler = (paths: string[]) => void

export function useImageAttachments(
  scope?: () => string,
  reject: (message: string) => void = (message) => console.warn("[ChipMate New]", message),
  retained: () => Iterable<ImageAttachment> = () => [],
) {
  const [images, setImages] = createSignal<ImageAttachment[]>([])
  const [dragging, setDragging] = createSignal(false)
  const [reading, setReading] = createSignal(false)
  let onFilePaths: FilePathDropHandler | undefined
  const readers = new Map<FileReader, number>()
  let generation = 0
  const cancel = () => {
    generation++
    for (const reader of readers.keys()) reader.abort()
    readers.clear()
    setReading(false)
  }
  onCleanup(cancel)
  const finish = (reader: FileReader) => {
    readers.delete(reader)
    setReading(readers.size > 0)
  }

  /** Register a handler for file path drops (text/URI-list). */
  const setFilePathDropHandler = (handler: FilePathDropHandler) => {
    onFilePaths = handler
  }

  const add = (file: File, valid: () => boolean = () => true) => {
    if (!isAcceptedImageType(file.type)) return
    if (file.size > IMAGE_FILE_LIMIT) return reject("单张图片不能超过 4 MiB，请缩小图片后重试。原草稿已保留。")
    const pending = [...readers.values()].reduce((sum, size) => sum + size, 0)
    const total = images().reduce((sum, image) => sum + imageDataBytes(image.dataUrl), pending)
    if (images().length + readers.size >= IMAGE_COUNT_LIMIT || total + file.size > IMAGE_TOTAL_LIMIT) {
      return reject("每次最多添加 4 张图片，总大小不能超过 8 MiB。请先移除或发送已有附件。")
    }
    const drafts = new Map([...retained(), ...images()].map((image) => [image.id, image]))
    const memory = [...drafts.values()].reduce((sum, image) => sum + image.dataUrl.length * 2, 0)
    if (memory + Math.ceil((pending + file.size) / 3) * 8 > IMAGE_DRAFT_LIMIT) {
      return reject("图片草稿已达到 32 MiB 内存限额，请先发送或清理已有图片草稿。已有内容不会被删除。")
    }
    const origin = scope?.()
    const version = generation
    const reader = new FileReader()
    readers.set(reader, file.size)
    setReading(true)
    reader.onabort = () => finish(reader)
    reader.onerror = () => {
      finish(reader)
      if (origin === scope?.() && version === generation && valid()) reject("图片读取失败，请重新选择文件。")
    }
    reader.onload = () => {
      if (origin !== scope?.() || version !== generation || !valid()) {
        finish(reader)
        return
      }
      if (reader.result instanceof ArrayBuffer) {
        const size = imageDimensions(reader.result, file.type)
        if (!size || size.width < 1 || size.height < 1 || size.width * size.height > IMAGE_PIXEL_LIMIT) {
          finish(reader)
          reject("无法读取图片尺寸或图片超过 1600 万像素，请缩小或转换图片后重试。")
          return
        }
        reader.readAsDataURL(file)
        return
      }
      finish(reader)
      const attachment: ImageAttachment = {
        id: crypto.randomUUID(),
        filename: file.name || "image",
        mime: file.type,
        dataUrl: reader.result as string,
      }
      setImages((prev) => [...prev, attachment])
    }
    reader.readAsArrayBuffer(file)
  }

  const remove = (id: string) => {
    setImages((prev) => prev.filter((img) => img.id !== id))
  }

  const clear = () => {
    cancel()
    setImages([])
  }

  const replace = (next: ImageAttachment[]) => {
    cancel()
    setImages(next)
  }

  const handlePaste = (event: ClipboardEvent) => {
    const items = Array.from(event.clipboardData?.items ?? [])
    const imageItems = items.filter((item) => item.kind === "file" && ACCEPTED_IMAGE_TYPES.includes(item.type))
    if (imageItems.length === 0) return
    event.preventDefault()
    for (const item of imageItems) {
      const file = item.getAsFile()
      if (file) add(file)
    }
  }

  const handleDragOver = (event: DragEvent) => {
    const types = event.dataTransfer?.types
    if (!types) return
    // Accept file drops, VS Code URI-list drops, and internal file-path drags.
    // Do NOT accept bare text/plain here — that would intercept normal text drags.
    const acceptable =
      types.includes("Files") ||
      types.includes("application/vnd.code.uri-list") ||
      types.includes(CHIPMATE_FILE_PATH_MIME)
    if (!acceptable) return
    event.preventDefault()
    setDragging(true)
  }

  const handleDragLeave = (event: DragEvent) => {
    if (isDragLeavingComponent(event.relatedTarget, event.currentTarget as HTMLElement)) {
      setDragging(false)
    }
  }

  const handleDrop = (event: DragEvent) => {
    setDragging(false)
    event.preventDefault()
    const dt = event.dataTransfer
    if (!dt) return

    // First: check for text/URI file path drops (VS Code explorer, editor tabs)
    const paths = extractDropPaths(dt)
    if (paths && paths.length > 0 && onFilePaths) {
      onFilePaths(paths)
      return
    }

    // Second: fall through to image file drops
    const files = dt.files
    if (!files) return
    for (const file of Array.from(files)) add(file)
  }

  return {
    images,
    dragging,
    reading,
    add,
    remove,
    clear,
    replace,
    handlePaste,
    handleDragOver,
    handleDragLeave,
    handleDrop,
    setFilePathDropHandler,
  }
}
