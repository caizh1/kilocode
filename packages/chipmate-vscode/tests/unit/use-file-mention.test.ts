import { describe, expect, it } from "bun:test"
import { createRoot } from "solid-js"
import { useFileMention } from "../../webview-ui/src/hooks/useFileMention"
import { FILE_PICKER_RESULT } from "../../webview-ui/src/hooks/file-mention-utils"
import type { ExtensionMessage, WebviewMessage } from "../../webview-ui/src/types/messages"

declare global {
  // eslint-disable-next-line no-var
  var document: { execCommand: (commandId: string, showUI?: boolean, value?: string) => boolean }
}

const hadDoc = "document" in globalThis
const originalDoc = hadDoc ? globalThis.document : undefined

function mockDocument() {
  globalThis.document = { execCommand: () => true }
}

function restoreDocument() {
  if (hadDoc && originalDoc) {
    globalThis.document = originalDoc
  } else {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    delete (globalThis as any).document
  }
}

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

function textarea(
  value: string,
  cursor: number,
  dir: "ltr" | "rtl",
  selection?: { end: number; direction: SelectionDirection },
) {
  const state = { start: cursor, end: selection?.end ?? cursor, direction: selection?.direction ?? "none" }
  return {
    value,
    get selectionStart() {
      return state.start
    },
    get selectionEnd() {
      return state.end
    },
    get selectionDirection() {
      return state.direction
    },
    matches: (selector: string) => selector === `:dir(${dir})`,
    setSelectionRange: (start: number, end = start, direction: SelectionDirection = "none") => {
      state.start = start
      state.end = end
      state.direction = direction
    },
  } as unknown as HTMLTextAreaElement
}

function key(key: "ArrowLeft" | "ArrowRight") {
  const state = { prevented: 0 }
  return {
    state,
    event: {
      key,
      preventDefault: () => state.prevented++,
    } as unknown as KeyboardEvent,
  }
}

