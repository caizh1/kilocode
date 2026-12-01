import { expect, test } from "bun:test"
import { acceptReviewDelivery, deliverReviewComments } from "../../src/diff/comment-delivery"

test("差异批注只接受原窗口的回执，每次投递只发一次", async () => {
  const received: unknown[] = []
  const editor = { postMessage: (message: unknown) => received.push(message) }
  const sidebar = { postMessage: () => {} }
  let acknowledged = false
  const delivery = deliverReviewComments(editor, "乙", [{ id: "批注" }], true).then((ok) => { acknowledged = ok })
  const [message] = received as { requestId: string; sessionId: string }[]
  expect(message.sessionId).toBe("乙")
  acceptReviewDelivery(sidebar, message.requestId)
  await Promise.resolve()
  expect(acknowledged).toBe(false)
  acceptReviewDelivery(editor, message.requestId)
  await delivery
  expect(acknowledged).toBe(true)
  expect(received).toHaveLength(1)
})
