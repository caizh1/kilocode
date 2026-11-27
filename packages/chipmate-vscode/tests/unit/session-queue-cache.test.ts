import { expect, test } from "bun:test"
import { SessionQueueCache } from "../../src/services/cli-backend/session-queue-cache"
import { mapSSEEventToWebviewMessage } from "../../src/chipmate-provider-utils"
import { resolveEventSessionId } from "../../src/services/cli-backend/connection-utils"
import type { SSEPayload } from "../../src/services/cli-backend/sdk-sse-adapter"

test("真实队列事件经过会话路由、面板重放和消息映射，保留当前项与等待项", () => {
  const cache = new SessionQueueCache()
  const event: SSEPayload = {
    id: "evt_1",
    type: "session.queue.changed",
    properties: { sessionID: "ses_1", active: "msg_1", queued: ["msg_2"] },
  }
  const sent: unknown[] = []
  cache.accept(event, "/project", (value) => sent.push(value))
  expect(resolveEventSessionId(event, () => undefined)).toBe("ses_1")
  cache.replay((value, directory) => {
    expect(directory).toBe("/project")
    expect(mapSSEEventToWebviewMessage(value, "ses_1")).toEqual({
      type: "sessionQueue",
      sessionID: "ses_1",
      active: "msg_1",
      queued: ["msg_2"],
    })
  })
  cache.accept({ id: "evt_2", type: "server.connected", properties: {} }, undefined, (value) => sent.push(value))
  expect(sent).toEqual([{ ...event, properties: { sessionID: "ses_1", queued: [] } }])
  let replayed = false
  cache.replay(() => {
    replayed = true
  })
  expect(replayed).toBe(false)
})

test("旧连接和迟到的队列事件不能覆盖较新的状态", () => {
  const cache = new SessionQueueCache()
  const event = (revision: number, active: string): SSEPayload => ({
    id: `evt_${revision}`,
    type: "session.queue.changed",
    properties: { sessionID: "ses_1", active, queued: [], revision },
  })
  expect(cache.accept(event(2, "msg_2"), "/project", () => {})).toBe(true)
  expect(cache.accept(event(1, "msg_1"), "/project", () => {})).toBe(false)
  cache.replay((value) => expect(value.properties.active).toBe("msg_2"))
  cache.accept({ id: "reconnect", type: "server.connected", properties: {} }, undefined, () => {})
  expect(cache.accept(event(1, "msg_new"), "/project", () => {})).toBe(true)
})

test("迟到的错误保持原请求关联", () => {
  const event: SSEPayload = {
    id: "evt_error",
    type: "session.error",
    properties: {
      sessionID: "ses_1",
      messageID: "msg_old",
      error: { name: "UnknownError", data: { message: "锁超时" } },
    },
  }
  expect(mapSSEEventToWebviewMessage(event, "ses_1")).toMatchObject({ type: "sessionError", messageID: "msg_old" })
})
