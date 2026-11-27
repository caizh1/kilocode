import { afterEach, describe, expect, it } from "bun:test"
import {
  selectedMessage,
  selectionBody,
  selectionMessage,
  validSelections,
  messageContextMetadata,
  type TextSelection,
} from "../../src/shared/text-selections"
import { formatReviewCommentsMarkdown, type ReviewMessageData } from "../../src/shared/review-comments"
import { createDraftStore } from "../../webview-ui/src/utils/draft-store"
import { movePromptDraft } from "../../webview-ui/src/utils/prompt-drafts"
import { SessionSurfaceCoordinator } from "../../src/services/session-surface/coordinator"
import { mkdtemp, rm } from "node:fs/promises"
import { join } from "node:path"
import { tmpdir } from "node:os"
import type { SessionSurfaceExtensionMessage } from "../../src/shared/session-surface"

const {
  deleteDraftsForSession,
  drafts,
  selectionDrafts,
  savePromptDraft,
} = createDraftStore()

const selection: TextSelection = {
  id: "selection-a",
  sessionID: "session-a",
  messageID: "message-a",
  partID: "part-a",
  offset: 8,
  text: "第一行\n  保留缩进\n\n最后一行 <tag> /clear @文件",
  created: 42,
}
afterEach(() => {
  drafts.clear()
  selectionDrafts.clear()
})

describe("回答选中文字附件", () => {
  it("模型收到每段完整内容，历史展示只恢复用户正文", () => {
    const second = { ...selection, id: "selection-b", text: "第二段引用" }
    const selections = [selection, second]
    const text = selectionMessage("解释一下", selections)
    expect(text).toContain("> 第一行\n>   保留缩进\n> \n> 最后一行 <tag> /clear @文件")
    expect(text.indexOf(selection.text.split("\n")[0])).toBeLessThan(text.indexOf(second.text))
    expect(selectedMessage(messageContextMetadata(undefined, selections), text)).toEqual({
      review: undefined,
      selections,
      body: "解释一下",
    })
    expect(selectionBody(selections, selectionMessage("", selections))).toBe("")
  })

  it("引用与既有评审附件同时发送并独立恢复", () => {
    const review: ReviewMessageData = {
      version: 1,
      comments: [
        {
          id: "review-a",
          file: "src/main.ts",
          side: "additions",
          line: 1,
          comment: "检查这里",
          selectedText: "return 1",
        },
      ],
    }
    const text = `${formatReviewCommentsMarkdown(review.comments)}\n\n${selectionMessage("继续说明", [selection])}`
    expect(validSelections([selection], text, review)).toEqual([selection])
    const parsed = selectedMessage(messageContextMetadata(review, [selection]), text)
    expect(parsed.body).toBe("继续说明")
    expect(parsed.review?.data).toEqual(review)
    expect(parsed.selections).toEqual([selection])
  })

  it("正文与元数据不匹配时保留全文，旧消息无需迁移", () => {
    const text = "正文自带 ## 引用片段 1，必须完整保留"
    expect(validSelections([selection], text)).toBeUndefined()
    expect(selectedMessage(messageContextMetadata(undefined, [selection]), text).body).toBe(text)
    expect(selectedMessage(undefined, text).selections).toEqual([])
    expect(validSelections([{ ...selection, offset: -1 }], text)).toBeUndefined()
  })

  it("引用随草稿迁移和删除，其他会话的草稿保持完整", () => {
    const key = "qa:session:session-a"
    savePromptDraft(key, "问题", [], [], 0, [selection])
    savePromptDraft("qa:session:session-b", "另一问题", [], [], 0, [{ ...selection, sessionID: "session-b" }])
    const stores = {
      text: drafts,
      selections: selectionDrafts,
      comments: new Map(),
      images: new Map(),
      scrolls: new Map(),
    }
    movePromptDraft(stores, key, "qa:session:session-c")
    expect(selectionDrafts.has(key)).toBe(false)
    expect(selectionDrafts.get("qa:session:session-c")).toEqual([selection])
    deleteDraftsForSession("session-c")
    expect(selectionDrafts.has("qa:session:session-c")).toBe(false)
    expect(drafts.get("qa:session:session-b")).toBe("另一问题")
    expect(selectionDrafts.get("qa:session:session-b")).toHaveLength(1)
  })

  it("通过真实草稿持久化协议保存引用并在宿主重启后恢复", async () => {
    const directory = await mkdtemp(join(tmpdir(), "chipmate-selection-draft-"))
    const context = { globalStorageUri: { fsPath: directory } } as never
    const first = new SessionSurfaceCoordinator(context)
    const replies: SessionSurfaceExtensionMessage[] = []
    const key = { kind: "session" as const, id: selection.sessionID }
    try {
      first.registerSurface({ id: "qa", kind: "sidebar", post: (message) => replies.push(message) })
      first.bindSurface("qa", key)
      const state = replies.findLast((message) => message.type === "sessionSurface.state")
      await first.handleMessage("qa", {
        type: "sessionSurface.draft.update",
        key,
        clientSeq: 1,
        token: state?.type === "sessionSurface.state" ? state.state.token : undefined,
        content: {
          boxId: "qa",
          text: "待发送的问题",
          selections: [selection],
          images: [],
          reviewComments: [],
          references: [],
          inputScrollTop: 0,
        },
      })
      const second = new SessionSurfaceCoordinator(context)
      expect((await second.draftSnapshot(key)).content.selections).toEqual([selection])
      expect((await second.draftSnapshot(key)).content.text).toBe("待发送的问题")
      second.dispose()
    } finally {
      first.dispose()
      await rm(directory, { recursive: true, force: true })
    }
  })
})
