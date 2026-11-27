import type { SSEPayload } from "./sdk-sse-adapter"

type Event = Extract<SSEPayload, { type: "session.queue.changed" }>

/** 为稍后打开的面板重放队列；重连先清除旧连接的状态，再接收服务端快照。 */
export class SessionQueueCache {
  private readonly states = new Map<string, { event: Event; directory?: string }>()

  replay(send: (event: Event, directory?: string) => void) {
    for (const item of this.states.values()) send(item.event, item.directory)
  }

  remove(sessionID: string) {
    this.states.delete(sessionID)
  }

  accept(event: SSEPayload, directory: string | undefined, send: (event: Event, directory?: string) => void) {
    if (event.type === "server.connected") {
      for (const item of this.states.values()) {
        send({ ...item.event, properties: { sessionID: item.event.properties.sessionID, queued: [] } }, item.directory)
      }
      this.states.clear()
    }
    if (event.type !== "session.queue.changed") return true
    const previous = this.states.get(event.properties.sessionID)?.event.properties.revision
    if (event.properties.revision !== undefined && previous !== undefined && previous >= event.properties.revision)
      return false
    this.states.set(event.properties.sessionID, {
      event: { ...event, properties: { ...event.properties, queued: [...event.properties.queued] } },
      directory,
    })
    return true
  }
}
