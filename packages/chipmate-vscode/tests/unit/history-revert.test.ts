import { expect, test } from "bun:test"
import { restoreHistoryParts } from "../../webview-ui/src/context/history-revert"
import { foldHistoryPart } from "../../webview-ui/src/context/history-budget"
import type { Part } from "../../webview-ui/src/types/messages"

test("回退折叠内容读取原始正文，取消或超限不返回不完整草稿", async () => {
  const original: Part = { id: "prt_1", messageID: "msg_1", sessionID: "ses_1", type: "text", text: "原始内容".repeat(20000) }
  const signal = new AbortController()
  const json = JSON.stringify(original)
  const input = { sessionID: "ses_1", messageID: "msg_1", parts: [foldHistoryPart(original)], signal: signal.signal,
    read: async (_id: string, offset: number) => ({ text: json.slice(offset, offset + 32768), next: offset + 32768 < json.length ? offset + 32768 : null }),
    list: async function* (part: Part) { yield { partID: part.id } },
  }
  expect(input.parts).not.toEqual([original])
  expect(await restoreHistoryParts(input)).toEqual([original])
  await expect(restoreHistoryParts({ ...input, parts: [{ ...original, text: "长".repeat(300000) }] })).rejects.toThrow("尚未回退")
  await expect(restoreHistoryParts({ ...input, read: async () => ({ text: "x".repeat(9 * 1024 * 1024), next: null }) })).rejects.toThrow("尚未回退")
  signal.abort()
  await expect(restoreHistoryParts(input)).rejects.toThrow()
})