describe("useFileMention", () => {
  it("keeps previous file results visible while the next search is pending", async () => {
    const posted: WebviewMessage[] = []
    const handlers = new Set<(message: ExtensionMessage) => void>()
    const ctx = {
      postMessage: (message: WebviewMessage) => posted.push(message),
      onMessage: (handler: (message: ExtensionMessage) => void) => {
        handlers.add(handler)
        return () => handlers.delete(handler)
      },
    }

    const dispose: { fn?: () => void } = {}
    const mention = createRoot((root) => {
      dispose.fn = root
      return useFileMention(ctx, undefined, () => false)
    })

    mention.onInput("@e", 2)
    await wait(170)

    const first = posted.at(-1)
    expect(first?.type).toBe("requestFileSearch")
    expect(first).toMatchObject({ query: "e", requestId: "file-search-1" })

    for (const handler of handlers) {
      handler({
        type: "fileSearchResult",
        requestId: "file-search-1",
        dir: "/repo",
        paths: ["packages/chipmate-vscode/src/extension.ts"],
        items: [{ path: "packages/chipmate-vscode/src/extension.ts", type: "opened-file" }],
      })
    }

    expect(mention.mentionResults()).toEqual([
      { type: "opened-file", value: "packages/chipmate-vscode/src/extension.ts" },
      FILE_PICKER_RESULT,
    ])

    mention.onInput("@ex", 3)

    expect(mention.mentionResults()).toEqual([
      { type: "opened-file", value: "packages/chipmate-vscode/src/extension.ts" },
      FILE_PICKER_RESULT,
    ])

    dispose.fn?.()
  })

  it("does not keep stale file results visible for unrelated queries", async () => {
    const posted: WebviewMessage[] = []
    const handlers = new Set<(message: ExtensionMessage) => void>()
    const ctx = {
      postMessage: (message: WebviewMessage) => posted.push(message),
      onMessage: (handler: (message: ExtensionMessage) => void) => {
        handlers.add(handler)
        return () => handlers.delete(handler)
      },
    }

    const dispose: { fn?: () => void } = {}
    const mention = createRoot((root) => {
      dispose.fn = root
      return useFileMention(ctx, undefined, () => false)
    })

    mention.onInput("@read", 5)
    await wait(170)

    for (const handler of handlers) {
      handler({
        type: "fileSearchResult",
        requestId: "file-search-1",
        dir: "/repo",
        paths: ["README.md"],
        items: [{ path: "README.md", type: "file" }],
      })
    }

    mention.onInput("@zz", 3)

    expect(mention.mentionResults()).toEqual([FILE_PICKER_RESULT])

    dispose.fn?.()
  })

  it("seedFromText populates knownPaths so mentions are recognized in pre-filled text", () => {
    const ctx = {
      postMessage: () => {},
      onMessage: () => () => {},
    }

    const dispose: { fn?: () => void } = {}
    const mention = createRoot((root) => {
      dispose.fn = root
      return useFileMention(ctx, undefined, () => false)
    })

    // Before seeding, no paths are known
    expect(mention.mentionedPaths().size).toBe(0)

    // Seed from text containing @mentions (simulates setChatBoxMessage after revert)
    mention.seedFromText("Say hi to @packages/plugin/tsconfig.json !")

    expect(mention.mentionedPaths().has("packages/plugin/tsconfig.json")).toBe(true)

    dispose.fn?.()
  })

  it("seedFromText handles multiple @mentions in one string", () => {
    const ctx = {
      postMessage: () => {},
      onMessage: () => () => {},
    }

    const dispose: { fn?: () => void } = {}
    const mention = createRoot((root) => {
      dispose.fn = root
      return useFileMention(ctx, undefined, () => false)
    })

    mention.seedFromText("check @src/a.ts and @src/b.tsx")

    expect(mention.mentionedPaths().has("src/a.ts")).toBe(true)
    expect(mention.mentionedPaths().has("src/b.tsx")).toBe(true)

    dispose.fn?.()
  })

  it("seedFromText ignores text without @mentions", () => {
    const ctx = {
      postMessage: () => {},
      onMessage: () => () => {},
    }

    const dispose: { fn?: () => void } = {}
    const mention = createRoot((root) => {
      dispose.fn = root
      return useFileMention(ctx, undefined, () => false)
    })

    mention.seedFromText("no mentions here")
    expect(mention.mentionedPaths().size).toBe(0)

    dispose.fn?.()
  })

  it("seedFromText truncates a mention path at the first space (known limitation, see seedFromParts)", () => {
    // Documents why seedFromParts exists: seedFromText re-derives candidate
    // paths from raw text via a regex that stops at whitespace. For a path
    // containing a space, it discovers only the prefix before the space, and
    // that truncated candidate then incorrectly passes syncMentionedPaths'
    // boundary check too, since a real space genuinely follows it in the text.
    const ctx = {
      postMessage: () => {},
      onMessage: () => () => {},
    }

    const dispose: { fn?: () => void } = {}
    const mention = createRoot((root) => {
      dispose.fn = root
      return useFileMention(ctx, undefined, () => false)
    })

    mention.seedFromText("Say hi to @mention-test/my quarterly report.txt !")

    expect(mention.mentionedPaths().has("mention-test/my")).toBe(true)
    expect(mention.mentionedPaths().has("mention-test/my quarterly report.txt")).toBe(false)

    dispose.fn?.()
  })

  it("seedFromParts seeds an exact path correctly even when it contains a space", () => {
    const ctx = {
      postMessage: () => {},
      onMessage: () => () => {},
    }

    const dispose: { fn?: () => void } = {}
    const mention = createRoot((root) => {
      dispose.fn = root
      return useFileMention(ctx, undefined, () => false)
    })

    const text = "Say hi to @mention-test/my quarterly report.txt !"
    mention.seedFromParts(["mention-test/my quarterly report.txt"], text)

    expect(mention.mentionedPaths().has("mention-test/my quarterly report.txt")).toBe(true)
    expect(mention.mentionedPaths().has("mention-test/my")).toBe(false)

    dispose.fn?.()
  })

  it("seedFromParts prunes paths no longer present in the text", () => {
    const ctx = {
      postMessage: () => {},
      onMessage: () => () => {},
    }

    const dispose: { fn?: () => void } = {}
    const mention = createRoot((root) => {
      dispose.fn = root
      return useFileMention(ctx, undefined, () => false)
    })

    mention.seedFromParts(["mention-test/gone.ts"], "no mentions here anymore")

    expect(mention.mentionedPaths().size).toBe(0)

    dispose.fn?.()
  })

  it("seedFromParts seeds multiple exact paths from a single message", () => {
    const ctx = {
      postMessage: () => {},
      onMessage: () => () => {},
    }

    const dispose: { fn?: () => void } = {}
    const mention = createRoot((root) => {
      dispose.fn = root
      return useFileMention(ctx, undefined, () => false)
    })

    const text = "Compare @a data.ts and @b data.ts please"
    mention.seedFromParts(["a data.ts", "b data.ts"], text)

    expect(mention.mentionedPaths().has("a data.ts")).toBe(true)
    expect(mention.mentionedPaths().has("b data.ts")).toBe(true)

    dispose.fn?.()
  })

  it("filters visible results synchronously while a new search is pending", async () => {
    const posted: WebviewMessage[] = []
    const handlers = new Set<(message: ExtensionMessage) => void>()
    const ctx = {
      postMessage: (message: WebviewMessage) => posted.push(message),
      onMessage: (handler: (message: ExtensionMessage) => void) => {
        handlers.add(handler)
        return () => handlers.delete(handler)
      },
    }

    const dispose: { fn?: () => void } = {}
    const mention = createRoot((root) => {
      dispose.fn = root
      return useFileMention(ctx, undefined, () => false)
    })

    mention.onInput("@g", 2)
    await wait(170)

    for (const handler of handlers) {
      handler({
        type: "fileSearchResult",
        requestId: "file-search-1",
        dir: "/repo",
        paths: ["README.md", "src/git.ts"],
        items: [
          { path: "README.md", type: "file" },
          { path: "src/git.ts", type: "file" },
        ],
      })
    }

    mention.onInput("@gi", 3)

    expect(mention.mentionResults()).toEqual([{ type: "file", value: "src/git.ts" }, FILE_PICKER_RESULT])

    dispose.fn?.()
  })

  it("snaps a native forward caret move over a mention", async () => {
    const ctx = {
      postMessage: () => {},
      onMessage: () => () => {},
    }

    const dispose: { fn?: () => void } = {}
    const mention = createRoot((root) => {
      dispose.fn = root
      return useFileMention(ctx, undefined, () => false)
    })

    const text = "See @src/main.ts now"
    mention.addPaths(["src/main.ts"], "/repo")

    const right = key("ArrowRight")
    const input = textarea(text, "See ".length, "ltr")
    expect(mention.handleArrowKey(right.event, input)).toBe(false)
    expect(right.state.prevented).toBe(0)

    const positionAfterArrowRight = "See @".length
    input.setSelectionRange(positionAfterArrowRight, positionAfterArrowRight)
    await wait(0)
    expect(input.selectionStart).toBe("See @src/main.ts".length)

    const left = key("ArrowLeft")
    expect(mention.handleArrowKey(left.event, input)).toBe(false)
    expect(left.state.prevented).toBe(0)

    const positionAfterArrowLeft = "See @src/main.t".length
    input.setSelectionRange(positionAfterArrowLeft, positionAfterArrowLeft)
    await wait(0)
    expect(input.selectionStart).toBe("See ".length)

    dispose.fn?.()
  })

  it("snaps a native right-to-left caret move over a mention", async () => {
    const ctx = {
      postMessage: () => {},
      onMessage: () => () => {},
    }

    const dispose: { fn?: () => void } = {}
    const mention = createRoot((root) => {
      dispose.fn = root
      return useFileMention(ctx, undefined, () => false)
    })

    const text = "فایل @src/main.ts را ببین"
    mention.addPaths(["src/main.ts"], "/repo")

    const left = key("ArrowLeft")
    const input = textarea(text, "فایل ".length, "rtl")
    expect(mention.handleArrowKey(left.event, input)).toBe(false)
    expect(left.state.prevented).toBe(0)

    const positionAfterArrowLeft = "فایل @".length
    input.setSelectionRange(positionAfterArrowLeft, positionAfterArrowLeft)
    await wait(0)
    expect(input.selectionStart).toBe("فایل @src/main.ts".length)

    const right = key("ArrowRight")
    expect(mention.handleArrowKey(right.event, input)).toBe(false)
    expect(right.state.prevented).toBe(0)

    const positionAfterArrowRight = "فایل @src/main.t".length
    input.setSelectionRange(positionAfterArrowRight, positionAfterArrowRight)
    await wait(0)
    expect(input.selectionStart).toBe("فایل ".length)

    dispose.fn?.()
  })

  it("resolves a pending arrow snap before the next native arrow move", async () => {
    const ctx = {
      postMessage: () => {},
      onMessage: () => () => {},
    }

    const dispose: { fn?: () => void } = {}
    const mention = createRoot((root) => {
      dispose.fn = root
      return useFileMention(ctx, undefined, () => false)
    })

    const text = "See @src/main.ts now"
    mention.addPaths(["src/main.ts"], "/repo")

    const right = key("ArrowRight")
    const input = textarea(text, "See ".length, "ltr")
    expect(mention.handleArrowKey(right.event, input)).toBe(false)

    const pos = "See @".length
    input.setSelectionRange(pos, pos)
    expect(mention.handleArrowKey(right.event, input)).toBe(false)

    const end = "See @src/main.ts".length
    expect(input.selectionStart).toBe(end)

    input.setSelectionRange(end + 1, end + 1)
    await wait(0)
    expect(input.selectionStart).toBe(end + 1)

    dispose.fn?.()
  })

  it("shrinks a left-to-right shift selection across a mention", async () => {
    const ctx = {
      postMessage: () => {},
      onMessage: () => () => {},
    }

    const dispose: { fn?: () => void } = {}
    const mention = createRoot((root) => {
      dispose.fn = root
      return useFileMention(ctx, undefined, () => false)
    })

    const path = "README.md"
    const text = `A @${path} B`
    const start = text.indexOf("@")
    const end = start + path.length + 1
    mention.addPaths([path], "/repo")

    const input = textarea(text, end - 1, "ltr", { end: text.length, direction: "backward" })
    mention.snapSelection(input)
    expect(input.selectionStart).toBe(start)
    expect(input.selectionEnd).toBe(text.length)

    input.setSelectionRange(start + 1, text.length, "backward")
    mention.snapSelection(input)
    expect(input.selectionStart).toBe(end)
    expect(input.selectionEnd).toBe(text.length)
    expect(input.selectionDirection).toBe("backward")

    dispose.fn?.()
  })

  it("shrinks a right-to-left shift selection across a mention", async () => {
    const ctx = {
      postMessage: () => {},
      onMessage: () => () => {},
    }

    const dispose: { fn?: () => void } = {}
    const mention = createRoot((root) => {
      dispose.fn = root
      return useFileMention(ctx, undefined, () => false)
    })

    const path = "README.md"
    const text = `ی @${path} س`
    const start = text.indexOf("@")
    const end = start + path.length + 1
    mention.addPaths([path], "/repo")

    const input = textarea(text, end - 1, "rtl", { end: text.length, direction: "backward" })
    mention.snapSelection(input)
    expect(input.selectionStart).toBe(start)
    expect(input.selectionEnd).toBe(text.length)

    input.setSelectionRange(start + 1, text.length, "backward")
    mention.snapSelection(input)
    expect(input.selectionStart).toBe(end)
    expect(input.selectionEnd).toBe(text.length)
    expect(input.selectionDirection).toBe("backward")

    dispose.fn?.()
  })

  it("加号展开和取消保留草稿、光标和选区，选择引用只替换打开时的选区", () => {
    const draft = "前文旧内容后文"
    const field = textarea(draft, 2, "ltr", { end: 5, direction: "forward" })
    field.focus = () => {}
    const mention = createRoot(() => useFileMention({ postMessage: () => {}, onMessage: () => () => {} }))
    mention.openFromButton(field)
    mention.search("file")
    mention.closeMention()
    expect([field.value, field.selectionStart, field.selectionEnd]).toEqual([draft, 2, 5])
    mention.openFromButton(field)
    field.setSelectionRange(7, 7)
    mockDocument()
    globalThis.document.execCommand = (_cmd, _ui, value) => {
      field.value = field.value.slice(0, field.selectionStart) + value + field.value.slice(field.selectionEnd)
      return true
    }
    try {
      mention.selectMention({ type: "file", value: "file.ts" }, field, () => {})
      expect(field.value).toBe("前文 @file.ts 后文")
      expect(mention.mentionedPaths().has("file.ts")).toBe(true)
      expect(mention.showMention()).toBe(false)
    } finally {
      restoreDocument()
    }
  })

  it("等待本地选文件期间修改草稿，旧结果不能插入新草稿", () => {
    const field = textarea("初始草稿", 2, "ltr")
    Object.defineProperty(field, "isConnected", { value: true })
    const posted: WebviewMessage[] = []
    const mention = createRoot(() =>
      useFileMention({ postMessage: (message) => posted.push(message), onMessage: () => () => {} }),
    )
    mention.openFromButton(field)
    mention.selectMention(FILE_PICKER_RESULT, field, () => {
      throw new Error("旧选区不能被写入")
    })
    const request = posted.at(-1)
    expect(request?.type).toBe("requestFilePicker")
    if (request?.type !== "requestFilePicker") throw new Error("没有打开文件选择器")
    field.value = "后来输入的内容"
    mention.insertFilePickerResult("file.ts", request.requestId)
    expect(field.value).toBe("后来输入的内容")
    expect(mention.mentionedPaths().size).toBe(0)
  })

  it("selecting file picker sends requestFilePicker and stores state", async () => {
    const posted: WebviewMessage[] = []
    const ctx = {
      postMessage: (message: WebviewMessage) => posted.push(message),
      onMessage: () => () => {},
    }

    const dispose: { fn?: () => void } = {}
    const mention = createRoot((root) => {
      dispose.fn = root
      return useFileMention(ctx, undefined, () => false)
    })

    const state = { value: "hello @b", cursor: 8 }
    const input = {
      value: state.value,
      get selectionStart() {
        return state.cursor
      },
      get selectionEnd() {
        return state.cursor
      },
      isConnected: true,
      setSelectionRange: (start: number, end: number) => {
        state.cursor = end
      },
      focus: () => {},
    } as unknown as HTMLTextAreaElement

    let execCalled = false
    mockDocument()
    globalThis.document.execCommand = () => {
      execCalled = true
      return true
    }

    try {
      mention.selectMention(
        { type: "file-picker", value: "file-picker", label: "Browse", description: "" },
        input,
        () => {},
      )
    } finally {
      restoreDocument()
    }

    expect(posted).toEqual([{ type: "requestFilePicker", requestId: expect.any(String) }])
    expect(execCalled).toBe(false)

    dispose.fn?.()
  })

  it("insertFilePickerResult inserts the path at the stored position", () => {
    const posted: WebviewMessage[] = []
    const ctx = {
      postMessage: (message: WebviewMessage) => posted.push(message),
      onMessage: () => () => {},
    }

    const dispose: { fn?: () => void } = {}
    const mention = createRoot((root) => {
      dispose.fn = root
      return useFileMention(ctx, undefined, () => false)
    })

    const state = { value: "hello @b", cursor: 8, textSet: "" }
    const input = {
      get value() {
        return state.value
      },
      get selectionStart() {
        return state.cursor
      },
      get selectionEnd() {
        return state.cursor
      },
      isConnected: true,
      setSelectionRange: (start: number, end: number) => {
        state.value = state.value.slice(0, start) + state.value.slice(end)
        state.cursor = start
      },
      focus: () => {},
    } as unknown as HTMLTextAreaElement

    mockDocument()
    globalThis.document.execCommand = (_cmd: string, _show: boolean, val: string) => {
      state.value = state.value.slice(0, state.cursor) + val + state.value.slice(state.cursor)
      state.cursor = state.cursor + val.length
      return true
    }

    try {
      mention.selectMention(
        { type: "file-picker", value: "file-picker", label: "Browse", description: "" },
        input,
        (text: string) => {
          state.textSet = text
        },
      )
      const requestId = (posted.at(-1) as { requestId: string }).requestId
      mention.insertFilePickerResult("/outside/file.ts", requestId)
    } finally {
      restoreDocument()
    }

    expect(state.value).toBe("hello @/outside/file.ts ")
    expect(mention.mentionedPaths().has("/outside/file.ts")).toBe(true)
    expect(state.textSet).toBe("hello @/outside/file.ts ")

    dispose.fn?.()
  })

  it("insertFilePickerResult normalizes Windows backslashes to forward slashes", () => {
    const posted: WebviewMessage[] = []
    const ctx = {
      postMessage: (message: WebviewMessage) => posted.push(message),
      onMessage: () => () => {},
    }

    const dispose: { fn?: () => void } = {}
    const mention = createRoot((root) => {
      dispose.fn = root
      return useFileMention(ctx, undefined, () => false)
    })

    const state = { value: "hello @b", cursor: 8, textSet: "" }
    const input = {
      get value() {
        return state.value
      },
      get selectionStart() {
        return state.cursor
      },
      get selectionEnd() {
        return state.cursor
      },
      isConnected: true,
      setSelectionRange: (start: number, end: number) => {
        state.value = state.value.slice(0, start) + state.value.slice(end)
        state.cursor = start
      },
      focus: () => {},
    } as unknown as HTMLTextAreaElement

    mockDocument()
    globalThis.document.execCommand = (_cmd: string, _show: boolean, val: string) => {
      state.value = state.value.slice(0, state.cursor) + val + state.value.slice(state.cursor)
      state.cursor = state.cursor + val.length
      return true
    }

    try {
      mention.selectMention(
        { type: "file-picker", value: "file-picker", label: "Browse", description: "" },
        input,
        (text: string) => {
          state.textSet = text
        },
      )
      const requestId = (posted.at(-1) as { requestId: string }).requestId
      mention.insertFilePickerResult("C:\\Users\\file.ts", requestId)
    } finally {
      restoreDocument()
    }

    expect(state.value).toBe("hello @C:/Users/file.ts ")
    expect(mention.mentionedPaths().has("C:/Users/file.ts")).toBe(true)

    dispose.fn?.()
  })

  it("insertFilePickerResult with empty path cleans up state", () => {
    const posted: WebviewMessage[] = []
    const ctx = {
      postMessage: (message: WebviewMessage) => posted.push(message),
      onMessage: () => () => {},
    }

    const dispose: { fn?: () => void } = {}
    const mention = createRoot((root) => {
      dispose.fn = root
      return useFileMention(ctx, undefined, () => false)
    })

    const input = {
      value: "hello @b",
      selectionStart: 8,
      selectionEnd: 8,
      isConnected: true,
      setSelectionRange: () => {},
      focus: () => {},
    } as unknown as HTMLTextAreaElement

    mention.selectMention(
      { type: "file-picker", value: "file-picker", label: "Browse", description: "" },
      input,
      () => {},
    )
    const requestId = (posted.at(-1) as { requestId: string }).requestId
    mention.insertFilePickerResult("", requestId)

    expect(input.value).toBe("hello @b")

    dispose.fn?.()
  })

  it("insertFilePickerResult ignores a result whose requestId doesn't match the pending request", () => {
    const posted: WebviewMessage[] = []
    const ctx = {
      postMessage: (message: WebviewMessage) => posted.push(message),
      onMessage: () => () => {},
    }

    const dispose: { fn?: () => void } = {}
    const mention = createRoot((root) => {
      dispose.fn = root
      return useFileMention(ctx, undefined, () => false)
    })

    const input = {
      value: "hello @b",
      selectionStart: 8,
      selectionEnd: 8,
      isConnected: true,
      setSelectionRange: () => {},
      focus: () => {},
    } as unknown as HTMLTextAreaElement

    mention.selectMention(
      { type: "file-picker", value: "file-picker", label: "Browse", description: "" },
      input,
      () => {},
    )
    mention.insertFilePickerResult("/outside/file.ts", "stale-request-id")

    expect(input.value).toBe("hello @b")
    expect(mention.mentionedPaths().has("/outside/file.ts")).toBe(false)

    dispose.fn?.()
  })
})
